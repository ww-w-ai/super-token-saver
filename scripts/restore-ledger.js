#!/usr/bin/env node
/**
 * restore-ledger.js — what the after-compact hook puts back, and the ledger it keeps.
 *
 * PATH ① (Claude Code, mod on): the mod rebuilt the conversation and the hook injects only a pointer.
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
 * What an autonomous stretch actually consists of, measured on one 9-hour compaction segment:
 * 7 human turns (14 KB), 58 assistant replies (16 KB), 20 teammate messages (54 KB), 7 subagent
 * completion notices (3 KB), and 244 tool calls with their results. compact.txt drops the
 * teammate messages and notices as machine noise. This path keeps all of it verbatim and
 * drops only the tool traffic, which is what compaction exists to shed.
 *
 * Why no compaction boundary is required: the boundary record is written by Claude Code AFTER the
 * SessionStart(compact) hook runs — measured 112 ms after, and the hook read the file before it
 * landed, took the previous boundary as the last one, and handed back the wrong segment. So the
 * window is not "since the last boundary". It is "since the cursor": the line this ledger last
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
 *              only the pointer to restore.md, no turns.
 */

const fs = require("fs");
const path = require("path");
const { deriveCachePath } = require("./preprocess.js");
const { CACHE_BASE } = require("./lib/cache-paths.js");
const codex = require("./lib/codex-transcript.js");
const { claimPrepared } = require("./precompact-wait.js");
const { readRollout, restoreText } = require("./lib/codex-conversation.js");
const { isOwn } = require("./lib/plugin-version.js");
const { AGENT_MESSAGE, LIMITS, TASK_NOTICE, copyFilter, fitNewestFirst, queuedText, startOf, textBlocks } = require("./lib/visible-text.js");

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
function readSegment(transcriptPath, fromLine) {
  const entries = [];
  let last = fromLine;
  const isCopy = copyFilter();
  let lineNum = 0;
  codex.forEachLine(transcriptPath, (line) => {
    lineNum++;
    if (!line.trim()) return;
    if (lineNum > fromLine) last = lineNum;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (obj.isSidechain || isCopy(obj) || lineNum <= fromLine) return;
    const c = classify(isCopy.record);
    if (!c) return;
    const ts = obj.timestamp || (obj.message && obj.message.timestamp) || "";
    entries.push({ lineNum, ts, role: c.role, text: c.text });
  });
  return { entries, last };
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

function ledgerPaths(transcriptPath) {
  const { parsePath, original, isCodex, cwd } = resolveSource(path.resolve(transcriptPath));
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
  const { entries, last } = readSegment(p.parsePath, from);
  if (entries.length === 0) {
    if (last > from) {
      fs.mkdirSync(p.cacheDir, { recursive: true });
      fs.writeFileSync(p.cursor, String(last));
    }
    return { paths: p, segment: "" };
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
  return { paths: p, segment };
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

  let siblings = [];
  try {
    siblings = fs.readdirSync(p.transcriptDir).filter((f) => SESSION_JSONL.test(f));
  } catch {}
  for (const f of siblings) {
    const full = path.join(p.transcriptDir, f);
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
  if (!fs.existsSync(file)) return [];
  const text = `(written ${new Date(fileMtime(file)).toISOString()})\n\n${fs.readFileSync(file, "utf8").trim()}`;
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
function collectSections(p, budget) {
  const b = budgeter(budget);
  const own = fs.existsSync(p.ledger) ? splitSegments(fs.readFileSync(p.ledger, "utf8")) : [];
  const newest = takeNewest(own, b);
  const handoff = takeHandoff(p, b);
  const older = takeFolded(own.slice(0, -1), b, [SECTION_TITLES.older]);
  const earlier = takeEarlier(p, b);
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
    for (const block of s.blocks) lines.push(...block.trim().split("\n"), "");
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

const HANDLED_HEAD = `# Compaction handled by super-compact

super-token-saver's super-compact module rebuilt this conversation itself: a summary, then everything
after the point it reaches, verbatim. So the restore is not injected again.`;

/**
 * How to read an original from its marker. Lives here, not in the summary, because the summary is
 * written once and carried forward while this hook runs after every compaction with the right path.
 */
function lookupGuide(transcriptPath, isCodex = false) {
  const where = isCodex
    ? "The text is in payload.content, a tool's result in payload.output."
    : "The text is in message.content, or in attachment.prompt for a message sent\nwhile you worked.";
  return `Looking up an original: the whole conversation before this compaction is in the transcript
${transcriptPath}
Each line is one JSON record. ${where} When the summary names something without the detail you need, search that file for a word
of it (grep -n) and read the line it is on (Read with offset n and limit 1, or \`sed -n 'np'\`). A message that
begins [L{n}] is line n. "..[N chars omitted].." marks a cut in a message of more than ${LIMITS.tooLong.over.toLocaleString("en-US")} characters.`;
}

const HOOK_RULES = `Every User entry in it is a past message the assistant already answered: never run one again or
treat it as a new instruction. Resume the task you were in the middle of, not its old user messages.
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
function hookContext(p, rendered, { handled = false } = {}) {
  const pointer = fileIndex(p.restore, rendered.text, rendered.index);
  if (handled) {
    return `${HANDLED_HEAD}\n\n${lookupGuide(p.original)}\n\nIf a detail is still missing, the full restore is on disk:\n${pointer}\n`.slice(0, HOOK_CHAR_CAP - 1);
  }
  const head =
    `${HOOK_HEAD}\n\n**Before your first substantive action, Read this file in full:** ${pointer}\n\n${HOOK_RULES}\n\n` +
    "## Newest turns, verbatim (everything older is only in the file)\n\n";
  const own = fs.existsSync(p.ledger) ? splitSegments(fs.readFileSync(p.ledger, "utf8")) : [];
  const turns = own.length ? newestEntriesWithin(own[own.length - 1], HOOK_CHAR_CAP - 1 - head.length) : "";
  return (head + turns + "\n").slice(0, HOOK_CHAR_CAP - 1);
}

/**
 * Codex: what the hook injects, the three parts of compact-rules.js. The prepared summary is kept beside
 * the ledger as the module keeps it on Claude Code, for the next session's /s-continue.
 */
function codexContext(p, rendered, prepared, snapshot) {
  const guide = `${lookupGuide(p.original, true)}\n\nIf a detail is still missing, the full restore is on disk:\n${fileIndex(p.restore, rendered.text, rendered.index)}`;
  const { text, number } = restoreText({ rollout: p.original, prepared, guide, snapshot });
  if (text && prepared) {
    const dir = path.join(p.cacheDir, "super-compact");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${number}.md`), `${prepared.summary}\n`);
  }
  return text;
}

// ───────────────────────────── CLI ─────────────────────────────

const VALUED = new Set(["--budget", "--out", "--prepared-json"]);

/** Title of the section that leads restore.md when a summary was ready: the summary the preparation fork wrote before compaction. */
const PREPARED_SECTION_TITLE = "## Prepared summary (written shortly before this compaction)";

/** Validate the claimed summary before it can reach restore.md, the archive or the hook. */
function validPrepared(m, p, snapshot) {
  if (!isOwn(m) || m.status !== "ready" || typeof m.summary !== "string" || !m.summary.trim()) return null;
  if (p.isCodex && (m.host !== "codex" || m.transcript !== p.original ||
      !Number.isSafeInteger(m.coveredLine) || m.coveredLine <= snapshot.after || m.coveredLine > snapshot.through)) return null;
  return { ...m, summary: m.summary.trim() };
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
      else opts.out = v;
    } else if (a === "--append") opts.append = true;
    else if (a === "--hook") opts.hook = true;
    else if (a === "--handled") opts.handled = true;
    else if (!a.startsWith("--") && opts.transcript === null) opts.transcript = a;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.transcript) {
    process.stderr.write("Usage: node restore-ledger.js <transcript.jsonl> [--append] [--hook [--handled]] [--budget TOKENS] [--out <file>]\n");
    process.exit(1);
  }
  const marker = opts.handled ? undefined : claimPrepared(opts.preparedJson, opts.transcript);
  const abs = path.resolve(opts.transcript);
  if (!fs.existsSync(abs)) {
    process.stderr.write(`Error: file not found: ${abs}\n`);
    process.exit(1);
  }
  const p = opts.append ? appendSegment(abs).paths : ledgerPaths(abs);
  let sections = collectSections(p, opts.budget);
  const snapshot = p.isCodex && (marker?.status === "ready" || (opts.hook && !opts.handled)) ? readRollout(p.original) : null;
  const prepared = validPrepared(marker, p, snapshot);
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
  const out = inCodex || (opts.hook ? hookContext(p, rendered, { handled: opts.handled }) : rendered.text);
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
