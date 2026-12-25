#!/usr/bin/env node
/**
 * precompact-prepare.js — started detached by precompact-watch.js when the context first reaches
 * the arm point under the auto-compact threshold (armPoint in precompact-watch.js). Forks the session from its transcript on disk and asks the
 * fork for the continuation summary — Claude Code: `claude -p --resume <sid> --fork-session`, which
 * reuses the session's prompt cache; Codex: `codex exec … fork <sid>` — then rewrites the marker:
 *
 *   { status: "ready", summary, lastSeen, coveredLine, ... }   or   { status: "failed", reason, ... }
 *
 * coveredLine is the transcript's line count when the fork started: the fork read the file as it
 * was then, so every line after it is newer than the summary. The version the watcher stamped stays in the
 * marker; a summary without this version's stamp is not used (lib/plugin-version.js).
 *
 * A Codex session is sent only when it is certain where it goes (lib/codex-fork.js). Otherwise it gets no summary:
 * the marker fails without a retry, and NO_SUMMARY_LOG beside it names the session and the reason once.
 *
 * Usage: node precompact-prepare.js <sessionId> <transcriptPath> <cwd> <markerPath> [claude|codex]
 * Runs with SUPER_COMPACT_FORK=1 (set by the watcher) so the fork's own hooks never arm again.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { forkSettings } = require("./lib/codex-fork.js");
const { sessionEnvironment } = require("./lib/codex-launch.js");
const hostPaths = require("./lib/host-paths.js");

const FORK_TIMEOUT_MS = 10 * 60_000;
const LAST_SEEN = "LAST SEEN:";
/** The instruction asks for 80 characters; models overshoot. */
const LAST_SEEN_MAX_CHARS = 400;
const NO_SUMMARY_LOG = "no-summary.log";
/** What Codex says, before it sends anything, when it has no such provider, no key for it, or no login. */
const REFUSED_BY_CODEX = /Model provider `[^`]*` not found|Missing environment variable: `[^`]*`|Not logged in/;

/**
 * The summary instruction, shared with hooks/super-compact.ts, which sends the same text when no
 * prepared summary is ready at compaction. It asks for sections A and B and ends with the LAST SEEN
 * line splitReply() reads.
 */
const SUMMARY_PROMPT = fs.readFileSync(path.join(__dirname, "super-compact-prompt.txt"), "utf8").trimEnd();

function countLines(file) {
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  let lines = 0;
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      for (let i = 0; i < n; i++) if (buf[i] === 10) lines++;
    }
  } finally {
    fs.closeSync(fd);
  }
  return lines;
}

/**
 * Splits the fork's reply at its closing LAST SEEN line; undefined when it does not close with one. The
 * line copies the first 80 characters of a message, line breaks included, so it may run over several
 * lines: asking for a single line threw away 36 of 122 good summaries of one session, each a second
 * request and another 100 s. A longer rest means the words stand inside the summary, which goes on.
 */
function splitReply(text) {
  const reply = String(text ?? "").trimEnd();
  const at = reply.lastIndexOf(`\n${LAST_SEEN}`);
  const lastSeen = reply.slice(at + 1 + LAST_SEEN.length).trim();
  if (at < 0 || lastSeen.length > LAST_SEEN_MAX_CHARS) return undefined;
  return { summary: reply.slice(0, at).trim(), lastSeen: lastSeen.replace(/\s+/g, " ") };
}

/**
 * Writes the outcome, unless the marker was cleared or armed anew meanwhile: a compaction ran, and a
 * summary of what stood before it must not pass for one of what came after.
 */
function finish(marker, body) {
  let current;
  try { current = JSON.parse(fs.readFileSync(marker, "utf8")); } catch { return; }
  if (current.armedAt === body.armedAt && current.pid === body.pid) writeMarker(marker, body);
}

function writeMarker(marker, body) {
  const tmp = `${marker}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
  fs.renameSync(tmp, marker);
}

/** Writes down why a session gets no summary, once: every later compaction of it would say the same. */
function logOnce(marker, sid, reason) {
  const file = path.join(path.dirname(marker), NO_SUMMARY_LOG);
  const entry = `${sid}: no summary is prepared, ${reason}`;
  let said = "";
  try { said = fs.readFileSync(file, "utf8"); } catch { /* the first entry */ }
  if (!said.includes(entry)) fs.appendFileSync(file, `${new Date().toISOString()} ${entry}\n`);
}

function main() {
  const [sid, transcript, cwd, marker, host] = process.argv.slice(2);
  if (!sid || !transcript || !marker) process.exit(1);
  let armed = {};
  try { armed = JSON.parse(fs.readFileSync(marker, "utf8")); } catch { /* rewritten below */ }
  // The pid lets a compaction waiting on this marker stop at once when this process is gone. Only
  // this process writes the marker while it runs, so no "ready" can be overwritten here.
  armed = { ...armed, pid: process.pid };
  writeMarker(marker, armed);

  const startedAt = Date.now();
  const coveredLine = countLines(transcript);
  const fork = host === "codex" ? forkCodex({ sid, transcript, cwd, marker, launch: armed.launch }) : forkClaude(sid, cwd);
  const base = { ...armed, host: host || "claude", coveredLine, startedAt, durationMs: Date.now() - startedAt };
  if (fork.unusable) {
    finish(marker, { ...base, status: "failed", reason: fork.unusable, retry: false });
    logOnce(marker, sid, fork.unusable);
    return;
  }
  const reply = fork.text !== undefined ? splitReply(fork.text) : undefined;
  if (!reply) {
    const reason = fork.reason || (fork.text !== undefined ? `no ${LAST_SEEN} line in the reply` : "no reply");
    finish(marker, { ...base, status: "failed", reason: String(reason).slice(0, 500), ...(fork.retry === false && { retry: false }) });
    return;
  }
  finish(marker, { ...base, status: "ready", summary: reply.summary, lastSeen: reply.lastSeen, ...fork.extra });
}

const spawnOptions = (cwd, env = process.env) => ({ cwd, env, encoding: "utf8", timeout: FORK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });

/**
 * The fork's own settings. verbose turns `--output-format json` into an array of events. Hooks
 * fire in the fork as in the session; measured, a SessionStart injection there cut the cache read
 * from 92K to 40.8K tokens.
 */
const FORK_SETTINGS = JSON.stringify({ verbose: false, disableAllHooks: true });

/** The result event of `claude -p --output-format json`: one object, or the last "result" of a verbose array. */
function resultEvent(out) {
  if (!Array.isArray(out)) return out;
  return out.filter((e) => e && e.type === "result").pop();
}

/** Claude Code: one tool-less turn on a fork of the session, which reuses its prompt cache. */
function forkClaude(sid, cwd) {
  const run = spawnSync(
    process.env.SUPER_COMPACT_CLAUDE || "claude",
    ["-p", SUMMARY_PROMPT, "--resume", sid, "--fork-session", "--output-format", "json", "--max-turns", "1", "--settings", FORK_SETTINGS],
    spawnOptions(cwd),
  );
  let parsed;
  try { parsed = JSON.parse(run.stdout); } catch { /* reported below */ }
  const out = resultEvent(parsed);
  // A parsed reply with no result object fails the same way on every retry, and each retry is a
  // full-context fork.
  if (parsed && (!out || typeof out !== "object")) return { reason: `exit ${run.status}: unexpected output shape`, retry: false };
  if (!out || out.is_error) {
    // Measured: a fork that exited 1 left stderr empty, so the reason said only "exit 1". stdout is
    // where `claude -p` puts its own error text, so its tail goes in too.
    const detail = run.error?.message || out?.result || (run.stderr || "").trim().slice(-500) || (run.stdout || "").trim().slice(-500);
    return { reason: `exit ${run.status}${detail ? `: ${detail}` : ""}` };
  }
  return {
    text: out.result,
    extra: {
      forkSessionId: out.session_id,
      costUsd: out.total_cost_usd,
      cacheReadTokens: out.usage?.cache_read_input_tokens,
      cacheWriteTokens: out.usage?.cache_creation_input_tokens,
    },
  };
}

/**
 * Codex: `codex exec fork` in a read-only sandbox. Exec options go before `fork` (after it they are
 * refused); --ephemeral keeps the fork out of the session list; -o writes the last reply to a file.
 * lib/codex-fork.js gives its settings, or { unusable } with the reason why the session is not sent. It runs in the
 * session's own environment, never in that of the hook.
 */
function forkCodex({ sid, transcript, cwd, marker, launch }) {
  const { env, unread } = launch?.pid ? sessionEnvironment(launch) : {};
  // It could be read when the session started, so its Codex has ended: the session's next hook tries again.
  if (unread && launch.start?.address) return { reason: unread };
  // Without an environment forkSettings() always finds a reason: no address was noted.
  const settings = forkSettings({ env: env ?? {}, home: hostPaths.homeDir(env), transcript, launch });
  if (settings.unusable) return settings;
  const lastMessage = `${marker}.codex-reply-${process.pid}.txt`;
  const run = spawnSync(
    process.env.SUPER_COMPACT_CODEX || "codex",
    ["exec", "--ephemeral", "-s", "read-only", "--skip-git-repo-check", "--json", ...settings.args, "-o", lastMessage, "fork", sid, SUMMARY_PROMPT],
    { ...spawnOptions(cwd, env), input: "" },
  );
  let text;
  try { text = fs.readFileSync(lastMessage, "utf8"); } catch { /* reported below */ }
  fs.rmSync(lastMessage, { force: true });
  const usage = codexUsage(run.stdout);
  if (text === undefined || run.status !== 0) {
    const said = `${run.stderr ?? ""}\n${codexError(run.stdout) ?? ""}`;
    const unusable = REFUSED_BY_CODEX.exec(said)?.[0];
    return unusable ? { unusable } : { reason: run.error?.message || said.trim().slice(-500) || `exit ${run.status}` };
  }
  return { text, extra: { cacheReadTokens: usage?.cached_input_tokens, inputTokens: usage?.input_tokens } };
}

/** The last event of one of these types in `codex exec --json` output. */
function lastEvent(stdout, ...types) {
  for (const line of String(stdout ?? "").split("\n").reverse()) {
    try {
      const ev = JSON.parse(line);
      if (types.includes(ev.type)) return ev;
    } catch { /* not an event line */ }
  }
  return undefined;
}

/** The usage of the fork's turn. */
const codexUsage = (stdout) => lastEvent(stdout, "turn.completed")?.usage;

/** What went wrong in the fork's turn; with --json it is said there, not on stderr. */
function codexError(stdout) {
  const ev = lastEvent(stdout, "turn.failed", "error");
  return ev?.error?.message ?? ev?.message;
}

if (require.main === module) main();

module.exports = { splitReply, countLines, codexUsage, SUMMARY_PROMPT };
