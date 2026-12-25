#!/usr/bin/env node
/**
 * transcript-lines.js — the line number of every user/assistant row since the last compaction in one
 * Claude Code session transcript, so the super-compact module can point each message at its original
 * (`[L{n}]`, the same pointer /s-continue uses).
 *
 * Usage: node transcript-lines.js <sessionId> <cwd>
 *
 * The transcript is the one precompact-watch.js was handed by its hook (<sid>.seen.json). Before the
 * first hook call it is looked up in every projects/ root (lib/transcript-roots.js: ~/.claude,
 * $CLAUDE_CONFIG_DIR and the launchers' account dirs): <cwd with every non-alphanumeric char replaced
 * by '-'>/<sessionId>.jsonl, else <any>/<sessionId>.jsonl (a long cwd Claude Code shortened, or a
 * session started elsewhere). With ~/.claude alone, a session under another config dir had no
 * pointers, so every compaction threw its prepared summary away and wrote a second one.
 *
 * Prints one JSON object:
 *   { path, rows: [{ line, role, head, tool?, typed? }], queued: [{ line, text }], exchanges: [{ person: [{ line, text }], answer?: { line, text } }] }
 *   line  1-based line of the row in the JSONL
 *   role  "user" | "assistant"
 *   head  first 120 characters of the row's text blocks, whitespace collapsed
 *   tool  on a row without text: the id of its first tool_use or tool_result
 *   typed  true on a message the person typed (visible-text.js, typedText)
 *   queued  the messages the person sent while the assistant worked, whole. Claude Code keeps them as
 *         queued_command attachments, which the messages a compaction hook receives do not hold
 *   exchanges  the last MAX_EXCHANGES of the whole transcript, oldest first, whole: what the person typed
 *         in a row before an answer came, and the answer, which is the first text after it whose response
 *         called no tool. Without `answer` it is not answered yet
 * Claude Code writes one assistant row per content block, so one message may own several rows.
 *
 * `rows` and `queued` hold only what stands after the last compaction boundary: a compaction writes the whole conversation it leaves
 * again behind its boundary, so every live message has a row there. The whole file was printed once; at
 * 134,000 lines that was 7.7 MiB, over the 4 MiB a hook may read from a process, and the module went
 * without pointers and without the prepared summary.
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
/** hooks/super-compact.ts takes this many at most (KEPT_EXCHANGES). */
const MAX_EXCHANGES = 5;
/** The spans between compactions that are searched for them before the whole file is. */
const RECENT_SPANS = 4;

/** A question a compaction put back after its reply had come (hooks/super-compact.ts, HANDLED). */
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
function exchangesIn(feed, isMidFile) {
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
      if (last && !last.answer) last.person.push({ line, text: typed });
      else exchanges.push({ person: [{ line, text: typed }] });
      if (exchanges.length > MAX_EXCHANGES) exchanges.shift();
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
      last.answer = { line, text };
      answeredBy = id;
    } else if (id && id === answeredBy) last.answer.text += `\n${text}`;
  });
  return exchanges;
}

/**
 * The rows behind the last compaction boundary, and the last exchanges of the whole file. Only the newest
 * spans are parsed: parsing every row of a 338 MB transcript took 2.8 s of a swap. When they hold too few
 * exchanges, as after hours of work without a word of the person, the file is read a second time. Lines are split on the newline byte alone, as coveredLine is counted
 * (precompact-prepare.js) and as sed and an editor count; readline also splits on U+2028, which JSON
 * leaves unescaped, and its numbers ran 16 lines ahead in one real transcript.
 */
function readRows(file) {
  /** The lines of the newest spans, each from its boundary on. */
  const spans = [[]];
  let n = 0;
  let isMidFile = false;
  forEachLine(file, (json) => {
    n++;
    if (json.includes(BOUNDARY_MARK) && isBoundary(parseRow(json))) {
      spans.push([]);
      if (spans.length > RECENT_SPANS) isMidFile = Boolean(spans.shift());
    }
    spans[spans.length - 1].push({ line: n, json });
  });
  const live = spans[spans.length - 1];
  let exchanges = exchangesIn((read) => spans.flat().forEach(({ line, json }) => read(json, line)), isMidFile);
  if (isMidFile && exchanges.length < MAX_EXCHANGES) {
    let line = 0;
    exchanges = exchangesIn((read) => forEachLine(file, (json) => read(json, ++line)), false);
  }
  const rows = [];
  const queued = [];
  for (const { line, json } of live) {
    const obj = parseRow(json);
    const row = rowOf(obj, line);
    if (row) rows.push(row);
    const text = obj && queuedText(obj);
    if (text) queued.push({ line, text });
  }
  return { rows, queued, exchanges };
}

function main() {
  const [sessionId, cwd] = process.argv.slice(2);
  if (!sessionId || !cwd) {
    process.stderr.write("usage: transcript-lines.js <sessionId> <cwd>\n");
    process.exit(1);
  }
  const file = transcriptPath(sessionId, cwd);
  if (!file) {
    process.stderr.write(`transcript not found for session ${sessionId}\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ path: file, ...readRows(file) }));
}

try {
  main();
} catch (err) {
  process.stderr.write(`transcript-lines: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
}
