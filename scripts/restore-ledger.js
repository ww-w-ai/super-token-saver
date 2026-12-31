#!/usr/bin/env node
/**
 * restore-ledger.js — what the after-compact hook puts back, and the ledger it keeps.
 *
 * PATH ① (Claude Code, mod on): the mod rebuilt the conversation. The hook points to the original
 * and starts a detached ledger update without opening the transcript, ledger or restore.
 * PATH ② (Codex): the hook injects the same three parts the mod builds, by the same rules
 * (lib/codex-conversation.js on lib/compact-rules.js), whole: Codex sets no limit on it.
 * PATH ③ (Claude Code without the mod): the engine did its own compaction and this reads the dropped
 * turns back from the transcript, verbatim; the ready summary of `--prepared-json <file>` leads them.
 * In every path the ledger goes on, and restore.md beside it holds the full restore for lookups.
 *
 * The user-invoked path (/s-continue) renders compact.txt through restore.js. This file is the OTHER
 * path: unattended, after auto-compact, during an autonomous run. Both keep what the person saw whole
 * (lib/visible-text.js); this one also keeps what the agents reported, or the run loses its thread.
 *
 * Keep teammate reports and completion notices so an autonomous task can resume. Drop tool traffic.
 *
 * Why no compaction boundary is required: the boundary record is written by Claude Code AFTER the
 * SessionStart(compact) hook runs. Reading the latest boundary would pick the previous segment.
 * The window therefore starts at the cursor, the line this ledger last
 * appended up to. On the first compaction that is the top of the transcript. The boundary, when
 * present, is only rendered as a visible marker.
 *
 * Per session, under the session's cache dir:
 *   restore-ledger.md   every segment ever appended, verbatim, in order
 *   restore-cursor      the transcript line number the ledger covers up to
 *
 * Runs can outlive a session. The restore is therefore assembled from up to four sections until a
 * token budget is spent: this session's newest segment (verbatim), the project's handoff.md if
 * /s-compact wrote one, this session's older segments (folded), and the ledgers of
 * earlier sessions of the same project THAT THIS SESSION NAMES (full id, or the `Session:` + 8-char
 * prefix of a ledger header). An unnamed earlier session is never included: picking them by "same
 * project, ended before, newest five" once filled a restore's first 48K characters with sessions
 * unrelated to the run. A folded segment keeps human turns and assistant replies whole, newest first,
 * then the start of older ones while there is room, and the start of teammate messages and notices;
 * every entry keeps its L{n} marker into the transcript it came from.
 *
 * The hook cannot inject that restore. Claude Code caps a hook's additionalContext at 10,000
 * characters (measured: inline max 9,993, persisted min 10.0 KB) and shows the model a 2 KB
 * preview past that, so a 150 KB restore never reached the model. The full restore goes to
 * restore.md beside the ledger instead, and the hook output (`--hook`) stays under
 * HOOK_CHAR_CAP: an instruction to Read that file first, its section index with line numbers, and
 * as many of the newest turns as fit. Codex has no such cap for this hook: its entry in
 * hooks-codex.json sets additionalContextLimit to 0.
 *
 * Usage:
 *   node restore-ledger.js <transcript.jsonl> [--append] [--hook [--handled]] [--budget TOKENS] [--out <file>]
 *
 *   --append   extend this session's ledger from its cursor to the end of the transcript first,
 *              and write restore.md. The hook passes it; a dry render for inspection leaves it off.
 *   --hook     print the short hook context instead of the full restore (writes restore.md).
 *   --handled  with --hook: the super-compact module already rebuilt the conversation, so print
 *              only a pointer to the original transcript, no turns.
 */

const fs = require("fs");
const path = require("path");
const { deriveCachePath } = require("./preprocess.js");
const { CACHE_BASE } = require("./lib/cache-paths.js");
const codex = require("./lib/codex-transcript.js");
const { projectFiles } = require("./lib/transcript-roots");
const { claimPrepared, retire, readMarker } = require("./precompact-wait.js");
const { previousSummary, saveSummary, recordTiming } = require("./lib/compact-state.js");
const { readRollout, readFastRollout, restoreText } = require("./lib/codex-conversation.js");
const { staleCoverage, originalGuide, gapNote } = require("./lib/compact-rules.js");
const { isBoundary, AGENT_MESSAGE, TASK_NOTICE, copyFilter, fitNewestFirst, queuedText, startOf, textBlocks } = require("./lib/visible-text.js");

/**
 * Estimated tokens of restore text the hook will hand back at most. Tokens, not characters: a
 * Korean or Japanese session runs about one token per 1.5 characters against four for English,
 * so a character budget that is safe for one language is three times over for the other. The
 * default is sized so the restore cannot by itself push a 200K-token window back over the
 * auto-compact threshold; that would compact again at once and drop what was just put back.
 */
const DEFAULT_BUDGET = 60_000;

/** Rough token estimate: ASCII at ~4 chars per token, everything else (CJK, accents, emoji) at ~1.5. */
function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4 + other / 1.5);
}
/** Of the tokens a segment may take when it does not fit verbatim: the share for whole messages; the rest is for starts. */
const WHOLE_SHARE = 0.8;
/** What an entry's header line costs, and a segment's header with its note of what is left out. */
const ENTRY_TOKENS = 25;
const SEGMENT_TOKENS = 120;
/** Earlier sessions this session names, at most. */
const MAX_EARLIER_SESSIONS = 5;
/** Characters of hook output, at most. Claude Code's additionalContext cap is 10,000. */
const HOOK_CHAR_CAP = 9_000;

const LEDGER_NAME = "restore-ledger.md";
const CURSOR_NAME = "restore-cursor";
const HANDOFF_NAME = "handoff.md";
const RESTORE_NAME = "restore.md";

/**
 * Bumped whenever `classify()` learns to keep a row type it used to skip. A
 * ledger written by an older version already advanced its cursor past those
 * rows, so they are gone from the ledger forever unless the transcript is
 * re-read from the top — this is the version that forces that rebuild.
 * v2: `codex_agent_comm` rows (Codex outgoing dispatch + inbound envelopes).
 */
const LEDGER_FORMAT_VERSION = 2;
const FORMAT_LINE = /^# format: (\d+)\s*$/m;

// ───────────────────────────── transcript reading ─────────────────────────────

function hasBlock(content, type) {
  return Array.isArray(content) && content.some((b) => b && b.type === type);
}

/**
 * A record Claude Code or Codex wrote itself. Any other tag that opens a message is the person's: a paste,
 * their answer to a question of Codex, a prompt they built from tags.
 */
const HOST_NOTE = /^<(?:command-|system-reminder>|bash-std(?:out|err)>|turn_aborted>|codex_internal_context\b)/;

/**
 * Classify one transcript record into what the ledger keeps, or null to skip it.
 *
 * Kept: human turns, those sent while the assistant worked included, the model's own text replies, teammate messages and subagent completion
 * notices (both arrive as user records), and the body of every SendMessage the model sent —
 * the instruction side of a teammate exchange lives only in that tool_use input.
 * Skipped: tool_use/tool_result traffic, local command echoes, meta records, and the compact
 * summary the harness injects (it is a paraphrase, and the ledger holds the original).
 */
function classify(obj) {
  const type = obj.type;
  const msg = obj.message || {};
  const content = msg.content !== undefined ? msg.content : obj.content;

  const queued = queuedText(obj);
  if (queued) return { role: "User", text: `(sent while the assistant worked) ${queued}` };
  if (type === "system" && obj.subtype === "compact_boundary") {
    const trigger = obj.compactMetadata && obj.compactMetadata.trigger;
    return { role: "System", text: trigger === "auto" ? "[auto-compact boundary]" : "[manual compact boundary]" };
  }
  if (type === "user") {
    // The injected compact summary carries its flag on the record, not inside message.
    if (obj.isMeta || obj.isCompactSummary || msg.isCompactSummary) return null;
    if (hasBlock(content, "tool_result")) return null;
    const text = textBlocks(content).trim();
    if (!text) return null;
    if (/^<local-command|^<command-name>/.test(text)) return null;
    if (/^\[Request interrupted by user/.test(text)) return null;
    if (AGENT_MESSAGE.test(text)) return { role: "Teammate", text };
    if (TASK_NOTICE.test(text)) return { role: "Agent", text };
    if (HOST_NOTE.test(text)) return { role: "Machine", text };
    return { role: "User", text };
  }
  if (type === "assistant") {
    if (obj.error === "rate_limit") return null;
    const parts = [];
    const text = textBlocks(content).trim();
    if (text) parts.push(text);
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b && b.type === "tool_use" && b.name === "SendMessage" && b.input) {
          const to = b.input.to || b.input.recipient || "?";
          const body = b.input.message || b.input.content || "";
          if (body) parts.push(`[SendMessage → ${to}] ${body}`);
        }
      }
    }
    if (parts.length === 0) return null;
    return { role: "Assistant", text: parts.join("\n") };
  }
  // Codex agent communication, normalized by codex-transcript.js into its own
  // row type so it can never be mistaken for a `user`/`assistant` transcript
  // record: an outgoing spawn_agent/send_message/followup_task call the model
  // itself issued, or an inbound anchored MESSAGE/FINAL_ANSWER/NEW_TASK
  // envelope from another agent.
  if (type === "codex_agent_comm") {
    if (obj.direction === "outgoing") {
      const text = String(obj.text || "").trim();
      if (!text) return null;
      const to = obj.to ? ` → ${obj.to}` : "";
      return { role: "Assistant", text: `[${obj.tool}${to}] ${text}` };
    }
    const text = String(obj.text || "").trim();
    if (!text) return null;
    return { role: obj.messageType === "MESSAGE" ? "Teammate" : "Agent", text };
  }
  return null;
}

/**
 * Records after `fromLine` (1-based, exclusive) as ledger entries, plus the last line read. The copies
 * a compaction wrote behind its boundary are left out; to know them, the file is read from its first
 * line, one line at a time, since a long session outgrows the longest string Node can hold.
 */
function readSegment(transcriptPath, fromLine, { feed, offset = 0, boundary = 0, partial = false } = {}) {
  const entries = [];
  let last = fromLine;
  let boundaryLine = boundary;
  let previousBoundary;
  let firstLine;
  const isCopy = copyFilter({ isMidFile: partial });
  let lineNum = offset;
  const read = (line) => {
    lineNum++;
    if (lineNum === 1) firstLine = line;
    if (!line.trim()) return;
    if (lineNum > fromLine) last = lineNum;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (isBoundary(obj)) {
      previousBoundary = boundaryLine;
      boundaryLine = lineNum;
    }
    if (obj.isSidechain || isCopy(obj) || lineNum <= fromLine) return;
    const c = classify(isCopy.record);
    if (!c) return;
    const ts = obj.timestamp || (obj.message && obj.message.timestamp) || "";
    entries.push({ lineNum, ts, role: c.role, text: c.text });
  };
  if (feed) feed(read);
  else codex.forEachLine(transcriptPath, read);
  return { entries, last, boundaryLine, previousBoundary, firstLine, lineCount: lineNum };
}

// ───────────────────────────── ledger files ─────────────────────────────

/**
 * The file to parse, and the file its L{n} markers address. A Codex rollout is normalized to a
 * CC-shaped copy first, one line per original line, so the line numbers stay the original's.
 * `readSessionMeta` returning null is the test for "not a Codex rollout": it parses the first line
 * and looks for a session_meta row, so it cannot mistake a Claude Code transcript for one.
 */
function resolveSource(transcriptPath) {
  const source = codex.resolveCodexSource(transcriptPath);
  if (!source) return { parsePath: transcriptPath, original: transcriptPath, isCodex: false, cwd: null };
  const { meta } = source;
  return {
    parsePath: codex.normalizeCodexTranscript(source.path, meta),
    original: source.path,
    isCodex: true,
    cwd: meta.cwd || null,
  };
}

function ledgerPaths(transcriptPath, claude = false) {
  const abs = path.resolve(transcriptPath);
  return pathsFor(claude
    ? { parsePath: abs, original: abs, isCodex: false, cwd: null }
    : resolveSource(abs));
}

function pathsFor({ parsePath, original, isCodex, cwd }) {
  const { cacheDir, sessionId, projectHash } = deriveCachePath(parsePath);
  return {
    cacheDir,
    sessionId,
    projectHash,
    parsePath,
    original,
    isCodex,
    cwd,
    transcriptDir: path.dirname(parsePath),
    projectDir: path.dirname(cacheDir),
    // The shared cross-host root, never the host-specific tree: /s-compact
    // always writes handoff.md under the Claude Code tree
    // (~/.claude/super-token-saver-data/{projectHash}/handoff.md), even for a
    // Codex session, whose own cache lives under .../codex/{projectHash}/. A
    // Codex restore that looked in its own tree would never find it.
    handoffDir: path.join(CACHE_BASE, projectHash),
    ledger: path.join(cacheDir, LEDGER_NAME),
    cursor: path.join(cacheDir, CURSOR_NAME),
    restore: path.join(cacheDir, RESTORE_NAME),
  };
}

function readCursor(p) {
  try {
    const n = parseInt(fs.readFileSync(p, "utf8").trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function shortSid(sessionId) {
  return String(sessionId).slice(0, 8);
}

function renderEntry(e, sid) {
  const head = `[Session:${sid} ${e.ts} L${e.lineNum}] ${e.role}:`;
  return `${head}\n${e.text.trim()}\n`;
}

function ledgerFormatVersion(text) {
  const m = FORMAT_LINE.exec(text);
  return m ? parseInt(m[1], 10) : 1; // unstamped ledgers predate this field
}

/**
 * A ledger built by an older format version has a cursor already past rows
 * `classify()` now knows how to keep — for Codex that means agent
 * communication a run genuinely sent or received, silently unrecoverable
 * unless the transcript is re-read from line 0. Never done for a rebuild that
 * would come back empty, and the pre-migration ledger+cursor are always kept
 * as a backup rather than overwritten, so a rebuild is never a data-loss risk.
 */
function migrateLedgerIfStale(p) {
  if (!p.isCodex || !fs.existsSync(p.ledger)) return;
  const text = fs.readFileSync(p.ledger, "utf8");
  const version = ledgerFormatVersion(text);
  if (version >= LEDGER_FORMAT_VERSION) return;
  const { entries, last } = readSegment(p.parsePath, 0);
  // A truncated/missing source is not evidence that the old history should disappear.
  if (!entries.length || last < readCursor(p.cursor)) return;

  const ledgerBak = `${p.ledger}.v${version}.bak`;
  const cursorBak = `${p.cursor}.v${version}.bak`;
  if (!fs.existsSync(ledgerBak)) fs.copyFileSync(p.ledger, ledgerBak);
  if (fs.existsSync(p.cursor) && !fs.existsSync(cursorBak)) fs.copyFileSync(p.cursor, cursorBak);

  const sid = shortSid(p.sessionId);
  const header =
    `# restore-ledger — session ${p.sessionId}\n` +
    `# transcript: ${p.original}\n` +
    `# format: ${LEDGER_FORMAT_VERSION}\n` +
    `# migrated from v${version}: full-history rebuild recovers rows the old normalizer skipped; ` +
    `prior ledger kept at ${path.basename(ledgerBak)}\n\n`;
  const segHeader = `### ▶ segment 1 — L${entries[0].lineNum}..L${entries[entries.length - 1].lineNum} — ${entries[0].ts} → ${entries[entries.length - 1].ts}\n\n`;
  const body = entries.map((e) => renderEntry(e, sid)).join("\n");
  fs.writeFileSync(p.ledger, header + segHeader + body + "\n");
  fs.writeFileSync(p.cursor, String(last));
}

/**
 * Append the transcript's unread tail to this session's ledger as one segment.
 * Returns the segment text (empty when nothing new), and moves the cursor.
 */
function appendSegment(transcriptPath) {
  const p = ledgerPaths(transcriptPath);
  migrateLedgerIfStale(p);
  const from = readCursor(p.cursor);
  return appendRead(p, readSegment(p.parsePath, from));
}

function appendRead(p, { entries, last, boundaryLine, lineCount }) {
  const from = readCursor(p.cursor);
  if (entries.length === 0) {
    if (last > from) {
      fs.mkdirSync(p.cacheDir, { recursive: true });
      fs.writeFileSync(p.cursor, String(last));
    }
    return { paths: p, segment: "", boundaryLine, lineCount };
  }
  const sid = shortSid(p.sessionId);
  const first = entries[0].ts;
  const final = entries[entries.length - 1].ts;
  const n = fs.existsSync(p.ledger) ? countSegments(fs.readFileSync(p.ledger, "utf8")) + 1 : 1;
  const header = `### ▶ segment ${n} — L${entries[0].lineNum}..L${entries[entries.length - 1].lineNum} — ${first} → ${final}\n\n`;
  const body = entries.map((e) => renderEntry(e, sid)).join("\n");
  const segment = header + body;
  fs.mkdirSync(p.cacheDir, { recursive: true });
  if (!fs.existsSync(p.ledger)) {
    fs.writeFileSync(p.ledger, `# restore-ledger — session ${p.sessionId}\n# transcript: ${p.original}\n${p.isCodex ? `# format: ${LEDGER_FORMAT_VERSION}\n` : ""}\n`);
  }
  fs.appendFileSync(p.ledger, segment + "\n");
  fs.writeFileSync(p.cursor, String(last));
  return { paths: p, segment, boundaryLine, lineCount };
}

const SEGMENT_HEAD = /^### ▶ segment (\d+) — /m;

function countSegments(text) {
  return (text.match(/^### ▶ segment \d+ — /gm) || []).length;
}

/** The ledger split into its segments, oldest first. */
function splitSegments(text) {
  const parts = text.split(/^(?=### ▶ segment \d+ — )/m).filter((s) => SEGMENT_HEAD.test(s));
  return parts;
}

// ───────────────────────────── folding ─────────────────────────────

const ENTRY_HEAD = /^\[Session:[^\]]+\] (User|Assistant|Teammate|Agent|Machine|System):$/;

/**
 * A segment within `room` tokens: what the person saw whole, newest first, then the start of older
 * messages, then a count of what is left out. Teammate, subagent and machine messages keep their start.
 * The entry headers and their L{n} are untouched, so anything shortened can be read back.
 */
function foldSegment(segment, room) {
  const lines = segment.split("\n");
  const entries = [];
  for (const line of lines.slice(1)) {
    const m = line.match(ENTRY_HEAD);
    if (m) entries.push({ head: line, role: m[1], line: Number(line.match(/ L(\d+)\]/)[1]), body: [] });
    else if (entries.length) entries[entries.length - 1].body.push(line);
  }
  const items = entries.map((e) => {
    const text = e.body.join("\n").trim();
    return { line: e.line, text: /^(User|Assistant|System)$/.test(e.role) ? text : startOf(text, e.line) };
  });
  const free = Math.max(0, room - SEGMENT_TOKENS);
  const { texts, leftOut } = fitNewestFirst(items, { whole: free * WHOLE_SHARE, starts: free * (1 - WHOLE_SHARE) }, (t) => estimateTokens(t) + ENTRY_TOKENS);
  if (leftOut === items.length) return { text: "", leftOut };
  const note = leftOut ? `(${leftOut} earlier entries in this segment left on disk; the ledger has them)\n\n` : "";
  return { text: `${lines[0]}\n\n${note}${entries.flatMap((e, i) => (texts[i] === null ? [] : [`${e.head}\n${texts[i]}\n`])).join("\n")}`, leftOut };
}

// ───────────────────────────── assembly ─────────────────────────────

function fileMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** Ledgers of other sessions in this project, newest first, that predate this session's ledger. */
const SESSION_JSONL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

/** Timestamp of the first record in a transcript, in ms since the epoch, or null. */
function startedAt(transcriptPath) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(1 << 16);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      const ts = Date.parse(obj.timestamp || (obj.message && obj.message.timestamp) || "");
      return Number.isFinite(ts) ? ts : null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

/**
 * Earlier sessions of the same project whose turns this restore may carry on, newest first.
 *
 * An earlier session is one whose transcript stopped changing before this session's first record:
 * it ended before we started. A transcript still being written after that is a parallel session,
 * not an ancestor, and is left out. Their ledgers are brought up to date HERE, from the transcript
 * on disk, because the hook only ever appends at compaction — a session that ended without
 * compacting would otherwise have no ledger and nothing to hand on. A ledger whose transcript is
 * gone is still consulted.
 *
 * Only sessions this session names are candidates (`sessionsNamedIn`). The names are searched in
 * this session's own ledger, not its raw transcript: the raw transcript also holds earlier hook
 * output, which listed unrelated sessions and would otherwise keep re-selecting them.
 */
function earlierSessions(p) {
  const own = fs.existsSync(p.ledger) ? fs.readFileSync(p.ledger, "utf8") : "";
  const named = sessionsNamedIn(own);
  return p.isCodex ? earlierSessionsCodex(p, named) : earlierSessionsCC(p, named);
}

/**
 * A test for whether `text` names a session: by its full id, or by a ledger header's `Session:` + 8-char
 * prefix. The names are collected once: a project has hundreds of sessions, a long ledger many megabytes.
 */
function sessionsNamedIn(text) {
  const ids = new Set(text.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi));
  const prefixes = new Set(Array.from(text.matchAll(/Session:([0-9a-f]{8})/gi), (m) => m[1]));
  return (sessionId) => ids.has(sessionId) || prefixes.has(shortSid(sessionId));
}

/**
 * Codex predecessors of the same project. Codex keeps one global session
 * tree (no per-project directory to list), so `listCodexSessions` — already
 * scoped to this exact cwd and already excluding subagent rollouts — is the
 * only way to find them, not a directory scan of the (per-session) normalized
 * tree. Ordering and the "already ended" cutoff both use each session's own
 * `session_meta` timestamp, never a normalized file's mtime: the normalizer
 * only exists once a session is first read, so its mtime reflects when THAT
 * happened, not when the session itself ran.
 */
function earlierSessionsCodex(p, named) {
  if (!p.cwd) return [];
  const ownMeta = codex.readSessionMeta(p.original);
  const ownStart = ownMeta && ownMeta.started ? Date.parse(ownMeta.started) : NaN;
  if (!Number.isFinite(ownStart)) return []; // no safe reference point to compare against

  let sessions = [];
  try { sessions = codex.listCodexSessions(p.cwd, { includeSubagents: false }); } catch { sessions = []; }

  const candidates = [];
  for (const s of sessions) {
    if (s.sessionId === p.sessionId || !named(s.sessionId)) continue;
    const start = s.started ? Date.parse(s.started) : NaN;
    if (!Number.isFinite(start)) continue; // missing timestamp: excluded, never Date.now()
    const ended = Number(s.mtimeMs);
    if (start >= ownStart || !Number.isFinite(ended) || ended > ownStart) continue;
    candidates.push({ sessionId: s.sessionId, path: s.path, ended });
  }
  candidates.sort((a, b) => b.ended - a.ended || a.sessionId.localeCompare(b.sessionId));

  const found = [];
  for (const c of candidates.slice(0, MAX_EARLIER_SESSIONS)) {
    let ledger;
    try { ledger = appendSegment(c.path).paths.ledger; } catch { continue; }
    if (fs.existsSync(ledger)) found.push({ sessionId: c.sessionId, path: ledger, original: c.path, mtime: c.ended });
  }
  return found;
}

function earlierSessionsCC(p, named) {
  const ownStart = startedAt(p.parsePath) || Date.now();
  const candidates = new Map(); // sessionId -> { sessionId, transcript?, mtime }

  for (const [f, full] of projectFiles(p.projectHash, p.transcriptDir)) {
    if (!SESSION_JSONL.test(f)) continue;
    const sid = f.slice(0, -".jsonl".length);
    if (sid === p.sessionId || !named(sid)) continue;
    const mt = fileMtime(full);
    if (!mt || mt > ownStart) continue;
    candidates.set(sid, { sessionId: sid, transcript: full, mtime: mt });
  }

  let cached = [];
  try {
    cached = fs.readdirSync(p.projectDir);
  } catch {}
  for (const d of cached) {
    if (d === p.sessionId || candidates.has(d) || !named(d)) continue;
    const lp = path.join(p.projectDir, d, LEDGER_NAME);
    const mt = fileMtime(lp);
    if (mt) candidates.set(d, { sessionId: d, transcript: null, mtime: mt });
  }

  const found = [];
  const ordered = [...candidates.values()].sort((a, b) => b.mtime - a.mtime).slice(0, MAX_EARLIER_SESSIONS);
  for (const c of ordered) {
    let ledger = path.join(p.projectDir, c.sessionId, LEDGER_NAME);
    if (c.transcript) {
      try {
        ledger = appendSegment(c.transcript).paths.ledger;
      } catch {
        continue;
      }
    }
    if (fs.existsSync(ledger)) found.push({ sessionId: c.sessionId, path: ledger, mtime: c.mtime });
  }
  return found;
}

/** The restore's sections, in priority order; the file lists them in this order. */
const SECTION_TITLES = {
  newest: "## 1. This session: newest segment",
  older: "## 2. This session: earlier segments (folded)",
  handoff: "## 3. Handoff written by /s-compact",
  earlier: "## 4. Earlier sessions this session names (folded)",
};

/** Token accounting for the restore: one budget across every block and heading taken. */
function budgeter(budget) {
  let spent = 0;
  const cost = (parts) => parts.reduce((s, t) => s + estimateTokens(t) + 1, 0);
  return {
    left: (...parts) => budget - spent - cost(parts),
    fits: (...parts) => spent + cost(parts) <= budget,
    take(...parts) {
      if (!this.fits(...parts)) return false;
      spent += cost(parts);
      return true;
    },
  };
}

/**
 * The newest segment of this session, never dropped for size: verbatim if it fits, else folded to the
 * budget.
 */
function takeNewest(own, b) {
  if (!own.length) return [];
  const newest = own[own.length - 1];
  const head = SECTION_TITLES.newest;
  const chosen = b.fits(head, newest) ? newest : foldSegment(newest, b.left(head)).text;
  return chosen && b.take(head, chosen) ? [chosen] : [];
}

/**
 * Segments folded into what is left of the budget, newest first until one is not there in full.
 * Returned oldest first. `headings` gives what must be paid in front of the first one taken.
 */
function takeFolded(segments, b, headings) {
  const out = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const heads = out.length ? [] : headings;
    const { text, leftOut } = foldSegment(segments[i], b.left(...heads));
    if (!text || !b.take(...heads, text)) break;
    out.unshift(text);
    if (leftOut) break;
  }
  return out;
}

function takeHandoff(p, b) {
  const file = path.join(p.handoffDir, HANDOFF_NAME);
  if (p.deferHandoff || !fs.existsSync(file)) return [];
  const text = require("./lib/handoff").readHandoff(file, p.sessionId);
  if (!text) return [];
  return b.take(SECTION_TITLES.handoff, text) ? [text] : [];
}

/**
 * Earlier sessions this session names, newest session first while the budget lasts; each one's
 * segments newest first until one does not fit. Returned oldest session first, each session's
 * segments oldest first, so its label always opens its own group.
 */
function takeEarlier(p, b) {
  const groups = [];
  let opened = false;
  for (const e of earlierSessions(p)) {
    const label = `### earlier session ${e.sessionId}${e.original ? `\n# transcript: ${e.original}\n# ledger: ${e.path}` : ""}`;
    const segs = splitSegments(fs.readFileSync(e.path, "utf8"));
    const segments = takeFolded(segs, b, [...(opened ? [] : [SECTION_TITLES.earlier]), label]);
    if (!segments.length) break;
    opened = true;
    groups.unshift({ label, segments });
  }
  return groups;
}

/**
 * The restore, as sections in priority order: this session's newest segment, its older segments,
 * handoff.md, earlier sessions this session names. Chronological inside each section. Blocks are
 * chosen newest first under one token budget, so what is left out is always the oldest. The handoff takes
 * its room before the older segments, which can fill any budget.
 */
function collectSections(p, budget, includeEarlier = true) {
  const b = budgeter(budget);
  const own = fs.existsSync(p.ledger) ? splitSegments(fs.readFileSync(p.ledger, "utf8")) : [];
  const newest = takeNewest(own, b);
  const handoff = takeHandoff(p, b);
  const older = takeFolded(own.slice(0, -1), b, [SECTION_TITLES.older]);
  const earlier = includeEarlier ? takeEarlier(p, b) : [];
  return [
    { title: SECTION_TITLES.newest, blocks: newest },
    { title: SECTION_TITLES.older, blocks: older },
    { title: SECTION_TITLES.handoff, blocks: handoff },
    { title: SECTION_TITLES.earlier, blocks: earlier.flatMap((g) => [g.label, ...g.segments]) },
  ].filter((s) => s.blocks.length);
}

/** Sections rendered as one text, with each section's first and last line (1-based). */
function renderSections(sections) {
  const lines = [];
  const index = [];
  for (const s of sections) {
    const start = lines.length + 1;
    lines.push(s.title, "");
    for (const block of s.blocks) {
      for (const line of block.trim().split("\n")) lines.push(line);
      lines.push("");
    }
    index.push({ title: s.title.replace(/^## /, ""), start, end: lines.length - 1 }); // last line is the blank separator
  }
  return { text: lines.join("\n"), index };
}

/** The full restore text (what restore.md holds and a non-hook run prints). */
function assemble(p, budget) {
  return renderSections(collectSections(p, budget)).text;
}

// ───────────────────────────── hook output ─────────────────────────────

const HOOK_HEAD = `# Restored: the turns this session lost to compaction

Compaction dropped earlier turns from context. super-token-saver read them back from this
session's own transcript: the real conversation, not a summary and **not a new request**.`;

function handledPointer(file) {
  return `# Compaction handled by super-compact\nOriginal transcript: ${file || "see the location in the compacted message."}`;
}

const HOOK_RULES = `User entries are past messages. A queued message with no reply is not answered yet.
Resume unfinished work without repeating completed requests.
Prefer it over the compact summary wherever the two disagree, and do NOT re-derive findings
that already appear in it. If you were mid-run on an autonomous task (cowork-sprint, pdca-wf, a
Workflow), resume from it rather than re-planning. Standing orders stated there still govern the
work. A shortened entry says \`..[+N chars, read L{n}]\` or \`..[N chars omitted, read L{n}]..\`: read that
line of the transcript when one matters.`;

function fileIndex(restorePath, text, index) {
  const bytes = Buffer.byteLength(text, "utf8");
  const rows = index.map((s) => `- lines ${s.start}-${s.end}: ${s.title}`).join("\n");
  return `\`${restorePath}\` (${bytes} bytes, ${text.split("\n").length} lines). Sections, newest first:\n${rows}`;
}

/** Whole entries of `segment`, newest last, that fit in `room` characters; or the last entry cut. */
function newestEntriesWithin(segment, room) {
  const lines = segment.trimEnd().split("\n");
  let from = -1;
  let newest = -1;
  let size = -1; // characters of the lines from `i` on, joined
  for (let i = lines.length - 1; i >= 0; i--) {
    size += lines[i].length + 1;
    if (newest >= 0 && size > room) break;
    if (!ENTRY_HEAD.test(lines[i])) continue;
    if (newest < 0) newest = i;
    if (size <= room) from = i;
  }
  if (from >= 0) return lines.slice(from).join("\n");
  if (newest < 0) return "";
  const last = lines.slice(newest).join("\n");
  const marker = "\n…[cut here; the rest of this entry is in the file above]";
  const keep = room - marker.length;
  return keep > 200 ? last.slice(0, keep) + marker : "";
}

/**
 * What the after-compact hook injects, always under HOOK_CHAR_CAP characters: an instruction to
 * Read restore.md first with its section index, then as many of the newest turns as fit.
 * With `handled`, only the pointer: the super-compact module already put the dialogue back.
 */
function hookContext(p, rendered, { handled = false, guide = "" } = {}) {
  if (handled) return handledPointer(p.original);
  const pointer = fileIndex(p.restore, rendered.text, rendered.index);
  const head =
    `${HOOK_HEAD}\n\n${guide}\n\n**Before your first substantive action, Read this file in full:** ${pointer}\n\n${HOOK_RULES}\n\n` +
    "## Newest turns, verbatim (everything older is only in the file)\n\n";
  const own = fs.existsSync(p.ledger) ? splitSegments(fs.readFileSync(p.ledger, "utf8")) : [];
  const turns = own.length ? newestEntriesWithin(own[own.length - 1], HOOK_CHAR_CAP - 1 - head.length) : "";
  return (head + turns + "\n").slice(0, HOOK_CHAR_CAP - 1);
}

/**
 * Codex: what the hook injects, the three parts of compact-rules.js. The prepared summary is kept beside
 * the ledger as the module keeps it on Claude Code, for the next session's /s-continue.
 */
function codexContext(p, rendered, prepared, snapshot, sid = p.sessionId) {
  const guide = rendered ? `Full restore for lookups:\n${fileIndex(p.restore, rendered.text, rendered.index)}` : "";
  const threshold = require("./precompact-watch.js").lastThreshold(require("os").homedir(), sid, p.original);
  const { text, number } = restoreText({ rollout: p.original, prepared, guide, snapshot, threshold, sid });
  if (text && prepared && p.cacheDir) {
    const dir = path.join(p.cacheDir, "super-compact");
    fs.mkdirSync(dir, { recursive: true });
    const lookup = originalGuide({ path: p.original, lineCount: snapshot.lineCount, host: "codex", sid });
    fs.writeFileSync(path.join(dir, `${number}.md`), prepared.summary + "\n\n" + lookup + "\n", { mode: 0o600 });
  }
  return text;
}

// ───────────────────────────── CLI ─────────────────────────────

const VALUED = new Set(["--budget", "--out", "--prepared-json", "--session-id", "--ledger-update", "--summary-input"]);

/** Title of the section that leads restore.md when a summary was ready: the summary the preparation fork wrote before compaction. */
const PREPARED_SECTION_TITLE = "## Prepared summary (written shortly before this compaction)";

/** Validate the claimed summary before it can reach restore.md, the archive or the hook. */
function validPrepared(m, segment, snapshot) {
  if (m?.status !== "ready" || typeof m.summary !== "string" || !m.summary.trim() || !Number.isSafeInteger(m.coveredLine)) return null;
  const p = segment.paths;
  if (p.isCodex && (m.host !== "codex" || m.transcript !== p.original)) return null;
  const bounds = snapshot ?? (segment.lineCount === undefined ? readSegment(p.parsePath, 0) : segment);
  return staleCoverage(bounds, m.coveredLine) ? null : { ...m, summary: m.summary.trim() };
}

function parseArgs(argv) {
  const opts = { transcript: null, append: false, hook: false, handled: false, budget: DEFAULT_BUDGET, out: null, preparedJson: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUED.has(a)) {
      const v = argv[++i];
      if (a === "--budget") {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) opts.budget = n;
      } else if (a === "--prepared-json") opts.preparedJson = v;
      else if (a === "--session-id") opts.sid = v;
      else if (a === "--ledger-update") opts.update = v;
      else if (a === "--summary-input") opts.input = v;
      else opts.out = v;
    } else if (a === "--codex") opts.codex = true;
    else if (a === "--append") opts.append = true;
    else if (a === "--hook") opts.hook = true;
    else if (a === "--handled") opts.handled = true;
    else if (!a.startsWith("--") && opts.transcript === null) opts.transcript = a;
  }
  return opts;
}

// Only the hook knows the host before reading a transcript. Never probe a Claude transcript
// for Codex metadata on the foreground path. The previous ledger may still be on disk.
const INLINE_BYTES = 1 << 20;

function readRecent(p, sid) {
  const { readSnapshot, readWindow, MAX_WINDOW } = require("./lib/transcript-snapshot.js");
  const saved = readSnapshot(p.original, sid);
  const size = fs.statSync(p.original).size;
  const known = saved && size - saved.offset <= MAX_WINDOW;
  const tail = !known && size > INLINE_BYTES;
  const lines = [];
  const options = known ? { offset: saved.offset, source: saved.source } : { tail, limit: INLINE_BYTES };
  const window = readWindow(p.original, options, (line) => lines.push(line));
  const segment = readSegment(p.original, 0, {
    feed: (read) => lines.forEach(read),
    offset: known ? saved.lineCount : 0,
    boundary: known ? saved.boundaryLine : 0,
    partial: known || tail,
  });
  const full = !known && !tail && !window.partial;
  const verified = !tail && !window.partial;
  // Depending on the client, SessionStart can see the new boundary and copied messages
  // already on disk. Only a fresh turn after that boundary belongs to the next segment.
  const switched = segment.previousBoundary !== undefined &&
    !segment.entries.some((e) => e.lineNum > segment.boundaryLine && e.role !== "System" && e.role !== "Machine");
  const boundaryLine = switched ? segment.previousBoundary : segment.boundaryLine;
  const lineCount = switched ? segment.boundaryLine - 1 : segment.lineCount;
  const bounds = verified ? { lineCount, boundaryLine } : {};
  const recent = segment.entries.filter((e) => e.lineNum > boundaryLine && e.lineNum <= lineCount);
  if (known && boundaryLine === saved.boundaryLine) {
    const earlier = new Map();
    for (const { person, answer } of saved.exchanges ?? []) {
      for (const msg of person) earlier.set(msg.line, { ...msg, lineNum: msg.line, ts: msg.timestamp, role: "User" });
      if (answer) earlier.set(answer.line, { ...answer, lineNum: answer.line, ts: answer.timestamp, role: "Assistant" });
    }
    for (const msg of saved.queued ?? []) {
      earlier.set(msg.line, { ...msg, lineNum: msg.line, ts: msg.timestamp ?? "", role: "User",
        text: "(sent while the assistant worked) " + msg.text });
    }
    const messages = [...earlier.values()].sort((a, b) => a.line - b.line);
    recent.unshift(...messages);
  }
  if (tail) for (const entry of recent) entry.lineNum = "?";
  return { segment, full, recent, bounds, source: window.source, bytesRead: window.bytesRead };
}

function bytes(file) {
  try { return fs.statSync(file).size; } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
}

// Full inline restoration also follows named sessions. Check their sizes before opening any.
function smallRestore(p, segment) {
  // Cross-host predecessor discovery belongs in the detached worker.
  let total = bytes(p.ledger);
  if (total > INLINE_BYTES) return false;
  const own = total && fs.existsSync(p.ledger) ? fs.readFileSync(p.ledger, "utf8") : "";
  const named = sessionsNamedIn(own + "\n" + segment.entries.map((e) => e.text).join("\n"));
  for (const [file, full] of projectFiles(p.projectHash, p.transcriptDir)) {
    if (!SESSION_JSONL.test(file)) continue;
    const sid = file.slice(0, -6);
    if (sid !== p.sessionId && named(sid)) total += bytes(full);
    if (total > INLINE_BYTES) return false;
  }
  if (!fs.existsSync(p.projectDir)) return true;
  for (const sid of fs.readdirSync(p.projectDir)) {
    if (sid !== p.sessionId && named(sid)) total += bytes(path.join(p.projectDir, sid, LEDGER_NAME));
    if (total > INLINE_BYTES) return false;
  }
  return true;
}

function writeRestore(p, prepared, budget, includeEarlier = true) {
  const sections = collectSections(p, budget, includeEarlier);
  if (prepared) sections.unshift({ title: PREPARED_SECTION_TITLE, blocks: [prepared.summary] });
  const rendered = renderSections(sections);
  if (!rendered.text.trim()) return null;
  const tmp = p.restore + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, rendered.text, { mode: 0o600 });
  fs.renameSync(tmp, p.restore);
  return rendered;
}

// A foreground reader never queues behind an update. A second background writer leaves a
// request for the holder, which rechecks after unlocking to close the last-read/unlock race.
function withLedger(p, update) {
  fs.mkdirSync(p.cacheDir, { recursive: true, mode: 0o700 });
  const lock = p.ledger + ".lock";
  if (!require("./precompact-wait.js").acquire(lock)) return null;
  try { return update(); } finally { fs.unlinkSync(lock); }
}

// The numeric cursor is meaningful only for the file that produced it. Keep a prior ledger
// intact when Claude replaces or truncates its JSONL. Old ledgers have no identity sidecar.
function appendClaude(p, segment, source) {
  const stamp = p.cursor + ".source";
  const old = fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, "utf8")) : null;
  const first = require("crypto").createHash("sha256").update(segment.firstLine ?? "").digest("hex");
  const changed = old && (old.dev !== source.dev || old.ino !== source.ino ||
    old.birthtimeMs !== source.birthtimeMs || old.size > source.size || (old.first && old.first !== first) ||
    (old.size === source.size && old.mtimeMs !== source.mtimeMs));
  if (changed || segment.lineCount < readCursor(p.cursor)) {
    const backup = ".previous-" + require("crypto").randomUUID();
    for (const name of [p.ledger, p.cursor, stamp]) {
      if (fs.existsSync(name)) fs.renameSync(name, name + backup);
    }
  }
  const cursor = readCursor(p.cursor);
  appendRead(p, { ...segment, entries: segment.entries.filter((e) => e.lineNum > cursor) });
  fs.writeFileSync(stamp, JSON.stringify({ ...source, first }), { mode: 0o600 });
}

function detach(file, marker, prepared, codexSid) {
  const args = [__filename, file, "--ledger-update", marker || "-"];
  if (codexSid) args.push("--codex", "--session-id", codexSid);
  let input;
  const clean = () => { if (input) fs.rmSync(input, { force: true }); };
  try {
    if (prepared) {
      input = path.join(path.dirname(marker), ".ledger-" + require("crypto").randomUUID());
      fs.writeFileSync(input, prepared.summary, { mode: 0o600, flag: "wx" });
      args.push("--summary-input", input);
    }
    const child = require("child_process").spawn(process.execPath, args, { detached: true, stdio: "ignore" });
    child.on("error", clean);
    child.unref();
  } catch { clean(); } // Ledger failure cannot invalidate a foreground restore.
}

function rolloutPaths(file, sid) {
  const meta = codex.readSessionMeta(file);
  if (!meta || meta.sessionId !== sid || meta.isSubagent) return null;
  return pathsFor({ parsePath: codex.normalizedPathFor(meta.cwd, sid), original: file, isCodex: true, cwd: meta.cwd });
}

function appendRollout(p) {
  codex.normalizeCodexTranscript(p.original);
  migrateLedgerIfStale(p);
  const from = readCursor(p.cursor);
  appendRead(p, readSegment(p.parsePath, from));
}

function updateLedger(opts) {
  const p = opts.codex ? rolloutPaths(opts.transcript, opts.sid) : ledgerPaths(opts.transcript, true);
  if (!p) {
    if (opts.input) fs.rmSync(opts.input, { force: true });
    return;
  }
  const marker = opts.update === "-" ? null : opts.update;
  const pending = p.ledger + ".pending";
  fs.mkdirSync(p.cacheDir, { recursive: true, mode: 0o700 });
  if (opts.input) fs.renameSync(opts.input, pending);
  else {
    try { fs.writeFileSync(pending, "", { mode: 0o600, flag: "wx" }); }
    catch (err) { if (err.code !== "EEXIST") throw err; }
  }
  do {
    const finished = withLedger(p, () => {
      const job = pending + "." + process.pid;
      try { fs.renameSync(pending, job); }
      catch (err) { if (err.code === "ENOENT") return true; throw err; }
      let summary;
      try { summary = fs.readFileSync(job, "utf8"); } finally { fs.unlinkSync(job); }
      const start = performance.now();
      let bytesRead;
      if (p.isCodex) {
        bytesRead = bytes(p.original);
        appendRollout(p);
      } else {
        let window;
        const segment = readSegment(p.original, 0, {
          feed: (read) => { window = require("./lib/transcript-snapshot.js").readWindow(p.original, { limit: Infinity }, read); },
        });
        appendClaude(p, segment, window.source);
        bytesRead = window.bytesRead;
      }
      writeRestore(p, summary ? { summary } : null, opts.budget);
      if (marker) recordTiming(marker, {
        ledgerMs: performance.now() - start, bytesRead,
      });
      return true;
    });
    if (!finished) return;
  } while (fs.existsSync(pending));
}

function restoreCodexHook(opts, file, snapshot, prepared, phases) {
  const sid = opts.sid;
  const meta = snapshot.meta;
  if (meta && meta.id !== sid) return "";
  const p = meta ? pathsFor({ parsePath: codex.normalizedPathFor(meta.cwd, sid), original: file,
    isCodex: true, cwd: meta.cwd }) : { original: file };
  let rendered;
  // A snapshot can cover the whole rollout on disk. Only touch a small original inline
  // when the fast reader already read it from byte zero, never behind a saved cut.
  if (meta && !snapshot.partial && snapshot.bytesRead === bytes(file) && snapshot.bytesRead <= INLINE_BYTES &&
      bytes(p.ledger) <= INLINE_BYTES) {
    rendered = withLedger(p, () => {
      appendRollout(p);
      // Discovering named predecessors enumerates every rollout and may normalize other
      // sessions. The worker enriches the file separately, leaving these section indexes intact.
      return writeRestore({ ...p, deferHandoff: true }, prepared, opts.budget, false);
    });
  }
  if (!rendered || fs.existsSync(path.join(p.handoffDir, HANDOFF_NAME)) || fs.existsSync(p.ledger + ".pending") || /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(snapshot.talk.messages.map((m) => m.text).join("\n"))) {
    detach(file, opts.preparedJson, prepared, sid);
  }
  const assembling = performance.now();
  const text = codexContext(p, rendered, prepared, snapshot, sid);
  phases.assembleMs = performance.now() - assembling;
  return text;
}

function sessionStart(opts) {
  const file = opts.transcript && path.resolve(opts.transcript);
  const marker = opts.preparedJson;
  const host = opts.codex ? "codex" : "claude";
  if (opts.handled) {
    if (file) detach(file, marker);
    return handledPointer(file);
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
  const claiming = performance.now();
  const previous = readMarker(marker);
  const claim = claimPrepared(marker, file, opts.sid, host);
  if (claim?.generation && (!opts.codex || previous?.status === "running" || claim.status === "busy")) retire(marker, claim.generation);
  const reading = performance.now();
  const exists = file && fs.existsSync(file);
  const p = exists && !opts.codex ? ledgerPaths(file, true) : null;
  let view;
  try {
    if (exists) view = opts.codex ? readFastRollout(file, opts.sid) : readRecent(p, opts.sid);
  } catch { /* The file changed during the read. */ }
  const start = performance.now();
  const phases = { claimMs: reading - claiming, readMs: start - reading, bytesRead: view?.bytesRead ?? 0 };
  const bounds = opts.codex ? (view && !view.partial && view.meta?.id === opts.sid
    ? view : {}) : view?.bounds ?? {};
  let reason = claim?.status ?? "absent";
  if (previous?.transcript && file && previous.transcript !== file) reason = "other-transcript";
  else if ((claim?.host && claim.host !== host) || (opts.codex && reason === "ready" && claim.host !== host)) reason = "other-host";
  else if (reason === "ready") {
    if (!exists) reason = "missing-transcript";
    else if (opts.codex && claim.transcript !== file) reason = "other-transcript";
    else if (!bounds.lineCount) reason = "unverified-range";
    else if (!Number.isSafeInteger(claim.coveredLine) || typeof claim.summary !== "string" || !claim.summary.trim()) reason = "invalid-summary";
    else reason = staleCoverage(bounds, claim.coveredLine) ?? "ready";
  }
  const prepared = reason === "ready" ? claim : null;
  const last = !prepared && exists ? previousSummary(marker, host, opts.sid, file) : undefined;
  function complete(text) {
    if (prepared && text) {
      try { saveSummary(marker, prepared); } catch { reason = "archive-failed"; }
    }
    try {
      recordTiming(marker, { ...phases, generation: claim?.generation ?? previous?.generation, reason,
        ledgerMs: performance.now() - start - (phases.assembleMs ?? 0) });
    } catch { /* best effort */ }
    return text;
  }
  if (opts.codex && view) {
    view.previous = last;
    const text = restoreCodexHook(opts, file, view, prepared, phases);
    if (text) return complete(text);
  }
  const lookup = originalGuide({ path: exists ? file : undefined, lineCount: bounds.lineCount, host, sid: opts.sid });
  const head = view && !opts.codex ? "# Restored: recent turns from this session\n" + HOOK_RULES : "# The automatic restore did not run";
  const guide = prepared ? lookup : gapNote({ ...bounds, previous: last }, false) + "\n" + lookup;
  let body = (prepared ?? last)?.summary;
  if (body && p && head.length + guide.length + body.length > HOOK_CHAR_CAP - 1500) {
    // Save the full result before returning a pointer. The detached ledger may never run.
    const archive = path.join(p.cacheDir, "summary-" + (prepared?.coveredLine ?? "last") + ".md");
    try {
      fs.mkdirSync(p.cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(archive, body + "\n\n" + lookup + "\n", { mode: 0o600 });
      body = "Full summary (too long to show here): `" + archive + "`. Read it before continuing.";
    } catch {
      reason = "archive-failed";
      body = "Full summary unavailable. Search the original transcript.";
    }
  }
  if (last && body) body = "Last complete summary (earlier work):\n" + body;
  if (view?.full && view.segment.entries.length && smallRestore(p, view.segment)) {
    const result = withLedger(p, () => {
      appendClaude(p, view.segment, view.source);
      return writeRestore({ ...p, deferHandoff: true }, prepared, opts.budget);
    });
    if (result) {
      if (fs.existsSync(p.ledger + ".pending") || fs.existsSync(path.join(p.handoffDir, HANDOFF_NAME))) detach(file, marker, prepared);
      return complete(hookContext(p, result, { guide: [guide, body].filter(Boolean).join("\n\n") }));
    }
  }
  if (p) detach(file, marker, prepared);
  const intro = [head, guide, body].filter(Boolean).join("\n\n");
  const entries = (view?.recent ?? []).map((e) => renderEntry(e, shortSid(opts.sid))).join("\n");
  const room = HOOK_CHAR_CAP - 2 - intro.length;
  const turns = room > 0 ? newestEntriesWithin(entries, room) : "";
  return complete((intro + "\n" + turns).slice(0, HOOK_CHAR_CAP - 1));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.update) return updateLedger(opts);
  if (opts.hook && (opts.sid || opts.handled)) {
    process.stdout.write(sessionStart(opts));
    return;
  }
  const marker = claimPrepared(opts.preparedJson, opts.transcript);
  if (!opts.transcript) {
    process.stderr.write("Usage: node restore-ledger.js <transcript.jsonl> [--append] [--hook [--handled]] [--budget TOKENS] [--out <file>]\n");
    process.exit(1);
  }
  const abs = path.resolve(opts.transcript);
  if (!fs.existsSync(abs)) {
    process.stderr.write(`Error: file not found: ${abs}\n`);
    process.exit(1);
  }
  const segment = opts.append ? appendSegment(abs) : { paths: ledgerPaths(abs) };
  const p = segment.paths;
  let sections = collectSections(p, opts.budget);
  const snapshot = p.isCodex && (marker?.status === "ready" || (opts.hook && !opts.handled)) ? readRollout(p.original) : null;
  const prepared = opts.handled ? null : validPrepared(marker, segment, snapshot);
  if (prepared) sections = [{ title: PREPARED_SECTION_TITLE, blocks: [prepared.summary] }, ...sections];
  const rendered = renderSections(sections);
  if (rendered.text.trim() === "") {
    process.stderr.write("restore-ledger.js: nothing to restore\n");
    process.exit(2);
  }
  if (opts.append || opts.hook) {
    fs.mkdirSync(p.cacheDir, { recursive: true });
    fs.writeFileSync(p.restore, rendered.text);
  }
  const inCodex = opts.hook && p.isCodex && !opts.handled ? codexContext(p, rendered, prepared, snapshot) : "";
  const guide = opts.hook && !p.isCodex ? originalGuide({ path: p.original, lineCount: segment.lineCount,
    host: "claude", sid: p.sessionId }) : "";
  const out = inCodex || (opts.hook ? hookContext(p, rendered, { guide }) : rendered.text);
  if (opts.out) fs.writeFileSync(opts.out, out);
  else process.stdout.write(out);
}

if (require.main === module) main();

module.exports = {
  classify,
  readSegment,
  appendSegment,
  foldSegment,
  assemble,
  collectSections,
  renderSections,
  hookContext,
  ledgerPaths,
  estimateTokens,
  DEFAULT_BUDGET,
  HOOK_CHAR_CAP,
  LEDGER_FORMAT_VERSION,
  ledgerFormatVersion,
};
