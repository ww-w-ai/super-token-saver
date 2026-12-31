#!/usr/bin/env node
/**
 * transcript-lines.js — live line pointers and original exchanges for the history in one
 * Claude Code session transcript, so the super-compact module can point each message at its original
 * (`[L{n}]`, the same pointer /s-continue uses).
 *
 * Usage: node transcript-lines.js <sessionId> <cwd> [coveredLine] [--fast] (0 when the cut is not known yet)
 * --fast uses a prepared position and reports bytesRead and lastActivityAt. A partial result has
 * recent messages but no trusted line numbers.
 *
 * The transcript is the one precompact-watch.js was handed by its hook (<sid>.seen.json). Before the
 * first hook call it is looked up in every projects/ root (lib/transcript-roots.js: ~/.claude,
 * $CLAUDE_CONFIG_DIR and the launchers' account dirs): <cwd with every non-alphanumeric char replaced
 * by '-'>/<sessionId>.jsonl, else <any>/<sessionId>.jsonl (a long cwd Claude Code shortened, or a
 * session started elsewhere). With ~/.claude alone, a session under another config dir had no
 * pointers, so every compaction threw its prepared summary away and wrote a second one.
 *
 * Prints one JSON object:
 *   { path, boundaryLine, lineCount, rows, queued, exchanges }
 *   lineCount  actual end of the transcript
 *   liveLine  where a preserved original also appears in the current span
 *   boundaryLine  latest main-session compaction, or 0
 *   line  1-based line of the row in the JSONL
 *   role  "user" | "assistant"
 *   head  first 120 characters of the row's text blocks, whitespace collapsed
 *   tool  on a row without text: the id of its first tool_use or tool_result
 *   typed  true on a message the person typed (visible-text.js, typedText)
 *   queued  the messages the person sent while the assistant worked, whole. Claude Code keeps them as
 *         queued_command attachments, which the messages a compaction hook receives do not hold
 *   exchanges  the current span plus earlier exchanges within the history budget, oldest first, with local times: what the person typed
 *         in a row before an answer came, and the answer, which is the first text after it whose response
 *         called no tool. Without `answer` it is not answered yet
 * Claude Code writes one assistant row per content block, so one message may own several rows.
 *
 * `rows` and `queued` hold only what stands after the last compaction boundary: a compaction writes the whole conversation it leaves
 * again behind its boundary, so every live message has a row there. Returning every span can exceed
 * the hook's 4 MiB process output limit and lose the pointers needed for prepared summaries.
 *
 * Exit 1 with a message on stderr when the transcript cannot be found or read.
 */

const fs = require("fs");
const path = require("path");
const { forEachLine } = require("./lib/codex-transcript.js");
const { homeDir } = require("./lib/host-paths.js");
const { claudeProjectRoots } = require("./lib/transcript-roots.js");
const { previousSummary } = require("./lib/compact-state.js");
const { copyFilter, isBoundary, queuedText, textBlocks, typedText, SUMMARY_HEAD } = require("./lib/visible-text.js");
const { markerPath, seenPath } = require("./precompact-watch.js");
const { TranscriptChanged, sameSource, MAX_WINDOW, readSnapshot, writeSnapshot, readWindow } = require("./lib/transcript-snapshot.js");

const HEAD_CHARS = 120;
/** Every row isBoundary() accepts carries this text. */
const BOUNDARY_MARK = "compact_boundary";
/** A long autonomous run can span many compactions. */
const { manual: { turns } } = require("./lib/visible-limits.js");
const { recentHistory } = require("./lib/compact-rules.js");
/** The spans between compactions that are searched for them before the whole file is. */
const RECENT_SPANS = 4;

/** A question a compaction put back after its reply had come (legacy rebuild). */
const REPLIED_MARK = /^(?:\[L\d+\] )?\(already handled\) /;

const collapse = (text) => text.replace(/\s+/g, " ").trim();

const onlyToolResults = (content) =>
  Array.isArray(content) && content.length > 0 && content.every((b) => b && b.type === "tool_result");

/** The id of the first tool call or result among the blocks. */
function toolId(content) {
  if (!Array.isArray(content)) return undefined;
  const block = content.find((b) => b && (b.type === "tool_use" || b.type === "tool_result"));
  return block && (block.type === "tool_use" ? block.id : block.tool_use_id);
}

/** The row this JSONL record contributes, or null when it carries neither text nor a tool call. */
function rowOf(obj, line) {
  if (!obj || (obj.type !== "user" && obj.type !== "assistant")) return null;
  const content = obj.message ? obj.message.content : undefined;
  const head = obj.type === "user" && onlyToolResults(content) ? "" : collapse(textBlocks(content)).slice(0, HEAD_CHARS);
  if (head) return { line, role: obj.type, head, ...(typedText(obj) ? { typed: true } : {}) };
  const tool = toolId(content);
  return tool ? { line, role: obj.type, head, tool } : null;
}

/** The transcript path Claude Code gave this session's hooks, when one ran and the file is there. */
function recordedPath(sessionId) {
  try {
    const { transcript } = JSON.parse(fs.readFileSync(seenPath(homeDir(), sessionId), "utf8"));
    return typeof transcript === "string" && fs.existsSync(transcript) ? transcript : null;
  } catch {
    return null;
  }
}

function transcriptPath(sessionId, cwd) {
  const recorded = recordedPath(sessionId);
  if (recorded) return recorded;
  const roots = claudeProjectRoots();
  const file = `${sessionId}.jsonl`;
  const direct = roots.map((root) => path.join(root, cwd.replace(/[^A-Za-z0-9]/g, "-"), file));
  const anywhere = () => roots.flatMap((root) => fs.readdirSync(root).map((d) => path.join(root, d, file)));
  return direct.find((f) => fs.existsSync(f)) ?? anywhere().find((f) => fs.existsSync(f)) ?? null;
}

/** The row a JSONL line holds; undefined for a line that is not JSON or belongs to a subagent. */
function parseRow(json) {
  try {
    const obj = JSON.parse(json);
    return obj && !obj.isSidechain ? obj : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a JSONL line can hold a text of the conversation or the call of a tool; a tool's result has neither. */
const isTalkLine = (json) =>
  (json.includes('"type":"assistant"') || json.includes('"type":"user"') || json.includes('"queued_command"')) &&
  !(json.includes('"type":"tool_result"') && json.lastIndexOf('{"type":"text"') < json.lastIndexOf('"type":"tool_result"'));

/**
 * The last exchanges in the lines `feed` hands over one by one; `isMidFile` when they start at a boundary
 * inside the file.
 */
function exchangesIn(feed, isMidFile, boundaryLine, state = {}) {
  const isCopy = copyFilter({ isMidFile });
  const exchanges = state.exchanges ?? [];
  const aliases = new Map();
  /** The response whose text answered last: a tool call that follows in it takes the answer back. */
  let answeredBy = state.answeredBy ?? null;
  /** Whether the last message of the person is a built one that carries REPLIED_MARK. */
  let isReplied = state.isReplied ?? false;
  // Prime the shared copy filter with the saved originals, including a boundary still receiving copies.
  if (state.exchanges) {
    for (const { person, answer } of exchanges) {
      for (const said of person) isCopy({ type: "user", message: { content: said.text } }, said.line);
      if (answer) isCopy({ type: "assistant", message: { content: answer.text } }, answer.line);
    }
    if (state.boundary) isCopy(state.boundary, state.boundaryLine);
  }
  feed((json, line, parsed) => {
    if (!parsed && !json.includes(BOUNDARY_MARK) && !isTalkLine(json)) return;
    const obj = parsed ?? parseRow(json);
    if (!obj) return;
    if (state.exchanges && isBoundary(obj)) {
      boundaryLine = line;
      aliases.clear();
    }
    if (isCopy(obj, line)) {
      if (line > boundaryLine && isCopy.originalLine) aliases.set(isCopy.originalLine, line);
      return;
    }
    const record = isCopy.record;
    // A cut within a rebuild must resume its copy filter. A cut after the first new message
    // starts in ordinary conversation, even when later records have older timestamps.
    if (state.boundary && record === obj && !obj.isMeta && !isCopy.isPlainReply &&
        !(obj.timestamp && state.boundary.timestamp && obj.timestamp < state.boundary.timestamp)) {
      const body = queuedText(obj, line) || textBlocks(obj.message?.content).trim();
      if (body && !body.startsWith(SUMMARY_HEAD)) delete state.boundary;
    }
    const last = exchanges[exchanges.length - 1];
    const typed = typedText(record, line);
    if (typed) {
      isReplied = record !== obj && REPLIED_MARK.test(textBlocks(obj.message.content).trim());
      const said = { line, text: typed, timestamp: record.timestamp };
      if (last && !last.answer) last.person.push(said);
      else exchanges.push({ person: [said] });
      return;
    }
    if (record.type !== "assistant" || !record.message || !last) return;
    const { id, content, model } = record.message;
    if (toolId(content)) {
      if (id && id === answeredBy) delete last.answer;
      return;
    }
    const text = textBlocks(content).trim();
    // The host writes its own lines (an API error) as <synthetic>; a rebuilt answer is one too. Freed of its marks
    // it is another record. One built without marks counts only below a question marked as replied to.
    if (!text || (model === "<synthetic>" && record === obj && !(isCopy.isPlainReply && isReplied))) return;
    if (!last.answer) {
      last.answer = { line, text, timestamp: record.timestamp };
      answeredBy = id;
    } else if (id && id === answeredBy) {
      // Keep the combined response for native /compact, and its row boundaries
      // for the dialogue filter, including when preparation ends mid-response.
      (last.answer.sections ??= []).push({ line, timestamp: record.timestamp, offset: last.answer.text.length + 1 });
      last.answer.text += "\n" + text;
    }
  });
  state.answeredBy = answeredBy;
  state.isReplied = isReplied;
  for (const { person, answer } of exchanges) {
    for (const said of [...person, answer]) {
      if (said?.liveLine && said.liveLine <= boundaryLine) delete said.liveLine;
      if (said && aliases.has(said.line)) said.liveLine = aliases.get(said.line);
    }
  }
  return exchanges;
}

/** Stream a prefix in the writer or only its suffix in the hook. Keep the open exchange across the cut. */
function collect(file, options, state, partial) {
  let window;
  exchangesIn((read) => {
    window = readWindow(file, options, (json) => {
      const line = ++state.lineCount;
      const obj = parseRow(json);
      if (!obj) return;
      if (isBoundary(obj)) {
        state.boundaryLine = line;
        (state.boundaries ??= []).push(line);
        state.boundaryAt = Date.parse(obj.timestamp) || undefined;
        state.boundary = { type: obj.type, subtype: obj.subtype, timestamp: obj.timestamp };
        state.rows = [];
        state.queued = [];
      }
      if (obj.type === "user" || obj.type === "assistant") {
        if (obj.sessionId && !obj.isSidechain) state.sessionId = obj.sessionId;
        const time = Date.parse(obj.timestamp);
        state.lastActivityAt = Number.isFinite(time) ? time : null;
      }
      // Approximate the host instructions and tools absent from the message list.
      const usage = obj.type === "assistant" && obj.message?.usage;
      if (usage && !state.prefixTokens) {
        const input = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
        if (Number.isSafeInteger(input) && input > 0) state.prefixTokens = input;
      }
      if (!state.dialogueOnly) {
        const row = rowOf(obj, line);
        if (row) state.rows.push(row);
      }
      const text = queuedText(obj, line);
      if (text) state.queued.push({ line, text, timestamp: obj.timestamp });
      read(json, line, obj);
    });
  }, partial, state.boundaryLine, state);
  return window;
}

const emptyState = () => ({ lineCount: 0, boundaryLine: 0, lastActivityAt: null, rows: [], queued: [], exchanges: [] });

/** Called by the background writer before the fork. Only complete lines count toward its coverage. */
function prepareSnapshot(file, sid, io = fs) {
  const state = emptyState();
  const window = collect(file, { limit: Infinity, io }, state, false);
  if (state.sessionId && state.sessionId !== sid) throw Error("other-session");
  state.exchanges = recentHistory(state.exchanges, state.boundaryLine);
  writeSnapshot(file, sid, window, state, io);
  return { lineCount: state.lineCount, boundaryLine: state.boundaryLine, source: window.source };
}

/** Keep recent dialogue independently of the writer. The module's messages
 * omit queued attachments. PostToolUse/Stop can still save them before a reader fails. */
function rememberDialogue(file, sid, cwd, target) {
  let old;
  try { old = JSON.parse(fs.readFileSync(target, "utf8")); } catch { /* first observation */ }
  const stat = fs.statSync(file);
  if (old?.sid !== sid || old.path !== file || !sameSource(old.source, file)) old = undefined;
  // A session first seen in the middle of a large file gains absolute lines
  // once the detached writer finishes indexing its prefix.
  if ((!old || old.unnumbered) && stat.size > MAX_WINDOW) {
    const saved = readSnapshot(file, sid);
    if (saved && !saved.host && stat.size - saved.offset <= MAX_WINDOW) old = saved;
  }
  if (old?.dialogueOnly && old.offset === stat.size && old.cwd === cwd) return;
  const state = old ?? { ...emptyState(), sid, path: file };
  state.dialogueOnly = true;
  state.rows = [];
  const tail = !old && stat.size > MAX_WINDOW;
  const options = tail ? { tail: true } : { offset: state.offset, source: state.source, limit: Infinity };
  const window = collect(file, options, state, tail || !!old);
  if (state.sessionId && state.sessionId !== sid) return;
  // A first observation in the middle of a file has no absolute line numbers.
  state.unnumbered ||= tail;
  state.cwd = cwd;
  state.offset = window.offset;
  window.source.prefix ??= state.source?.prefix;
  state.source = window.source;
  state.exchanges = recentHistory(state.exchanges, state.boundaryLine);
  const tmp = target + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function unnumbered(state, file, bytesRead) {
  const withoutLine = ({ line, liveLine, sections, ...said }) => {
    const spansAgo = state.boundaries?.filter(cut => cut > line).length;
    return spansAgo ? { ...said, spansAgo } : said;
  };
  const exchanges = state.exchanges.map(({ person, answer }) => ({
    person: person.map(withoutLine), ...(answer ? { answer: withoutLine(answer) } : {}),
  }));
  return { path: file, partial: true, bytesRead, boundaryAt: state.boundaryAt, lastActivityAt: state.lastActivityAt,
    rows: [], queued: state.queued.map(withoutLine), exchanges };
}

/** Use a verified cut, or return a bounded recent window without claiming any line numbers. */
function readFast(file, sid, coveredLine = Infinity, io = fs) {
  const saved = readSnapshot(file, sid, io);
  const size = io.statSync(file).size;
  const tail = size - (saved?.offset ?? 0) > MAX_WINDOW;
  const state = tail || !saved ? emptyState() : saved;
  const options = tail ? { tail, limit: 1 << 20, io } : { offset: saved?.offset, source: saved?.source, io };
  let window;
  try {
    window = collect(file, options, state, tail || Boolean(saved));
  } catch (err) {
    if (!(err instanceof TranscriptChanged)) throw err;
    return unnumbered(emptyState(), file, err.bytesRead);
  }
  if (tail || window.partial) return unnumbered(state, file, window.bytesRead);
  const { lineCount, boundaryLine, lastActivityAt, rows, queued, exchanges } = state;
  return { path: file, lineCount, boundaryLine, prefixTokens: state.prefixTokens, boundaries: state.boundaries, source: window.source, boundaryAt: state.boundaryAt, lastActivityAt, rows, queued, bytesRead: window.bytesRead,
    exchanges: recentHistory(exchanges, boundaryLine, Math.max(coveredLine, boundaryLine)) };
}

/**
 * The rows behind the last compaction boundary, and the last exchanges of the whole file. Only the newest
 * spans are parsed first. Read the whole file when they hold too few exchanges. Split on newline
 * bytes to match coveredLine and editor line numbers. U+2028 can appear unescaped in JSON.
 */
function readRows(file, coveredLine = Infinity) {
  /** The lines of the newest spans, each from its boundary on. */
  const spans = [[]];
  let n = 0;
  let isMidFile = false;
  let boundaryLine = 0;
  forEachLine(file, (json) => {
    n++;
    if (json.includes(BOUNDARY_MARK) && isBoundary(parseRow(json))) {
      boundaryLine = n;
      spans.push([]);
      if (spans.length > RECENT_SPANS) isMidFile = Boolean(spans.shift());
    }
    spans[spans.length - 1].push({ line: n, json });
  });
  const live = spans[spans.length - 1];
  // Leave room for earlier questions even if many more arrived after preparation.
  const until = coveredLine < boundaryLine ? boundaryLine : coveredLine;
  const recent = (all) => recentHistory(all, boundaryLine, until);
  let exchanges = exchangesIn((read) => spans.flat().forEach(({ line, json }) => read(json, line)), isMidFile, boundaryLine);
  // The first exchange in a partial read may start with a follow-up to an older open request.
  // Require a preceding exchange before trusting the beginning of the selected range.
  if (isMidFile && exchanges.slice(1).reduce((n, x) => n + x.person.filter(p => p.line <= until).length, 0) < turns) {
    let line = 0;
    exchanges = exchangesIn((read) => forEachLine(file, (json) => read(json, ++line)), false, boundaryLine);
  }
  const selected = recent(exchanges);
  const rows = [];
  const queued = [];
  for (const { line, json } of live) {
    const obj = parseRow(json);
    const row = rowOf(obj, line);
    if (row) rows.push(row);
    const text = obj && queuedText(obj, line);
    if (text) queued.push({ line, text });
  }
  return { boundaryLine, lineCount: n, rows, queued, exchanges: selected };
}

function main() {
  const args = process.argv.slice(2);
  const fast = args.at(-1) === "--fast";
  if (fast) args.pop();
  const [sessionId, cwd, covered] = args;
  if (!sessionId || !cwd) {
    process.stderr.write("usage: transcript-lines.js <sessionId> <cwd>\n");
    process.exit(1);
  }
  const file = transcriptPath(sessionId, cwd);
  if (!file) {
    process.stderr.write(`transcript not found for session ${sessionId}\n`);
    process.exit(1);
  }
  const through = covered === undefined ? Infinity : Number(covered);
  const out = fast ? readFast(file, sessionId, through) : { path: file, ...readRows(file, through) };
  if (fast) out.previous = previousSummary(markerPath(homeDir(), sessionId), "claude", sessionId, file);
  // The module runner clips stdout at 4 MiB. Preserve the verified path and range on overflow.
  let json = JSON.stringify(out);
  if (fast && Buffer.byteLength(json) > (4 << 20) - 1024) {
    // Keep requests and the positions of replies that cannot fit the pipe.
    let size = 0;
    for (let i = out.exchanges.length - 1; i >= 0; i--) {
      const x = out.exchanges[i];
      if (!x.answer) continue;
      const bytes = Buffer.byteLength(x.answer.text);
      if (size + bytes <= (1 << 20)) size += bytes;
      else x.answer = { line: x.answer.line, text: "", omitted: true };
    }
    json = JSON.stringify(out);
  }
  if (fast && Buffer.byteLength(json) > (4 << 20) - 1024) {
    out.partial = true;
    out.exchanges = [];
    out.rows = [];
    json = JSON.stringify(out);
    if (Buffer.byteLength(json) > (4 << 20) - 1024) json = JSON.stringify({ ...out, queued: [], queueOverflow: true });
  }
  process.stdout.write(json);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`transcript-lines: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}

module.exports = { prepareSnapshot, readFast, rememberDialogue };
