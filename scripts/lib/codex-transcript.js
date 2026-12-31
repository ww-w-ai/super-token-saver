/**
 * codex-transcript.js — Codex rollout transcripts, normalized into the shape
 * Claude Code writes.
 *
 * Why normalize instead of teaching every parser a second format:
 * `preprocess.js` and `list-sessions.js` already encode years of decisions
 * about markers, context-loss events, meta filtering and truncation. A second
 * parser would fork all of it and drift. Instead this module rewrites one
 * Codex rollout into a CC-shaped JSONL, ONE OUTPUT LINE PER INPUT LINE, so:
 *
 *   - every downstream `L{n}` marker still points at the Codex original's line
 *   - the Claude code path is provably untouched (it never learns Codex exists)
 *
 * Layout:
 *   source ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<sessionId>.jsonl
 *   norm   ~/.claude/super-token-saver-data/codex/.normalized/{projectHash}/{sessionId}.jsonl
 *   cache  ~/.claude/super-token-saver-data/codex/{projectHash}/{sessionId}/compact.txt
 *
 * Everything Codex-related lives under the codex/ sub-tree; see cache-paths.js.
 */

const fs = require("fs");
const path = require("path");
const { codexSessionRoots } = require("./transcript-roots");
const { CODEX_BASE, projectNameFromCwd } = require("./cache-paths");
const { accountHash } = require("./accounts");

// Inside the Codex sub-tree, dot-prefixed so forHost('codex').listProjects() skips it.
const NORMALIZED_ROOT = path.join(CODEX_BASE, ".normalized");
const INDEX_PATH = path.join(NORMALIZED_ROOT, "index.json");
// v3: turn_context (model) and event_msg/token_count (usage + rate_limits)
// rows are now translated into host-neutral `codex_turn_context` /
// `codex_token_count` rows instead of being dropped as codex_skip, so the
// usage-view port can consume them. Bumping this forces every previously
// normalized file to be rewritten — a v2 file has neither row type.
// v4: outgoing agent-dispatch tool calls (spawn_agent / send_message /
// followup_task, bare or collaboration./functions.-namespaced) and anchored
// incoming `Message Type: MESSAGE|FINAL_ANSWER|NEW_TASK` developer envelopes
// are translated into `codex_agent_comm` rows instead of being dropped as
// codex_skip, so the after-compact ledger can restore autonomous-run agent
// communication for Codex the way it already does for Claude Code's
// SendMessage/teammate-message/task-notification records. A v3 file has none
// of these rows, so it must be rewritten too.
// v5 retains boundary summaries and image positions without binary data.
const NORMALIZED_FORMAT_VERSION = 5;
// The session index caches readSessionMeta()'s result, so it versions with that shape,
// not with the normalized files. v5 adds `account`. v6 adds `nonInteractive`.
const INDEX_VERSION = 6;

// Outgoing tool calls that dispatch or message another agent. Matched against
// the tool's base name once a known namespace prefix is stripped — Codex has
// been observed emitting both the bare name and a `collaboration.`/`functions.`
// -prefixed one for the same call, and only these three are a real dispatch:
// any other tool call (file edits, shell, search, ...) stays excluded.
const OUTGOING_COMM_TOOLS = new Set(["spawn_agent", "send_message", "followup_task"]);
const COMM_NAMESPACE_PREFIXES = ["collaboration.", "functions."];

// Inbound agent communication arrives on a `developer` message (Codex's
// injected-context role) with the envelope type as the very first token of the
// text. Anchoring on the start — not searching the whole body — is what keeps
// a message that merely quotes "Message Type: MESSAGE" later in its text from
// being mistaken for an envelope; a generic developer injection never opens
// this way.
const INCOMING_ENVELOPE = /^Message Type: (MESSAGE|FINAL_ANSWER|NEW_TASK)\b/;

function commToolBaseName(name) {
  if (typeof name !== "string") return null;
  for (const prefix of COMM_NAMESPACE_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return name;
}

// A Codex turn opens with injected context the user never typed. Marking these
// `isMeta` is how CC's own reader already signals "not a genuine user turn",
// so list-sessions filters them with its existing rule.
const META_USER_PREFIXES = [
  "# AGENTS.md instructions",
  "<skill>",
  "<user_instructions>",
  "<environment_context>",
  "<INSTRUCTIONS>",
];

// One placeholder per non-message line keeps input and output line numbers equal.
const SKIP_LINE = JSON.stringify({ type: "codex_skip" });

function textFromBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
      if (block.text) parts.push(String(block.text));
    }
  }
  return parts.join("\n");
}

function isMetaUserText(text) {
  const head = text.trimStart();
  return META_USER_PREFIXES.some((p) => head.startsWith(p));
}

// -------------------------------------------------------------------------
// Discovery
// -------------------------------------------------------------------------

function walkJsonl(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(full, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
  }
}

function listCodexFiles() {
  const out = [];
  for (const root of codexSessionRoots()) walkJsonl(root, out);
  return out;
}

/**
 * Read only the session_meta row (Codex writes it first).
 * Returns { sessionId, cwd, started } or null.
 */
function readSessionMeta(filePath) {
  let fd;
  try { fd = fs.openSync(filePath, "r"); } catch { return null; }
  try {
    // session_meta carries the full system prompt, so it can be large.
    const buf = Buffer.alloc(1 << 20);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.toString("utf8", 0, n).split("\n")[0];
    const row = JSON.parse(firstLine);
    if (row.type !== "session_meta") return null;
    const p = row.payload || {};
    // `session_id` is the THREAD id and a spawned subagent inherits its
    // parent's, so three files can carry the same one. `id` is per-file and is
    // the only safe cache key; keying on session_id makes subagent rollouts
    // overwrite the main session's normalized copy.
    const spawn = (p.source && p.source.subagent && p.source.subagent.thread_spawn) || null;
    return {
      sessionId: p.id || p.session_id || path.basename(filePath, ".jsonl"),
      threadId: p.session_id || p.id || null,
      cwd: p.cwd || null,
      started: p.timestamp || row.timestamp || null,
      // Hashed like Claude Code's account; the raw id is never kept. Absent before CLI 0.157.
      account: p.creator_account_id ? accountHash(p.creator_account_id) : null,
      isSubagent: p.thread_source === "subagent" || !!spawn,
      // `codex exec` and SDK-driven runs stamp payload.source === "exec" —
      // Codex's equivalent of Claude Code's `entrypoint: "sdk-cli"`. An
      // interactive terminal/IDE session stamps "cli" or "vscode" instead.
      nonInteractive: p.source === "exec",
      agent: spawn
        ? { nickname: spawn.agent_nickname || null, role: spawn.agent_role || null, path: spawn.agent_path || null }
        : null,
    };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function loadIndex() {
  try {
    const data = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
    if (data.version === INDEX_VERSION && data.entries) return data.entries;
  } catch {}
  return {};
}

function saveIndex(entries) {
  try {
    fs.mkdirSync(NORMALIZED_ROOT, { recursive: true });
    fs.writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION, entries }));
  } catch {}
}

/**
 * Codex keeps every session in one global tree, so finding this project's
 * sessions means reading each file's first row. That is ~4k stat+read calls,
 * so the result is cached by (mtime, size) and only changed files are re-read.
 */
function listCodexSessions(cwd, options = {}) {
  const includeSubagents = options.includeSubagents === true;
  const files = listCodexFiles();
  const cached = loadIndex();
  const next = {};
  const results = [];
  const seen = new Set();
  let dirty = false;

  for (const file of files) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    const prev = cached[file];
    let meta;
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      meta = prev;
    } else {
      const read = readSessionMeta(file);
      if (!read) { dirty = true; continue; }
      meta = { ...read, mtimeMs: stat.mtimeMs, size: stat.size };
      dirty = true;
    }
    next[file] = meta;
    if (cwd && meta.cwd !== cwd) continue;
    // Subagent rollouts are Codex's equivalent of CC's subtask transcripts —
    // the user never typed in them, so they stay out of the session list by
    // the same rule list-sessions already applies to Claude subtasks.
    if (!includeSubagents && meta.isSubagent) continue;
    if (seen.has(meta.sessionId)) continue;
    seen.add(meta.sessionId);
    results.push({ path: file, ...meta, mtime: stat.mtime, size: stat.size });
  }

  if (dirty || Object.keys(cached).length !== Object.keys(next).length) saveIndex(next);
  return results.sort((a, b) => b.mtime - a.mtime);
}

// -------------------------------------------------------------------------
// Normalization
// -------------------------------------------------------------------------

function normalizedPathFor(cwd, sessionId) {
  return path.join(NORMALIZED_ROOT, projectNameFromCwd(cwd || "unknown"), `${sessionId}.jsonl`);
}

/**
 * Translate one Codex row into a CC-shaped row, or null to emit a placeholder.
 * `meta` carries sessionId/cwd so every emitted row looks like CC's own.
 */
function translateRow(row, meta, line) {
  const ts = row.timestamp || null;

  // Context loss. CC's detector reads `system/compact_boundary`, so Codex's
  // own compaction is reported in exactly that vocabulary — which is how a
  // compacted Codex session earns the same "#0, restore the pre-loss part"
  // treatment a compacted Claude session gets.
  if (row.type === "compacted") {
    return { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" }, summary: row.payload?.message, timestamp: ts };
  }
  // The model id never rides on the usage row (see CODEX-PORT-BACKLOG.md) —
  // it is only on `turn_context`. Emitted as its own host-neutral row so the
  // usage-view analyzer can apply it prospectively to the token_count rows
  // that follow, the same way it tracks curModel over a Claude timeline.
  if (row.type === "turn_context") {
    const p = row.payload || {};
    if (!p.model) return null;
    return { type: "codex_turn_context", timestamp: ts, model: p.model };
  }

  if (row.type === "event_msg") {
    const p = row.payload || {};
    if (p.type === "context_compacted") {
      return { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" }, timestamp: ts };
    }
    if (p.type === "thread_rolled_back") {
      return { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual" }, timestamp: ts };
    }
    // `total_token_usage` is a running total per turn and `last_token_usage`
    // is this turn's own delta — both are carried through untouched. Deciding
    // which one the analyzer trusts (and how it clamps/resets) lives in
    // codex-usage.js, not here: this module only normalizes shape.
    if (p.type === "token_count") {
      return {
        type: "codex_token_count",
        timestamp: ts,
        sessionId: meta.sessionId,
        totalTokenUsage: (p.info && p.info.total_token_usage) || null,
        lastTokenUsage: (p.info && p.info.last_token_usage) || null,
        modelContextWindow: (p.info && p.info.model_context_window) || null,
        rateLimits: p.rate_limits || null,
      };
    }
    return null;
  }

  if (row.type !== "response_item") return null;
  const p = row.payload || {};

  // An outgoing dispatch/message/followup call to another agent. Every other
  // function_call (Bash, file edits, search, ...) is generic tool traffic and
  // stays excluded — only these three names, bare or namespaced, are a real
  // agent-to-agent communication the ledger needs to restore.
  if (p.type === "function_call") {
    const base = commToolBaseName(p.name);
    if (!base || !OUTGOING_COMM_TOOLS.has(base)) return null;
    let args = {};
    try { args = JSON.parse(p.arguments || "{}"); } catch { args = {}; }
    if (!args || typeof args !== "object") args = {};
    const text = args.message || args.content || args.prompt || args.task || "";
    if (!text) return null;
    return {
      type: "codex_agent_comm",
      direction: "outgoing",
      tool: base,
      to: args.target || args.id || args.to || args.recipient || args.task_name || args.agent_type || null,
      text: String(text),
      timestamp: ts,
      sessionId: meta.sessionId,
      cwd: meta.cwd,
    };
  }

  if (p.type !== "message") return null;
  const role = p.role;

  // Inbound agent communication rides a `developer` message anchored with its
  // envelope type. It is emitted as its own row type — never as a `user`
  // turn — so the manual restore/usage pipeline (which does not know this
  // type) cannot mistake it for something the human typed.
  if (role === "developer") {
    const devText = textFromBlocks(p.content);
    const m = devText && INCOMING_ENVELOPE.exec(devText.trimStart());
    if (!m) return null; // ordinary injected developer instruction: still excluded
    return {
      type: "codex_agent_comm",
      direction: "incoming",
      messageType: m[1],
      text: devText.trim(),
      timestamp: ts,
      sessionId: meta.sessionId,
      cwd: meta.cwd,
    };
  }

  if (role !== "user" && role !== "assistant") return null; // any other injected role

  const content = Array.isArray(p.content) ? p.content.map(b =>
    ["image", "input_image"].includes(b?.type) ? { type: "text", text: "[image L" + line + "]" } : b) : p.content;
  const text = textFromBlocks(content);
  if (!text) return null;

  const out = {
    type: role,
    message: { role, content: [{ type: "text", text }] },
    timestamp: ts,
    sessionId: meta.sessionId,
    cwd: meta.cwd,
  };
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (role === "user" && (Array.isArray(kinds) ? !kinds.some(k => String(k).startsWith("user.")) : isMetaUserText(text))) out.isMeta = true;
  return out;
}

/**
 * Rewrite a Codex rollout as a CC-shaped JSONL, one output line per input line.
 * Returns the normalized path. Reuses an existing file when it is newer than
 * the source.
 */
function normalizedMetaPathFor(dest) {
  return dest + ".meta.json";
}

/** Resolve a normalized cache through verified source metadata, not its creation time. */
function resolveCodexSource(file) {
  const abs = path.resolve(file);
  const meta = readSessionMeta(abs);
  if (meta) return { path: abs, meta };
  if (!abs.startsWith(NORMALIZED_ROOT + path.sep)) return null;
  const matches = (source, data) => data && normalizedPathFor(data.cwd, data.sessionId) === abs
    ? { path: source, meta: data } : null;
  try {
    const stamp = JSON.parse(fs.readFileSync(normalizedMetaPathFor(abs), "utf8"));
    if (typeof stamp.source === "string") {
      const found = matches(stamp.source, readSessionMeta(stamp.source));
      if (found) return found;
    }
  } catch {}
  // Older sidecars have only a format version. Reuse indexed discovery to upgrade them.
  for (const session of listCodexSessions(null, { includeSubagents: true })) {
    const found = matches(session.path, session);
    if (found) return found;
  }
  throw new Error(`Original Codex rollout unavailable for ${abs}`);
}

/**
 * Call fn(line) for every line of a file, without holding the whole file in memory.
 * A rollout can exceed V8's maximum string length (~512 MB), so it is read in chunks
 * and split on the newline byte, which never occurs inside a UTF-8 multibyte character.
 * Lines match String#split("\n") minus the empty element after a trailing newline.
 */
function forEachLine(filePath, fn, chunkBytes = 8 << 20) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(chunkBytes);
  let pending = [];
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let start = 0;
      for (let nl = buf.indexOf(10, 0); nl !== -1 && nl < n; nl = buf.indexOf(10, start)) {
        pending.push(buf.subarray(start, nl));
        fn(Buffer.concat(pending).toString("utf8"));
        pending = [];
        start = nl + 1;
      }
      if (start < n) pending.push(Buffer.from(buf.subarray(start, n)));
    }
    if (pending.length) fn(Buffer.concat(pending).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeLine(line, meta, number) {
  if (!line.trim()) return SKIP_LINE;
  let row;
  try { row = JSON.parse(line); } catch { return SKIP_LINE; }
  const translated = translateRow(row, meta, number);
  return translated ? JSON.stringify(translated) : SKIP_LINE;
}

function normalizeCodexTranscript(srcPath, meta) {
  const resolved = meta || readSessionMeta(srcPath);
  if (!resolved) throw new Error(`Not a Codex transcript: ${srcPath}`);
  const dest = normalizedPathFor(resolved.cwd, resolved.sessionId);
  const metaPath = normalizedMetaPathFor(dest);
  const srcStat = fs.statSync(srcPath);

  try {
    const destStat = fs.statSync(dest);
    // The per-session file carries its own format-version stamp (a sidecar,
    // not a header line — a header would shift every line number by one and
    // break the L{n}-points-at-the-original invariant). Without this check a
    // stale v2 file (no codex_turn_context/codex_token_count rows) would be
    // reused forever just because its mtime is newer than the source.
    const stamp = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (stamp.version === NORMALIZED_FORMAT_VERSION && stamp.source === path.resolve(srcPath)
        && stamp.sourceSize === srcStat.size && stamp.sourceMtimeMs === srcStat.mtimeMs
        && destStat.mtimeMs >= srcStat.mtimeMs) return dest;
  } catch {}

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  const outFd = fs.openSync(tmp, "w");
  try {
    let written = 0;
    forEachLine(srcPath, (line) => {
      fs.writeSync(outFd, normalizeLine(line, resolved, written + 1) + "\n");
      written++;
    });
    if (written === 0) fs.writeSync(outFd, "\n");
  } finally {
    fs.closeSync(outFd);
  }
  fs.renameSync(tmp, dest);
  fs.writeFileSync(metaPath, JSON.stringify({ version: NORMALIZED_FORMAT_VERSION,
    source: path.resolve(srcPath), sourceSize: srcStat.size, sourceMtimeMs: srcStat.mtimeMs }));
  return dest;
}

module.exports = {
  INCOMING_ENVELOPE,
  isMetaUserText,
  textFromBlocks,
  get CODEX_ROOTS() { return codexSessionRoots(); },
  NORMALIZED_ROOT,
  listCodexSessions,
  readSessionMeta,
  normalizeCodexTranscript,
  resolveCodexSource,
  normalizedPathFor,
  forEachLine,
};
