#!/usr/bin/env node
/**
 * precompact-prepare.js — started detached by precompact-watch.js when the context first reaches
 * the arm point under the auto-compact threshold (armPoint in precompact-watch.js). Forks the session from its transcript on disk and asks the
 * fork for the continuation summary — Claude Code: `claude -p --resume <sid> --fork-session`, which
 * reuses the session's prompt cache; Codex: `codex exec … fork <sid>` — then publishes the outcome for its own generation:
 *
 *   { status: "ready", schema: 1, source, summary, coveredLine, ... }   or   { status: "failed", reason, ... }
 *
 * coveredLine is the transcript's line count when the fork started: the fork read the file as it
 * was then, so every line after it is newer than the summary. The version the watcher stamped stays in the
 * marker; a summary without this version's stamp is not used (lib/plugin-version.js).
 *
 * A Codex session is sent only when it is certain where it goes (lib/codex-fork.js). Otherwise it gets no summary:
 * the marker fails without a retry, and NO_SUMMARY_LOG beside it names the session and the reason once.
 *
 * Usage: node precompact-prepare.js <sessionId> <transcriptPath> <cwd> <markerPath> [claude|codex] [generation]
 * Runs with SUPER_COMPACT_FORK=1 (set by the watcher) so the fork's own hooks never arm again.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { forkSettings } = require("./lib/codex-fork.js");
const { sessionEnvironment } = require("./lib/codex-launch.js");
const hostPaths = require("./lib/host-paths.js");

const { FORK_TIMEOUT_MS, readMarker, finish } = require("./precompact-wait.js");
const { isOwn } = require("./lib/plugin-version.js");
const { splitReply, writerContext } = require("./lib/compact-rules.js");
const { previousSummary } = require("./lib/compact-state.js");
const NO_SUMMARY_LOG = "no-summary.log";
/** What Codex says, before it sends anything, when it has no such provider, no key for it, or no login. */
const REFUSED_BY_CODEX = /Model provider `[^`]*` not found|Missing environment variable: `[^`]*`|Not logged in/;

/**
 * The summary instruction, shared with hooks/super-compact.ts, which sends the same text when no
 * prepared summary is ready at compaction. It asks for sections A and B and ends with the LAST SEEN
 * line splitReply() reads.
 */
const { SUMMARY_PROMPT, writerInput } = require("./lib/writer-input.js");

/** Writes down why a session gets no summary, once: every later compaction of it would say the same. */
function logOnce(marker, sid, reason) {
  const file = path.join(path.dirname(marker), NO_SUMMARY_LOG);
  const entry = `${sid}: no summary is prepared, ${reason}`;
  let said = "";
  try { said = fs.readFileSync(file, "utf8"); } catch { /* the first entry */ }
  if (!said.includes(entry)) fs.appendFileSync(file, `${new Date().toISOString()} ${entry}\n`);
}

function main() {
  const [sid, transcript, cwd, marker, host = "claude", generation] = process.argv.slice(2);
  if (!sid || !transcript || !marker || !["claude", "codex"].includes(host)) process.exit(1);
  const current = readMarker(marker);
  if (!isOwn(current) || current.status !== "running" || current.generation !== generation) return;
  if (current.sid !== sid || current.transcript !== transcript || current.host !== host) return;
  const armed = { ...current, pid: process.pid };
  const startedAt = Date.now();
  let cut, input;
  try {
    cut = host === "codex"
      ? require("./lib/codex-conversation.js").prepareRollout(transcript, sid)
      : require("./transcript-lines.js").prepareSnapshot(transcript, sid);
    if (!cut.source || !Number.isSafeInteger(cut.lineCount) || cut.lineCount < 1) throw Error("invalid-snapshot");
    const previous = previousSummary(marker, host, sid, transcript);
    const context = writerContext({ ...cut, path: transcript, previous }, { host, sid });
    const prompt = writerInput(cwd, sid, context);
    if (prompt !== SUMMARY_PROMPT) input = prompt;
  } catch {
    finish(marker, { ...armed, status: "failed", reason: "context-unavailable" });
    return;
  }
  // A snapshot can outlast the compaction that requested it.
  const active = readMarker(marker);
  if (!isOwn(active) || active.status !== "running" || active.generation !== generation ||
      active.armedAt !== armed.armedAt || active.transcript !== transcript || active.sid !== sid || active.host !== host) return;
  const fork = host === "codex"
    ? forkCodex({ sid, transcript, cwd, marker, launch: armed.launch, input })
    : forkClaude(sid, cwd, input);
  const base = { ...armed, coveredLine: cut.lineCount, startedAt, durationMs: Date.now() - startedAt };
  if (fork.unusable) {
    finish(marker, { ...base, status: "failed", reason: fork.unusable, retry: false });
    logOnce(marker, sid, fork.unusable);
    return;
  }
  const summary = splitReply(fork.text);
  if (!summary) {
    const reason = fork.reason || (fork.text !== undefined ? "invalid-result" : "empty-reply");
    finish(marker, { ...base, status: "failed", reason });
    return;
  }
  finish(marker, { ...base, status: "ready", schema: 1, source: cut.source, summary, ...fork.extra });
}

const spawnOptions = (cwd, env = process.env) => ({ cwd, env, encoding: "utf8", timeout: FORK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });

/**
 * The fork's own settings. verbose turns `--output-format json` into an array of events. Hooks
 * can inject extra context and invalidate the cache prefix.
 */
const FORK_SETTINGS = JSON.stringify({ verbose: false, disableAllHooks: true });

/** The result event of `claude -p --output-format json`: one object, or the last "result" of a verbose array. */
function resultEvent(out) {
  if (!Array.isArray(out)) return out;
  return out.filter((e) => e && e.type === "result").pop();
}

/** Claude Code: one tool-less turn on a fork of the session, which reuses its prompt cache. */
function forkClaude(sid, cwd, input) {
  const prompt = input ? [] : [SUMMARY_PROMPT];
  const run = spawnSync(
    process.env.SUPER_COMPACT_CLAUDE || "claude",
    ["-p", ...prompt, "--resume", sid, "--fork-session", "--output-format", "json", "--max-turns", "1", "--settings", FORK_SETTINGS],
    { ...spawnOptions(cwd), input },
  );
  let parsed;
  try { parsed = JSON.parse(run.stdout); } catch { /* reported below */ }
  const out = resultEvent(parsed);
  if (parsed && (!out || typeof out !== "object")) return { reason: "invalid-result" };
  if (!out || out.is_error || run.status !== 0) return { reason: run.error ? "claude-spawn-failed" : "claude-fork-failed" };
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
function forkCodex({ sid, transcript, cwd, marker, launch, input }) {
  const { env, unread } = launch?.pid ? sessionEnvironment(launch) : {};
  // It could be read when the session started, so its Codex has ended: the session's next hook tries again.
  if (unread && launch.start?.address) return { reason: unread };
  // Without an environment forkSettings() always finds a reason: no address was noted.
  const settings = forkSettings({ env: env ?? {}, home: hostPaths.homeDir(env), transcript, launch });
  if (settings.unusable) return settings;
  const lastMessage = `${marker}.codex-reply-${process.pid}.txt`;
  const prompt = input ? "-" : SUMMARY_PROMPT;
  const run = spawnSync(
    process.env.SUPER_COMPACT_CODEX || "codex",
    ["exec", "--ephemeral", "-s", "read-only", "--skip-git-repo-check", "--json", ...settings.args, "-o", lastMessage, "fork", sid, prompt],
    { ...spawnOptions(cwd, env), input: input ?? "" },
  );
  let text;
  try { text = fs.readFileSync(lastMessage, "utf8"); } catch { /* reported below */ }
  fs.rmSync(lastMessage, { force: true });
  const usage = codexUsage(run.stdout);
  if (text === undefined || run.status !== 0) {
    const said = `${run.stderr ?? ""}\n${codexError(run.stdout) ?? ""}`;
    const refusal = REFUSED_BY_CODEX.exec(said)?.[0];
    if (refusal) return { unusable: refusal.startsWith("Model") ? "provider-not-found" :
      refusal.startsWith("Missing") ? "missing-provider-variable" : "Not logged in" };
    return { reason: run.error ? "codex-spawn-failed" : "codex-fork-failed" };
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

module.exports = { finish, splitReply, codexUsage, SUMMARY_PROMPT };
