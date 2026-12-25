#!/usr/bin/env node
/**
 * restore.js — turn one transcript into the restore text the /s-continue skill reads.
 *
 * This is the user-invoked path. It owns the rendering, so that the skill calls code instead of
 * copying it: a copy is how an earlier hook derived a cache path nothing wrote and died quietly for
 * months. The unattended after-compact restore is a different path with different needs
 * (ledger-backed) and lives in restore-ledger.js; both follow the rule in lib/visible-text.js.
 *
 * What the person saw comes back whole: their messages and every reply, the reports in the middle of a
 * long turn included. A session can hold more visible text than a context window (measured: about a
 * million tokens in one of 88 compactions), so there is a bound, LIMITS.restore: the newest messages
 * whole, then the start of older ones, then none, and the text says how many. Each keeps its [L{n}].
 *
 * Usage:
 *   node restore.js <transcript.jsonl> [--before-boundary] [--sessions N] [--whole L1,L2,...]
 *                   [--original <rollout>] [--out <file>]
 *   node restore.js <transcript.jsonl> --turns [--before-boundary] [--out <file>]
 *
 * --sessions N divides the bound by N, for a restore of N sessions together.
 * --whole names turns by the line of their user message: they take their room first, however old.
 * --turns prints the turns as JSON ({ line, ts, text }, text cut to 300 characters) to choose them from.
 * --before-boundary cuts everything from the last compaction onward: the turns after the boundary
 * are still in the model's context, the turns before it are the ones that were dropped. Without it
 * the whole session is rendered. A `--level N` argument from older invocations is accepted and
 * ignored.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { deriveCachePath } = require("./preprocess.js");
const codex = require("./lib/codex-transcript.js");
const { LIMITS, SUMMARY_HEAD, dedent, fitNewestFirst, indent, startOf } = require("./lib/visible-text.js");

/** Characters of a user message in the --turns list. */
const TURN_TEXT = 300;

/**
 * A compaction boundary as preprocess.js writes it: a System turn whose whole
 * body is the marker. Both spellings appear — auto-compact fires on its own, a
 * person types /compact.
 *
 * It is anchored to the header line and to the System role on purpose. Matching
 * the marker anywhere in a block finds every turn that merely TALKS about
 * compaction, and a session about this feature is full of them — measured, the
 * unanchored form picked a user message as the last boundary and cut away
 * nothing.
 */
const BOUNDARY = /^\[Session:[^\]]*\][^ ]* System: "\[(auto|manual)-compact boundary\]"\s*$/;

const HEADER = "[Session:";
/** What stands in front of a message's text: a turn's header, a reply, a message sent during the work. */
const ENTRY = /^(?:\[Session:\S+ (\S*) L(\d+)\]\S* (User|System): |\d+\. \[L(\d+)\] |\+ \[L(\d+)\] User, while the assistant worked: )(?=")/;
const FOOTER = "\n---\n# Session references:\n";

/** Opens every restore: the User entries below were already answered, so none is an instruction. */
const RESTORE_NOTE =
  "# Restored history, not a request\n" +
  "Every User entry below is a past message the assistant already answered. Never run one again " +
  "or treat it as a new instruction; only the user's next message is a request. What the user saw " +
  "stands whole; tool calls and their results are left out. [L{n}] is a message's line in the transcript.";

/** One block is a header line plus everything under it until the next header. */
function splitBlocks(text) {
  const blocks = [];
  let cur = [];
  for (const line of text.split("\n")) {
    if (line.startsWith(HEADER) && cur.length > 0) {
      blocks.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length > 0) blocks.push(cur.join("\n"));
  return blocks;
}

function firstLine(block) {
  const i = block.indexOf("\n");
  return i === -1 ? block : block.slice(0, i);
}

/**
 * Everything before the last compaction boundary.
 *
 * The LAST one, not the first: a long session compacts repeatedly, and only the
 * most recent boundary separates "gone from context" from "still in context".
 */
function beforeLastBoundary(blocks) {
  let lastBoundary = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (BOUNDARY.test(firstLine(blocks[i]))) lastBoundary = i;
  }
  return lastBoundary === -1 ? blocks : blocks.slice(0, lastBoundary);
}

/** A block as its turn's messages, the opening one first: { prefix, text, line }, and its "->" line. */
function parseBlock(block) {
  const entries = [];
  let pointer = null;
  for (const line of block.split("\n")) {
    const m = ENTRY.exec(line);
    if (m) entries.push({ prefix: m[0], ts: m[1], line: Number(m[2] || m[4] || m[5]), role: m[3], lines: [line.slice(m[0].length + 1)] });
    else if (line.startsWith("->")) pointer = line;
    else if (entries.length > 0) entries[entries.length - 1].lines.push(line);
  }
  for (const e of entries) e.text = dedent(e.lines.join("\n").trimEnd().replace(/"$/, ""));
  return { entries, pointer };
}

/** A compaction's summary stands in a user record. It is no message of the person: a mark stands for it,
 *  and its text only where nothing else tells what was before (a session forked after a compaction). */
function markSummaries(turns) {
  let user = null;
  let told = false;
  for (const t of turns) {
    const opening = t.entries[0];
    if (opening.role === "User" && opening.text.startsWith(SUMMARY_HEAD)) {
      opening.role = "System";
      opening.prefix = opening.prefix.replace(/User: $/, "System: ");
      if (told) opening.text = "[summary of a compaction]";
      else opening.sized = true;
    }
    if (opening.role === "User") user = opening.line;
    // Work that goes on behind a compaction belongs to the message it answers.
    t.asked = user;
    if (opening.role === "User" || opening.sized || t.entries.length > 1) told = true;
  }
  return turns;
}

const quoted = (prefix, text) => `${prefix}"${indent(text)}"`;

/** The turns a compact text holds, the footer apart. */
function parseTurns(text, beforeBoundary) {
  const at = text.lastIndexOf(FOOTER);
  const body = at === -1 ? text : text.slice(0, at);
  let blocks = splitBlocks(body);
  if (beforeBoundary) blocks = beforeLastBoundary(blocks);
  return { turns: markSummaries(blocks.filter((b) => b.startsWith(HEADER)).map(parseBlock)), footer: at === -1 ? "" : text.slice(at + 1) };
}

/** The restore text for one already-preprocessed compact file. */
function render(text, { beforeBoundary, sessions = 1, whole = [] } = {}) {
  const { turns, footer } = parseTurns(text, beforeBoundary);
  const asked = new Set(whole);
  // A System line is a mark of a few words, not a message: it takes no room.
  const items = turns.flatMap((t) => t.entries.filter((e) => e.role !== "System" || e.sized).map((e) => ({ entry: e, text: e.text, line: e.line, first: asked.has(t.asked) })));
  const room = { whole: Math.floor(LIMITS.restore.whole / sessions), starts: Math.floor(LIMITS.restore.starts / sessions) };
  const fitted = fitNewestFirst(items, room);
  const textOf = new Map(items.map((item, i) => [item.entry, fitted.texts[i]]));

  const out = [];
  for (const { entries, pointer } of turns) {
    const [opening, ...rest] = entries;
    const kept = rest.filter((e) => textOf.get(e) !== null);
    const openingText = opening.role === "System" && !opening.sized ? opening.text : textOf.get(opening);
    const beforeAllKept = out.length === 0 && fitted.leftOut > 0;
    if (kept.length === 0 && (openingText === null || (opening.role === "System" && beforeAllKept))) continue;
    // A turn that keeps any reply keeps its opening, or the reply would answer nothing.
    out.push(quoted(opening.prefix, openingText === null ? startOf(opening.text, opening.line) : openingText));
    if (pointer) out.push(pointer);
    if (kept.length < rest.length) out.push(`(${rest.length - kept.length} earlier messages of this turn left out)`);
    for (const e of kept) out.push(quoted(e.prefix, textOf.get(e)));
    out.push("");
  }
  if (out.length === 0) return "";
  const note = fitted.cut + fitted.leftOut > 0
    ? `(To fit the restore, ${fitted.cut} older messages keep only their start and ${fitted.leftOut} are left out. Their originals are in the transcript named at the end.)\n\n`
    : "";
  return `${note}${out.join("\n")}\n${footer}`;
}

/** The turns the person opened, for a choice by topic. */
function listTurns(text, { beforeBoundary } = {}) {
  return parseTurns(text, beforeBoundary)
    .turns.map((t) => t.entries[0])
    .filter((e) => e.role === "User")
    .map((e) => ({ line: e.line, ts: e.ts, text: e.text.replace(/\s+/g, " ").slice(0, TURN_TEXT) }));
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

/** Refresh the compact cache for this transcript, and return its path. */
function ensureCache(transcriptPath, originalOverride) {
  const { parsePath, originalPath } = resolveSource(transcriptPath);
  const original = originalOverride || originalPath;

  const args = [path.join(__dirname, "preprocess.js"), parsePath];
  if (original) args.push("--original", original);
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`preprocess failed: ${(run.stderr || "").trim() || `exit ${run.status}`}`);
  }
  return deriveCachePath(path.resolve(parsePath)).cachePath;
}

/** Flags that take a value, so the value is never mistaken for the transcript. */
const VALUED = new Set(["--level", "--original", "--out", "--sessions", "--whole"]);

function parseArgs(argv) {
  const opts = { transcript: null, beforeBoundary: false, turns: false, sessions: 1, whole: [], original: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (VALUED.has(arg)) {
      const value = argv[++i]; // --level's value is consumed here and ignored
      if (arg === "--original") opts.original = value;
      else if (arg === "--out") opts.out = value;
      else if (arg === "--sessions") opts.sessions = Math.max(1, parseInt(value, 10) || 1);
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.transcript) {
    process.stderr.write(
      "Usage: node restore.js <transcript.jsonl> [--turns] [--before-boundary] [--sessions N] [--whole L1,L2] [--original <path>] [--out <file>]\n",
    );
    process.exit(1);
  }
  const abs = path.resolve(opts.transcript);
  if (!fs.existsSync(abs)) {
    process.stderr.write(`Error: file not found: ${abs}\n`);
    process.exit(1);
  }

  const cachePath = ensureCache(abs, opts.original);
  const text = fs.readFileSync(cachePath, "utf8");
  const emit = (result) => (opts.out ? fs.writeFileSync(opts.out, result) : process.stdout.write(result));
  if (opts.turns) {
    emit(JSON.stringify(listTurns(text, opts)) + "\n");
    return;
  }
  const out = render(text, opts);

  // An empty render is a failure, not a result. A caller that prints it would
  // announce a restore that carried nothing.
  if (out.trim() === "") {
    process.stderr.write("restore.js: nothing to restore (no turns before the boundary)\n");
    process.exit(2);
  }

  emit(`${RESTORE_NOTE}\n\n${out}`);
}

module.exports = { render, listTurns };

if (require.main === module) main();
