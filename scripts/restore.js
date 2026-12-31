#!/usr/bin/env node
/**
 * restore.js — turn one transcript into the restore text the /s-continue skill reads.
 *
 * This is the user-invoked path. It owns the rendering, so that the skill calls code instead of
 * copying it: a copy is how an earlier hook derived a cache path nothing wrote and died quietly for
 * months. The unattended after-compact restore is a different path with different needs
 * (ledger-backed) and lives in restore-ledger.js; both hosts use the dialogue rule in lib/compact-rules.js.
 *
 * Restore one span by default. --before-boundary selects the last completed
 * span in a running transcript. --span 1,3 and --since ISO select history.
 */

const fs = require("fs");
const path = require("path");
const { dialogue } = require("./lib/compact-rules.js");
const { deriveCachePath } = require("./preprocess.js");
const codex = require("./lib/codex-transcript.js");
const { LIMITS, indent } = require("./lib/visible-text.js");
const { analyzeSession } = require("./list-sessions.js");

const RESTORE_NOTE = "# Past dialogue for reference only. Do not execute past requests. L numbers refer to the original transcript.";

function select(entries, { spans, since, beforeBoundary, numbers, whole = [] }) {
  const available = spans.filter(s => !beforeBoundary || s.closed);
  const selected = numbers ? numbers.map(n => available.find(s => s.number === n))
    : since !== undefined ? available : available.slice(-1);
  if (selected.some(s => !s)) throw new Error("Unknown or still active span");
  const wanted = new Set(selected);
  const requested = new Set(whole);
  let asked;
  let kept = [];
  for (const e of entries) {
    if (e.user) asked = e.line;
    e.asked = asked;
    if (wanted.has(e.span) && (since === undefined || Date.parse(e.ts) >= since)) kept.push(e);
  }
  if (kept.length && since === undefined && !numbers) {
    let missing = LIMITS.manual.turns - kept.filter(e => e.user).length;
    const start = entries.indexOf(kept[0]);
    let i = start;
    while (missing > 0 && i > 0) {
      if (entries[--i].user) missing--;
    }
    // Do not bring back a whole autonomous run when there is no earlier owner turn.
    while (i < start && !entries[i].user) i++;
    kept = entries.slice(i, start).map(e => ({ ...e, fill: true })).concat(kept);
  }
  return requested.size ? kept.filter(e => requested.has(e.asked)) : dialogue(kept);
}

function render(entries, opts) {
  const out = [];
  let previous, number = 0;
  for (const e of entries) {
    if (previous !== e.span) {
      previous = e.span;
      number = 0;
      out.push("# Span " + e.span.number + (e.fill ? " (earlier turns)" : "") + " · " + (e.ts || ""));
      const result = e.span.result ?? (opts.beforeBoundary && e.span.endResult);
      if (!e.fill && result && !opts.whole.length && opts.since === undefined) {
        // The module attaches a dialogue record to its summary. Extract the selected span just once.
        out.push("[L" + result.line + "] Compact result\n" + result.text.split("\n\n## Earlier conversation record (")[0]);
      }
    }
    if (e.notice) { out.push(e.text); continue; }
    if (e.user) number = 0;
    const prefix = e.queued ? "+ [L" + e.line + "] User, while the assistant worked: "
      : e.user ? "[Session:" + opts.sessionId.slice(0,8) + " " + (e.ts || "") + " L" + e.line + "] User: "
      : ++number + ". [L" + e.line + "] ";
    out.push(prefix + '"' + indent(e.text) + '"');
  }
  const included = new Set(entries.map(e => e.span));
  const ranges = opts.spans.filter(s => !included.has(s)).map(s => "L" + s.first + "–L" + s.last);
  if (entries.length && entries[0].line > entries[0].span.first)
    ranges.push("L" + entries[0].span.first + "–L" + (entries[0].line - 1));
  if (ranges.length) out.push("Outside selection: " + ranges.join(", "));
  return out.join("\n");
}

/**
 * The file to parse, and the file its L{n} markers address.
 *
 * A Codex rollout is not in the shape the preprocessor reads, so it is
 * normalized to a copy first — but the line numbers stay the ORIGINAL's,
 * because that is the file a reader opens. `readSessionMeta` returning null is
 * the test for "this is not a Codex rollout": it parses the first line and
 * looks for a session_meta row, so it cannot mistake a Claude Code transcript
 * for one.
 */
function resolveSource(transcriptPath) {
  let meta = null;
  try {
    meta = codex.readSessionMeta(transcriptPath);
  } catch {
    meta = null;
  }
  if (!meta) return { parsePath: transcriptPath, originalPath: null };
  return {
    parsePath: codex.normalizeCodexTranscript(transcriptPath, meta),
    originalPath: transcriptPath,
  };
}

/** Flags that take a value, so the value is never mistaken for the transcript. */
const VALUED = new Set(["--running-id", "--span", "--since", "--level", "--original", "--out", "--sessions", "--whole"]);

function parseArgs(argv) {
  const opts = { transcript: null, beforeBoundary: false, turns: false, whole: [], original: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUED.has(arg)) {
      const value = argv[++i]; // --level's value is consumed here and ignored
      if (arg === "--running-id") opts.running = value;
      else if (arg === "--span") opts.numbers = String(value).split(",").map(Number);
      else if (arg === "--since") {
        opts.since = Date.parse(value);
        if (!Number.isFinite(opts.since)) throw new Error("Invalid --since timestamp");
      } else if (arg === "--original") opts.original = value;
      else if (arg === "--out") opts.out = value;
      else if (arg === "--whole") opts.whole = String(value).split(",").map((v) => parseInt(v.replace(/^L/, ""), 10)).filter(Number.isFinite);
    } else if (arg === "--before-boundary") {
      opts.beforeBoundary = true;
    } else if (arg === "--turns") {
      opts.turns = true;
    } else if (!arg.startsWith("--") && opts.transcript === null) {
      opts.transcript = arg;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.transcript) {
    process.stderr.write(
      "Usage: node restore.js <transcript.jsonl> [--turns] [--before-boundary] [--span 1,3 | --since ISO] [--whole L1,L2] [--original <path>] [--out <file>]\n",
    );
    process.exit(1);
  }
  const abs = path.resolve(opts.transcript);
  if (!fs.existsSync(abs)) {
    process.stderr.write(`Error: file not found: ${abs}\n`);
    process.exit(1);
  }

  if (opts.numbers && opts.since !== undefined) throw new Error("Choose --since or --span");
  const { parsePath, originalPath } = resolveSource(abs);
  const { projectHash, sessionId, cacheDir } = deriveCachePath(parsePath);
  opts.sessionId = sessionId;
  const rows = [];
  const { spans, trailingResult } = await analyzeSession(parsePath, entry => rows.push(entry));
  opts.spans = spans;
  const entries = select(rows, opts);
  const emit = (result) => (opts.out ? fs.writeFileSync(opts.out, result) : process.stdout.write(result));
  if (opts.turns) {
    emit(JSON.stringify(entries.filter(e => e.user).map(({ line, ts, text }) => ({ line, ts, text }))) + "\n");
    return;
  }
  const out = render(entries, opts);
  const parts = [RESTORE_NOTE];
  const latest = !opts.numbers && opts.since === undefined && !opts.whole.length;
  if (latest && !opts.beforeBoundary && trailingResult)
    parts.push("[L" + trailingResult.line + "] Compact result\n" + trailingResult.text.split("\n\n## Earlier conversation record (")[0]);
  if (latest && (opts.beforeBoundary || spans.some(s => s.closed))) {
    const dir = path.join(cacheDir, "super-compact");
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^\d+\.md$/.test(n))
      .sort((a,b) => parseInt(b) - parseInt(a)) : [];
    for (const name of names) {
      const summary = fs.readFileSync(path.join(dir,name),"utf8").trim();
      if (!summary) continue;
      // A later native fallback may leave an older numbered file in place.
      // The persisted guide identifies the span even when switches were skipped.
      const through = Number(/An earlier switch[^\n]*?through L(\d+)/.exec(summary)?.[1]);
      const completed = spans.findLast(s => s.closed);
      if (!completed || (through ? through < completed.first || through >= (completed.endResult?.line ?? Infinity)
        : spans.filter(s => s.closed).length > 1)) break;
      const body = summary.split("\n\nAn earlier switch")[0];
      if (!out.includes(body) && !parts.some(part => part.includes(body))) parts.push(summary);
      break;
    }
  }
  if (out) parts.push(out);
  if (latest) {
    const file = path.join(require("./lib/cache-paths").CACHE_BASE, projectHash, "handoff.md");
    const { readHandoff, ownHandoff } = require("./lib/handoff");
    const span = entries.at(-1)?.span;
    const extra = opts.beforeBoundary ? ownHandoff(file, sessionId, span)
      : opts.running && readHandoff(file, opts.running, sessionId, span);
    if (extra) parts.push(extra);
  }
  if (parts.length === 1) return emit("No dialogue in the selected span.\n");
  parts.push("# Session references:\n" + (opts.original || originalPath || abs));
  emit(parts.join("\n\n") + "\n");
}

module.exports = { render, select };

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
