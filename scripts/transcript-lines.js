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
 * Prints one JSON object: { path, rows: [{ line, role, head, tool?, meta? }], queued: [{ line, text }] }
 *   line  1-based line of the row in the JSONL
 *   role  "user" | "assistant"
 *   head  first 120 characters of the row's text blocks, whitespace collapsed
 *   tool  on a row without text: the id of its first tool_use or tool_result
 *   meta  true on a row the person never saw: isMeta (a skill body, a scheduled prompt) or "Tool loaded."
 *   queued  the messages the person sent while the assistant worked, whole. Claude Code keeps them as
 *         queued_command attachments, which the messages a compaction hook receives do not hold
 * Claude Code writes one assistant row per content block, so one message may own several rows.
 *
 * Only rows after the last compaction boundary: a compaction writes the whole conversation it leaves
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
const { isBoundary, queuedText, textBlocks } = require("./lib/visible-text.js");
const { seenPath } = require("./precompact-watch.js");

const HEAD_CHARS = 120;
/** Every row isBoundary() accepts carries this text. */
const BOUNDARY_MARK = "compact_boundary";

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
  if (head) return { line, role: obj.type, head, ...(obj.isMeta || (toolId(content) && head === "Tool loaded.") ? { meta: true } : {}) };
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

/**
 * The rows behind the last compaction boundary. Only those are parsed: parsing every row of a 338 MB
 * transcript took 2.8 s of a swap. Lines are split on the newline byte alone, as coveredLine is counted
 * (precompact-prepare.js) and as sed and an editor count; readline also splits on U+2028, which JSON
 * leaves unescaped, and its numbers ran 16 lines ahead in one real transcript.
 */
function readRows(file) {
  let live = [];
  let n = 0;
  forEachLine(file, (json) => {
    n++;
    if (json.includes(BOUNDARY_MARK) && isBoundary(parseRow(json))) live = [];
    else live.push({ line: n, json });
  });
  const rows = [];
  const queued = [];
  for (const { line, json } of live) {
    const obj = parseRow(json);
    const row = rowOf(obj, line);
    if (row) rows.push(row);
    const text = obj && queuedText(obj);
    if (text) queued.push({ line, text });
  }
  return { rows, queued };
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
