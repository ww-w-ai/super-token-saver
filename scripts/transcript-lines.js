#!/usr/bin/env node
/**
 * transcript-lines.js — live line pointers and original exchanges for the history in one
 * Claude Code session transcript, so the super-compact module can point each message at its original
 * (`[L{n}]`, the same pointer /s-continue uses).
 *
 * Usage: node transcript-lines.js <sessionId> <cwd> [coveredLine] (0 when the cut is not known yet)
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
 *   exchanges  the current span plus enough earlier exchanges to keep five, oldest first, with local times: what the person typed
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
const { copyFilter, isBoundary, queuedText, textBlocks, typedText } = require("./lib/visible-text.js");
const { seenPath } = require("./precompact-watch.js");

const HEAD_CHARS = 120;
/** Every row isBoundary() accepts carries this text. */
const BOUNDARY_MARK = "compact_boundary";
/** A long autonomous run can span many compactions. */
const MIN_EXCHANGES = 5;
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
function exchangesIn(feed, isMidFile, boundaryLine) {
  const isCopy = copyFilter({ isMidFile });
  const exchanges = [];
  /** The response whose text answered last: a tool call that follows in it takes the answer back. */
  let answeredBy = null;
  /** Whether the last message of the person is a built one that carries REPLIED_MARK. */
  let isReplied = false;
  feed((json, line) => {
    if (!json.includes(BOUNDARY_MARK) && !isTalkLine(json)) return;
    const obj = parseRow(json);
    if (!obj || isCopy(obj)) return;
    const record = isCopy.record;
    const last = exchanges[exchanges.length - 1];
    const typed = typedText(record);
    if (typed) {
      isReplied = record !== obj && REPLIED_MARK.test(textBlocks(obj.message.content).trim());
      const said = { line, text: typed, timestamp: record.timestamp };
      if (last && !last.answer) last.person.push(said);
      else exchanges.push({ person: [said] });
      if (line < boundaryLine && exchanges.length > MIN_EXCHANGES) exchanges.shift();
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
    } else if (id && id === answeredBy) last.answer.text += `\n${text}`;
  });
  return exchanges;
}

/** Match verbatim copies by their original timestamp, role and text, or a rebuild's explicit pointer.
 * Keep the original line for lookup, and the copy's line for deciding what still stands in the live tail.
 */
function livePointers(exchanges, boundaryLine) {
  const byLine = new Map();
  const byTime = new Map();
  const key = (role, time, text) => JSON.stringify([role, time, collapse(text).slice(0, HEAD_CHARS)]);
  const add = (role, said) => {
    if (said.line >= boundaryLine) return;
    byLine.set(said.line, said);
    if (said.timestamp) byTime.set(key(role, said.timestamp, said.text), said);
  };
  for (const { person, answer } of exchanges) {
    for (const p of person) add("user", p);
    if (answer) add("assistant", answer);
  }
  return (row, timestamp) => {
    if (!row.head) return;
    const ref = /^\[L(\d+)\] /.exec(row.head);
    const original = byTime.get(key(row.role, timestamp, row.head)) ||
      (ref && byLine.get(Number(ref[1])));
    if (original && (!ref || row.head.includes(collapse(original.text).slice(0, 40)))) original.liveLine = row.line;
  };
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
  const recent = (all) => {
    const current = all.filter(x => x.person.some(p => p.line > boundaryLine && p.line <= until)).length;
    const covered = all.filter(x => x.person[0].line <= until).length;
    return all.slice(Math.max(0, covered - Math.max(current, MIN_EXCHANGES)));
  };
  let exchanges = exchangesIn((read) => spans.flat().forEach(({ line, json }) => read(json, line)), isMidFile, boundaryLine);
  if (isMidFile && exchanges.filter(x => x.person[0].line <= until).length < MIN_EXCHANGES) {
    let line = 0;
    exchanges = exchangesIn((read) => forEachLine(file, (json) => read(json, ++line)), false, boundaryLine);
  }
  const selected = recent(exchanges);
  const link = livePointers(selected, boundaryLine);
  const rows = [];
  const queued = [];
  for (const { line, json } of live) {
    const obj = parseRow(json);
    const row = rowOf(obj, line);
    if (row) {
      rows.push(row);
      if (row.line > boundaryLine && boundaryLine) link(row, obj.timestamp);
    }
    const text = obj && queuedText(obj);
    if (text) queued.push({ line, text });
  }
  return { boundaryLine, lineCount: n, rows, queued, exchanges: selected };
}

function main() {
  const [sessionId, cwd, covered] = process.argv.slice(2);
  if (!sessionId || !cwd) {
    process.stderr.write("usage: transcript-lines.js <sessionId> <cwd>\n");
    process.exit(1);
  }
  const file = transcriptPath(sessionId, cwd);
  if (!file) {
    process.stderr.write(`transcript not found for session ${sessionId}\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ path: file, ...readRows(file, covered === undefined ? Infinity : Number(covered)) }));
}

try {
  main();
} catch (err) {
  process.stderr.write(`transcript-lines: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
}
