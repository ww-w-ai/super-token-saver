#!/usr/bin/env node
/**
 * precompact-watch.js — PostToolUse / Stop hook. Measures the context the way Claude Code's
 * auto-compact check does and, the first time it reaches the arm point (armPoint) under the
 * auto-compact threshold, starts precompact-prepare.js in the background exactly once.
 *
 * Runs after every tool call, so it reads only the transcript's tail: the window doubles until it
 * holds a whole line carrying `message.usage` (one transcript line can exceed any fixed window).
 *
 * Context size = the engine's tokenCountWithEstimation (2.1.88 utils/tokens.ts):
 *   usage(input + cache_creation + cache_read + output) of the last API response, anchored at the
 *   first record split from that response (same message.id), plus a chars/4 estimate of every
 *   message after the anchor (services/tokenEstimation.ts rules). At PostToolUse the tool result is
 *   not in the transcript yet, so its tool_response is estimated and added.
 *   Codex: the usage its rollout reports, plus the rows after it (see "Codex" below).
 * Threshold = the one the engine reports, which hooks/super-compact.ts writes to <sid>.engine.json at
 *   the start of a turn. The engine may take it from a server-side setting no file here holds. Without
 *   the module, or when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE is set, which that report leaves out, the
 *   engine's autoCompactThreshold (2.1.310 Tb/B7/MQ) is worked out here:
 *   window = CLAUDE_CODE_AUTO_COMPACT_WINDOW, else settings autoCompactWindow, else the model window,
 *   capped by the model window; minus min(max output, 20,000); minus 13,000
 *   (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: min(floor(effective * pct / 100), effective - 13,000)).
 *   Capped by the context size an auto-compaction of the same model actually ran at, when lower
 *   (<data>/.super-compact/observed-thresholds.json; see "observed thresholds" below).
 *   Codex: lib/codex-limit.js, corrected by the same observed thresholds.
 *
 * Exactly once per compaction: the marker <data>/.super-compact/<sid>.prepared.json is created with
 * O_EXCL, so of several hooks firing at once (parallel tool calls) one wins. A failed preparation is
 * retried up to MAX_ATTEMPTS, the takeover claimed by an atomic rename. The marker is cleared when a
 * compaction used it or when the transcript holds a compaction boundary newer than it, never by the size
 * of the context: a rebuilt conversation can stand at 40 to 70% of the threshold. A marker of another
 * version of the plugin (lib/plugin-version.js) is replaced at the arm point, whatever its state.
 *
 * Skips: subagent hooks (agent_id), the preparation fork itself (SUPER_COMPACT_FORK), and sessions
 * where auto-compact is off. Prints nothing; never fails the tool call (always exits 0).
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { reportedWindow } = require("./lib/codex-fork.js");
const { runningLaunch } = require("./lib/codex-launch.js");
const { codexPoint } = require("./lib/codex-limit.js");
const { forEachLine } = require("./lib/codex-transcript.js");
const hostPaths = require("./lib/host-paths.js");
const { isOwn, version } = require("./lib/plugin-version.js");

/**
 * The summary is prepared when the tokens left to the threshold fall to 10% of it or to 30,000, whichever
 * is more, but never under half of the threshold, so that a very small window does not
 * start right after a compaction.
 */
const ARM_LEAD_FRACTION = 0.1;
const ARM_LEAD_MIN_TOKENS = 30_000;
const ARM_FLOOR_FRACTION = 0.5;
/** An auto-compaction under this share of the computed threshold ran at a lower limit than computed. */
const OBSERVED_FRACTION = 0.95;
const MAX_ATTEMPTS = 3;
const RUNNING_STALE_MS = 15 * 60_000;
const TAIL_START_BYTES = 64 * 1024;
const MAX_OUTPUT_CAP = 20_000;
const AUTOCOMPACT_BUFFER = 13_000;
const DEFAULT_WINDOW = 200_000;
const ONE_M_WINDOW = 1_000_000;
const IMAGE_TOKENS = 2_000;

const BOUNDARY_START_BYTES = 256 * 1024;
const BOUNDARY_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Claude Code's idle compaction (2.1.299+) also records trigger "auto", about 54 minutes after the
 * last request and at any size over its 200K minimum. A compaction that started after this much
 * quiet says nothing about the threshold, so it is not learned.
 */
const IDLE_QUIET_MS = 45 * 60_000;

const dataDir = (home) => path.join(hostPaths.dataBase(home), ".super-compact");
const markerPath = (home, sid) => path.join(dataDir(home), `${sid}.prepared.json`);
/** This session's last measurement and its transcript; a later one under half of it means a compaction ran between. */
const seenPath = (home, sid) => path.join(dataDir(home), `${sid}.seen.json`);
/** The threshold the engine itself reported for this session, written by the hooks module. */
const enginePath = (home, sid) => path.join(dataDir(home), `${sid}.engine.json`);
/** What a Codex session's address was when it started; written by codex-session-start.js alone. */
const startPath = (home, sid) => path.join(dataDir(home), `${sid}.start.json`);
/** Per model, the context size an auto-compaction actually ran at when that was under the threshold. */
const observedPath = (home) => path.join(dataDir(home), "observed-thresholds.json");

// ───────────────────────────── context size ─────────────────────────────

const rough = (text) => Math.round(String(text ?? "").length / 4);

/**
 * What holds a picture, a file or a sound as base64: Claude Code's blocks and those of tool results over MCP
 * (`audio` is one), the PDF its Read hands to a hook, then Codex's (`input_audio` in a message or a tool result).
 * Its length says nothing of what the model pays, so each counts as IMAGE_TOKENS; Codex's own estimate of a
 * picture is 1,843 (RESIZED_IMAGE_BYTES_ESTIMATE, 7,373 bytes at 4 a token), of a sound 10 tokens a second.
 */
const PICTURE_TYPES = new Set(["image", "document", "pdf", "audio", "input_image", "input_audio", "image_generation_call"]);

/** Two results of Claude Code's tools say it without a type: Bash that printed a picture, and a plot in a notebook's cell. */
const isPicture = (value) => PICTURE_TYPES.has(value?.type) || value?.isImage === true || typeof value?.image_data === "string";

/** A value by the length of its JSON, the pictures anywhere in it by IMAGE_TOKENS each. All that is counted by its JSON goes through here. */
function jsonTokens(value) {
  let pictures = 0;
  const json = JSON.stringify(value, (_, v) => {
    if (!isPicture(v)) return v;
    pictures++;
    return undefined;
  });
  return rough(json) + pictures * IMAGE_TOKENS;
}

function blockTokens(block) {
  if (typeof block === "string") return rough(block);
  if (!block || typeof block !== "object") return 0;
  if (isPicture(block)) return IMAGE_TOKENS;
  switch (block.type) {
    case "text": return rough(block.text);
    case "tool_result": return contentTokens(block.content);
    case "tool_use": return rough((block.name ?? "") + JSON.stringify(block.input ?? {}));
    case "thinking": return rough(block.thinking);
    case "redacted_thinking": return rough(block.data);
    default: return jsonTokens(block);
  }
}

function contentTokens(content) {
  if (!content) return 0;
  if (typeof content === "string") return rough(content);
  if (!Array.isArray(content)) return 0;
  return content.reduce((sum, b) => sum + blockTokens(b), 0);
}

/** Attachment types normalizeAttachmentForAPI sends nothing for (2.1.88 utils/messages.ts). */
const NO_API_ATTACHMENTS = new Set([
  "already_read_file", "command_permissions", "edited_image_file", "hook_cancelled", "hook_error_during_execution",
  "hook_non_blocking_error", "hook_system_message", "structured_output", "hook_permission_decision",
  "autocheckpointing", "background_task_status", "todo", "task_progress", "ultramemory",
]);
const CONTEXT_HOOK_EVENTS = new Set(["SessionStart", "UserPromptSubmit"]);

function attachmentTokens(a) {
  if (NO_API_ATTACHMENTS.has(a.type)) return 0;
  if (a.type === "hook_success") {
    if (!CONTEXT_HOOK_EVENTS.has(a.hookEvent) || !a.content) return 0;
    return rough(`<system-reminder>\n${a.hookName} hook success: ${a.content}\n</system-reminder>`);
  }
  return jsonTokens(a);
}

/** One transcript row's share of the API request, by the engine's rough rules; 0 for non-API rows. */
function rowTokens(row) {
  if ((row.type === "user" || row.type === "assistant") && row.message?.content) return contentTokens(row.message.content);
  if (row.type === "attachment" && row.attachment) return attachmentTokens(row.attachment);
  return 0;
}

const usageOf = (row) =>
  row.type === "assistant" && !row.isSidechain && row.message?.usage && row.message.model !== "<synthetic>"
    ? row.message.usage
    : undefined;

const usageTokens = (u) =>
  (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);

/**
 * tokenCountWithEstimation over parsed rows (oldest first). `complete` says the rows reach the start
 * of the transcript; when they do not and the anchor walk runs off their start, the answer is
 * undefined so the caller widens the window.
 */
function contextTokens(rows, complete) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const usage = usageOf(rows[i]);
    if (!usage) continue;
    const id = rows[i].message.id;
    let anchor = i;
    let j = i - 1;
    for (; j >= 0; j--) {
      const priorId = rows[j].type === "assistant" ? rows[j].message?.id : undefined;
      if (priorId === undefined) continue;
      if (priorId === id) anchor = j;
      else break;
    }
    if (j < 0 && !complete && id) return undefined;
    let after = 0;
    for (let k = anchor + 1; k < rows.length; k++) after += rowTokens(rows[k]);
    return { tokens: usageTokens(usage) + after, model: rows[i].message.model, rows: rows.slice(anchor + 1) };
  }
  return complete ? { tokens: rows.reduce((s, r) => s + rowTokens(r), 0), model: undefined, rows } : undefined;
}

/** Whole rows of the last `bytes` of the file; the first line is dropped unless the read starts at 0. */
function tailRows(fd, size, bytes) {
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  const lines = buf.toString("utf8").split("\n");
  if (start > 0) lines.shift();
  const rows = [];
  for (const line of lines) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a line still being written */ }
  }
  return { rows, complete: start === 0 };
}

// ───────────────────────────── Codex ─────────────────────────────
//
// A Codex rollout opens with a session_meta row. A response leaves its rows, then (0.169+) a
// token_usage_record with its size; the results of its calls follow, and a token_count row with the same
// size and the model's window comes only after them. So the results are counted from the response on, not
// from the token_count, or the last step's results are missing.

const CODEX_HEAD_BYTES = 256;
/** What Codex keeps of one tool result, in tokens: truncation_policy of every model in its catalog. */
const CODEX_RESULT_TOKENS = 10_000;

/** True when the transcript is a Codex rollout: its first row is session_meta. */
function isCodexRollout(transcript) {
  let fd;
  try {
    fd = fs.openSync(transcript, "r");
    const buf = Buffer.alloc(CODEX_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return /"type":"session_meta"/.test(buf.toString("utf8", 0, n));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const codexRowTokens = (row) => (row.type === "response_item" ? jsonTokens(row.payload ?? {}) : 0);
const codexCount = (row) => (row.type === "event_msg" && row.payload?.type === "token_count" ? row.payload.info : undefined);

/** Whether a row is part of what the model wrote in a response. */
const isCodexOutput = (row) =>
  row.type === "response_item" && (row.payload?.role === "assistant" || row.payload?.type === "reasoning" || /_call$/.test(row.payload?.type ?? ""));

/** Where the rows a token_count did not hold yet start: behind the last row the model wrote. */
function behindResponse(rows, i) {
  let at = i;
  while (at > 0 && !isCodexOutput(rows[at - 1]) && rows[at - 1].type !== "compacted") at--;
  return at;
}

/**
 * The context size of a Codex rollout: the last response's usage plus the rows after it. Behind a compaction
 * without a request yet it is the size Codex itself estimates there.
 */
function codexContextTokens(rows, complete) {
  let model;
  let window;
  for (const r of rows) {
    if (r.type === "turn_context" && r.payload?.model) model = r.payload.model;
    window = reportedWindow(r) ?? window;
  }
  const measured = (tokens, from) => ({ tokens: tokens + rows.slice(from).reduce((s, r) => s + codexRowTokens(r), 0), model, window, rows: rows.slice(from) });
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type === "compacted") {
      const estimate = rows.slice(i).map((r) => codexCount(r)?.last_token_usage?.total_tokens).find((n) => n > 0);
      return window === undefined && !complete ? undefined : measured(estimate ?? 0, i + 1);
    }
    const isRecord = rows[i].type === "token_usage_record";
    const usage = isRecord ? rows[i].payload?.usage : codexCount(rows[i])?.last_token_usage;
    if (!(usage?.input_tokens > 0)) continue;
    // A tail that starts between the response and its count, or before any window, is too short.
    const from = isRecord ? i + 1 : behindResponse(rows, i);
    if (!complete && (from === 0 || window === undefined)) return undefined;
    return measured(usage.input_tokens + (usage.output_tokens ?? 0), from);
  }
  return complete ? measured(0, rows.length) : undefined;
}

/**
 * The size of the first request since the last compaction, and of the first one of the span that compaction
 * ended; read once per span, since it takes the whole file.
 */
function codexPrefixes(transcript) {
  let current;
  let ended;
  forEachLine(transcript, (line) => {
    const head = line.slice(0, 200);
    if (/"type":"compacted"/.test(head)) [ended, current] = [current, undefined];
    else if (current === undefined && /"type":"token_count"/.test(head)) current = JSON.parse(line).payload.info?.last_token_usage?.input_tokens || undefined;
  });
  return { current, ended };
}

/**
 * A `compacted` row in the shape of Claude Code's compactMetadata. The size is that of the request that wrote
 * the summary. Codex does not record why it compacted: a turn that ends without another word of the model was
 * a /compact or a compaction at the end of a turn, and a change of model or of its compaction format around
 * it was the reason then. Neither tells the point.
 */
function codexCompactMetadata(rows, i) {
  const id = rows[i].payload?.compaction_response_id;
  const request = id && rows.slice(Math.max(0, i - 3), i).find((r) => r.type === "token_usage_record" && r.payload?.response_id === id);
  const preTokens = request?.payload.usage?.input_tokens ?? codexContextTokens(rows.slice(0, i), true)?.tokens;
  const behind = rows.slice(i + 1);
  const end = behind.findIndex((r) => r.type === "event_msg" && (r.payload?.type === "task_complete" || r.payload?.type === "turn_aborted"));
  const goesOn = behind.slice(0, end === -1 ? undefined : end).some(isCodexOutput);
  const turns = [...rows.slice(0, i).filter((r) => r.type === "turn_context").slice(-2), ...behind.filter((r) => r.type === "turn_context").slice(0, 1)];
  const isSameModel = new Set(turns.map((r) => `${r.payload?.model} ${r.payload?.comp_hash}`)).size <= 1;
  return { trigger: goesOn && isSameModel ? "auto" : "other", preTokens };
}

/** Context size from the transcript tail, doubling the window until the anchor is whole. */
function measureTranscript(transcript, measure = contextTokens) {
  const fd = fs.openSync(transcript, "r");
  try {
    const size = fs.fstatSync(fd).size;
    for (let bytes = TAIL_START_BYTES; ; bytes *= 2) {
      const { rows, complete } = tailRows(fd, size, bytes);
      const measured = measure(rows, complete);
      if (measured) return measured;
      if (complete) return { tokens: 0, model: undefined, rows: [] };
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** The size of the PostToolUse result, which is not in the transcript yet; 0 when a row already carries it. */
function pendingToolTokens(input, rowsAfterAnchor) {
  if (input.hook_event_name !== "PostToolUse" || input.tool_response === undefined) return 0;
  const id = input.tool_use_id;
  const written = id && rowsAfterAnchor.some((r) =>
    (Array.isArray(r.message?.content) && r.message.content.some((b) => b?.type === "tool_result" && b.tool_use_id === id)) ||
    (r.payload?.call_id === id && /_output$/.test(r.payload.type ?? "")));
  if (written) return 0;
  const resp = input.tool_response;
  return typeof resp === "string" ? rough(resp) : jsonTokens(resp);
}

// ───────────────────────────── threshold ─────────────────────────────

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; }
}

/** The settings Claude Code merges, as far as files hold them. */
const loadSettings = (env, home, cwd) =>
  hostPaths.settingsFiles(env, home, cwd).reduce((acc, f) => ({ ...acc, ...(readJson(f) ?? {}) }), {});

const positiveInt = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

function configuredWindow(setting, model) {
  if (setting === undefined || setting === "auto") return undefined;
  if (typeof setting !== "object") return positiveInt(setting);
  const byModel = setting.byModel ?? {};
  const key = Object.keys(byModel).find((k) => model && model.includes(k));
  const v = key !== undefined ? byModel[key] : setting.default;
  return v === "auto" ? undefined : positiveInt(v);
}

/** The model's own window when the transcript or settings name it; undefined when unknown. */
function modelWindow(model, settings) {
  if (/\[1m\]/i.test(`${model ?? ""} ${settings.model ?? ""}`)) return ONE_M_WINDOW;
  return undefined;
}

/** autoCompactThreshold as Claude Code computes it, and where the window came from. */
function autoCompactThreshold({ env, settings, model }) {
  const ctx = modelWindow(model, settings);
  const envWindow = positiveInt(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const configured = envWindow ?? configuredWindow(settings.autoCompactWindow, model);
  const source = envWindow !== undefined ? "env" : configured !== undefined ? "settings" : ctx !== undefined ? "model" : "default";
  const window = configured !== undefined ? Math.min(ctx ?? configured, configured) : ctx ?? DEFAULT_WINDOW;
  const maxOut = Math.min(positiveInt(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) ?? MAX_OUTPUT_CAP, MAX_OUTPUT_CAP);
  const effective = window - maxOut;
  const plain = effective - AUTOCOMPACT_BUFFER;
  const pct = parseFloat(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  const threshold = pct > 0 && pct <= 100 ? Math.min(Math.floor(effective * (pct / 100)), plain) : plain;
  return { threshold, window, source };
}

// ───────────────────────── observed thresholds ─────────────────────────
//
// The engine's `auto` covers a prompt refused as too long as well as the threshold, so a model can
// compact under the threshold this script computes. The point such a compaction ran at is recorded
// per model and caps the computed threshold from then on. Idle compaction records `auto` too and is
// ignored because the quiet interval tells us nothing about the threshold.

/**
 * How long the conversation had been quiet when the boundary's compaction started: from the last
 * user or assistant row before it to the boundary's timestamp minus its duration. Undefined when a
 * timestamp is missing.
 */
function quietBefore(rows, i) {
  const at = Date.parse(rows[i].timestamp ?? "");
  if (!Number.isFinite(at)) return undefined;
  const started = at - (positiveInt(rows[i].compactMetadata?.durationMs) ?? 0);
  for (let j = i - 1; j >= 0; j--) {
    if (rows[j].type !== "user" && rows[j].type !== "assistant") continue;
    const last = Date.parse(rows[j].timestamp ?? "");
    return Number.isFinite(last) ? started - last : undefined;
  }
  return undefined;
}

/** A compaction in the transcript: Claude Code's boundary row, Codex's `compacted` row. */
const isCompaction = (row) => (row.type === "system" && row.subtype === "compact_boundary") || row.type === "compacted";

/**
 * The newest compaction among the bytes written since `from`, with its time and quiet time; undefined
 * when there is none. A stretch before `from` is read along, for the quiet time.
 */
function compactionSince(transcript, from) {
  const fd = fs.openSync(transcript, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const { rows } = tailRows(fd, size, Math.min(size - Math.min(from, size) + BOUNDARY_START_BYTES, BOUNDARY_MAX_BYTES));
    for (let i = rows.length - 1; i >= 0; i--) {
      if (isCompaction(rows[i])) {
        const meta = rows[i].type === "compacted" ? codexCompactMetadata(rows, i) : rows[i].compactMetadata ?? {};
        return { at: Date.parse(rows[i].timestamp ?? ""), meta, quietMs: quietBefore(rows, i) };
      }
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Records this measurement and the transcript the hook named. */
function recordSeen({ home, sid, transcript, tokens, model, codex, threshold, now, prev }) {
  writeJson(seenPath(home, sid), { threshold, tokens, model: model ?? prev?.model ?? null, at: now, transcript, scanned: fs.statSync(transcript).size, codex });
}

/** A learned value belongs to its environment and model: accounts can have different windows. */
const observedKey = (transcript, model) => `${hostPaths.configDirOf(transcript) ?? hostPaths.codexHomeOf(transcript) ?? ""}|${model}`;

/**
 * Learns from a compaction that ran since the last measurement. One under OBSERVED_FRACTION of the
 * computed threshold ran at a lower limit, and one far over a guessed threshold (source "default") shows
 * the guess was too low: either sets the observed threshold, the lowest one seen. Any other removes it.
 * Manual and idle compactions say nothing about the limit.
 */
function learnFromCompaction({ home, sid, transcript, model, computed, compaction, now }) {
  if (compaction.meta.trigger !== "auto" || !positiveInt(compaction.meta.preTokens) || !model) return;
  if (compaction.quietMs >= IDLE_QUIET_MS) return;
  const { preTokens } = compaction.meta;
  const key = observedKey(transcript, model);
  const observed = readJson(observedPath(home)) ?? {};
  const isFromGuess = computed.source === "default";
  const prior = observed[key];
  if (isFromGuess && prior && !prior.isFromGuess) return;
  if (preTokens < OBSERVED_FRACTION * computed.threshold || isFromGuess) {
    const lowest = prior && !!prior.isFromGuess === isFromGuess ? Math.min(preTokens, prior.preTokens) : preTokens;
    observed[key] = { preTokens: lowest, at: now, sessionId: sid, isFromGuess };
  } else delete observed[key];
  writeJson(observedPath(home), observed);
}

/** The engine's own figure when the module wrote one; with a percent override the lower of the two. */
function withEngine(computed, home, sid, env) {
  const threshold = positiveInt(readJson(enginePath(home, sid))?.threshold);
  if (!threshold || (parseFloat(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) > 0 && computed.threshold < threshold)) return computed;
  return { ...computed, threshold, source: "engine" };
}

/**
 * The computed threshold, or the observed one when that is lower or the computed one is only a guess. A
 * conversation already past a guessed threshold shows a larger window: then that of a 1M model stands.
 */
function withObserved(computed, home, transcript, model, tokens) {
  const entry = model ? readJson(observedPath(home))?.[observedKey(transcript, model)] : undefined;
  const isGuess = computed.source === "default";
  const seen = positiveInt(entry?.preTokens);
  // What was learned against a guess may stem from a smaller window: it replaces only another guess.
  if (seen && (isGuess || (!entry.isFromGuess && seen < computed.threshold))) return { ...computed, threshold: seen, source: "observed" };
  if (!isGuess || tokens <= computed.threshold) return computed;
  return { ...computed, threshold: ONE_M_WINDOW - MAX_OUTPUT_CAP - AUTOCOMPACT_BUFFER, window: ONE_M_WINDOW, source: "default" };
}

const autoCompactOff = (env, home, cwd) =>
  !!(env.DISABLE_AUTO_COMPACT || env.DISABLE_COMPACT) ||
  readJson(hostPaths.claudeStateFile(env, home))?.autoCompactEnabled === false ||
  loadSettings(env, home, cwd).autoCompactEnabled === false;

// ───────────────────────────── arming ─────────────────────────────

/** The context size at which the preparation starts; never reached while the threshold is unknown. */
function armPoint(threshold) {
  if (!positiveInt(threshold)) return Infinity;
  return Math.max(ARM_FLOOR_FRACTION * threshold, threshold - Math.max(ARM_LEAD_FRACTION * threshold, ARM_LEAD_MIN_TOKENS));
}

/** Creates the marker only if absent; true when this process won. */
function createMarker(file, body) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body, null, 2), { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

const failureOf = (m) => ({ reason: m.reason ?? (isDead(m) ? "its process was gone" : "ran too long"), armedAt: m.armedAt, durationMs: m.durationMs });

/** Claims a failed or stale marker for a retry; the atomic rename lets one contender through. */
function claimRetry(file) {
  const claimed = `${file}.claim-${process.pid}-${Date.now()}`;
  try { fs.renameSync(file, claimed); } catch { return undefined; }
  const previous = readJson(claimed);
  fs.rmSync(claimed, { force: true });
  return previous;
}

/** True while the process exists; EPERM means it exists under another user. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** A preparation that says "running" but whose process is gone will never finish. */
const isDead = (m) => m.status === "running" && Number.isInteger(m.pid) && !alive(m.pid);

const isUnfinished = (m, now) =>
  (m.status === "failed" || isDead(m) || (m.status === "running" && now - (m.armedAt ?? 0) > RUNNING_STALE_MS)) &&
  m.retry !== false && (m.attempts ?? 1) < MAX_ATTEMPTS;

/**
 * Whether a preparation may take the place of `m`. A marker of another version always gives way, up to
 * MAX_ATTEMPTS times before one compaction: two versions working on the same session at once would
 * otherwise replace each other's marker, a fork of the whole context each, at every tool call.
 */
const isRetryable = (m, now) => !!m && (isOwn(m) ? isUnfinished(m, now) : (m.remade ?? 0) < MAX_ATTEMPTS);

/** The counts of the preparation that takes the place of `m`: a further attempt, or the first one of this version. */
const countsAfter = (m) =>
  isOwn(m)
    ? { attempts: (m.attempts ?? 1) + 1, failures: [...(m.failures ?? []), failureOf(m)], remade: m.remade }
    : { attempts: 1, failures: [], remade: (m.remade ?? 0) + 1 };

/** Claude Code: tokenCountWithEstimation against the engine threshold, capped by the observed one. */
function measureClaude({ input, transcript, env, home, sid, now, compaction }) {
  const measured = measureTranscript(transcript);
  const tokens = measured.tokens + pendingToolTokens(input, measured.rows);
  const computed = withEngine(autoCompactThreshold({ env, settings: loadSettings(env, home, input.cwd), model: measured.model }), home, sid, env);
  if (compaction) learnFromCompaction({ home, sid, transcript, model: measured.model, computed, compaction, now });
  return { tokens, model: measured.model, ...withObserved(computed, home, transcript, measured.model, tokens) };
}

/**
 * The launch of the session's Codex, looked up once per turn. `start` is what was noted when the session started under
 * this very Codex. It is never made up for here: a config read now may not be the one the session was started with.
 */
function launchOf({ input, sid, home, kept, readLaunch }) {
  const isSameTurn = typeof kept?.launch?.isRead === "boolean" && input.turn_id && kept.turn === input.turn_id;
  const launch = isSameTurn ? kept.launch : readLaunch();
  const start = readJson(startPath(home, sid));
  return { ...launch, start: start && start.pid === launch.pid ? start : undefined };
}

/**
 * Codex: the size its rollout reports against its own limit (lib/codex-limit.js), capped by the observed one.
 * `codex` is what is kept for the next call: what Codex was started with, and the size of the first request of
 * the span.
 */
function measureCodex({ input, transcript, env, home, sid, now, compaction, prev, readLaunch }) {
  const measured = measureTranscript(transcript, codexContextTokens);
  const model = input.model ?? measured.model ?? prev?.model ?? undefined;
  const tokens = measured.tokens + Math.min(CODEX_RESULT_TOKENS, pendingToolTokens(input, measured.rows));
  const kept = prev?.codex;
  const launch = launchOf({ input, sid, home, kept, readLaunch });
  let prefix = compaction ? undefined : kept?.prefix;
  const point = (prefixOf) => codexPoint({ env, home, cwd: input.cwd, transcript, model, window: measured.window, launch, prefix: prefixOf });
  const computed = point(() => (prefix ??= codexPrefixes(transcript).current));
  // The compaction ran at the point of its own span, whose first request can have been of another size.
  if (compaction && computed.threshold) learnFromCompaction({ home, sid, transcript, model, computed: point(() => codexPrefixes(transcript).ended), compaction, now });
  return { tokens, model, codex: { turn: input.turn_id, launch, prefix }, ...withObserved(computed, home, transcript, model, tokens) };
}

/**
 * The decision for one hook call. Returns what happened: "below", "rearmed", "armed", "retried",
 * "held" (a marker already covers this compaction) or a skip reason.
 */
function decide({ input, env, home, now, launch, readLaunch = runningLaunch }) {
  if (env.SUPER_COMPACT_FORK) return "skip:fork";
  if (input.agent_id) return "skip:subagent";
  const sid = input.session_id;
  const transcript = input.transcript_path;
  if (!sid || !transcript || !fs.existsSync(transcript)) return "skip:no-transcript";
  const host = isCodexRollout(transcript) ? "codex" : "claude";
  if (host === "claude" && autoCompactOff(env, home, input.cwd)) return "skip:auto-compact-off";

  const prev = readJson(seenPath(home, sid));
  const newest = compactionSince(transcript, prev?.transcript === transcript ? prev.scanned ?? Infinity : Infinity);
  const compaction = newest && prev && newest.at > prev.at ? newest : undefined;
  const { tokens, model, codex, threshold, source } = host === "codex"
    ? measureCodex({ input, transcript, env, home, sid, now, compaction, prev, readLaunch })
    : measureClaude({ input, transcript, env, home, sid, now, compaction });
  recordSeen({ home, sid, transcript, tokens, model, codex, threshold, now, prev });

  const file = markerPath(home, sid);
  const isCleared = clearUsed({ file, transcript, newest, threshold, tokens });
  if (tokens < armPoint(threshold)) return isCleared ? "rearmed" : "below";

  // `failures` keeps why each earlier attempt failed: the marker is rewritten, and a reason written only
  // there was gone when somebody asked why a summary came late. `launch` tells the preparation whether the
  // session may be sent (lib/codex-fork.js).
  const launched = codex && { launch: codex.launch };
  const body = (counts) => ({ version, status: "running", ...counts, armedAt: now, transcript, tokens, threshold, thresholdSource: source, event: input.hook_event_name, ...launched });
  if (createMarker(file, body({ attempts: 1, failures: [] }))) {
    launch({ sid, transcript, cwd: input.cwd, marker: file, host });
    return "armed";
  }
  const current = readJson(file);
  if (!isRetryable(current, now)) return "held";
  const previous = claimRetry(file);
  if (!isRetryable(previous, now) || !createMarker(file, body(countsAfter(previous)))) return "held";
  launch({ sid, transcript, cwd: input.cwd, marker: file, host });
  return isOwn(previous) ? "retried" : "armed";
}

/**
 * Removes a marker that no longer stands for the next compaction: a used one, one older than the newest
 * compaction, one made from another transcript (the session was resumed in another environment, and its
 * coveredLine counts the lines of a file this session does not write), and one made for another
 * threshold while the start point of the present one is not reached: its summary would miss all that comes until then.
 * A preparation still running is left to end first, so that no two run at once. True when one was removed.
 */
function clearUsed({ file, transcript, newest, threshold, tokens }) {
  const m = readJson(file);
  if (!m) return false;
  const isOld = newest !== undefined && newest.at >= (m.armedAt ?? 0);
  const isEarly = m.status !== "running" && positiveInt(m.threshold) !== undefined && m.threshold !== threshold && tokens < armPoint(threshold);
  if (m.status !== "consumed" && !isOld && !isEarly && (m.transcript ?? transcript) === transcript) return false;
  fs.rmSync(file, { force: true });
  return true;
}

/** Starts the preparation detached; SUPER_COMPACT_FORK keeps the fork's own hooks from arming again. */
function launchPreparer({ sid, transcript, cwd, marker, host }) {
  const script = process.env.SUPER_COMPACT_PREPARER || path.join(__dirname, "precompact-prepare.js");
  const child = spawn(process.execPath, [script, sid, transcript, cwd || process.cwd(), marker, host], {
    detached: true,
    stdio: "ignore",
    cwd: cwd || process.cwd(),
    env: { ...process.env, SUPER_COMPACT_FORK: "1" },
  });
  child.unref();
}

function main() {
  let raw = "";
  try { raw = fs.readFileSync(0, "utf8"); } catch { return; }
  let input;
  try { input = JSON.parse(raw); } catch { return; }
  try {
    const result = decide({ input, env: process.env, home: hostPaths.homeDir(), now: Date.now(), launch: launchPreparer });
    if (process.env.SUPER_COMPACT_WATCH_DEBUG) process.stderr.write(`${result}\n`);
  } catch {
    /* never fail the tool call */
  }
}

if (require.main === module) main();

/** Use the last measured point even when no preparation was ready. */
function lastThreshold(home, sid, transcript) {
  const seen = readJson(seenPath(home, sid));
  return seen?.transcript === transcript ? seen.threshold : undefined;
}

module.exports = { lastThreshold, contextTokens, codexContextTokens, isCodexRollout, measureTranscript, pendingToolTokens, autoCompactThreshold, decide, isDead, isRetryable, markerPath, seenPath, startPath, enginePath, observedPath, armPoint, writeJson, MAX_ATTEMPTS };
