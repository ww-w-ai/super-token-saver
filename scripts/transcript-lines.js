#!/usr/bin/env node
/**
 * transcript-lines.js — the line number of every user/assistant row since the last compaction in one
 * Claude Code session transcript, so the super-compact module can point each message at its original
 * (`[L{n}]`, the same pointer /s-continue uses).
 *
 * Usage: node transcript-lines.js <sessionId> <cwd>
 *
 * Resolves ~/.claude/projects/<cwd with every non-alphanumeric char replaced by '-'>/<sessionId>.jsonl.
 * When that file is missing (a long cwd Claude Code shortened, or a session started elsewhere), the
 * first ~/.claude/projects/<any>/<sessionId>.jsonl is used instead.
 *
 * Prints one JSON object: { path, rows: [{ line, role, head, tool?, meta? }], queued: [{ line, text }] }
 *   line  1-based line of the row in the JSONL
 *   role  "user" | "assistant"
 *   head  first 120 characters of the row's text blocks, whitespace collapsed
 *   tool  on a row without text: the id of its first tool_use or tool_result
 *   meta  true on an isMeta row, which the person never saw (a skill body, a scheduled prompt)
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
const os = require("os");
const path = require("path");
const readline = require("readline");

const HEAD_CHARS = 120;

const collapse = (text) => text.replace(/\s+/g, " ").trim();

function textBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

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
  if (head) return { line, role: obj.type, head, ...(obj.isMeta ? { meta: true } : {}) };
  const tool = toolId(content);
  return tool ? { line, role: obj.type, head, tool } : null;
}

/** The message a queued_command attachment holds when a person typed it, or null. */
function queuedOf(obj, line) {
  const a = obj && obj.type === "attachment" ? obj.attachment : undefined;
  if (!a || a.type !== "queued_command" || a.commandMode !== "prompt") return null;
  const text = textBlocks(a.prompt).trim();
  return text ? { line, text } : null;
}

const isBoundary = (obj) => obj && obj.type === "system" && obj.subtype === "compact_boundary" && !obj.isSidechain;

function transcriptPath(sessionId, cwd) {
  const projects = path.join(os.homedir(), ".claude", "projects");
  const direct = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const candidate = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function readRows(file) {
  let rows = [];
  let queued = [];
  const lines = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
  let n = 0;
  for await (const text of lines) {
    n++;
    if (!text) continue;
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      continue;
    }
    if (isBoundary(obj)) {
      rows = [];
      queued = [];
      continue;
    }
    const row = rowOf(obj, n);
    if (row) rows.push(row);
    const sent = queuedOf(obj, n);
    if (sent) queued.push(sent);
  }
  return { rows, queued };
}

async function main() {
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
  process.stdout.write(JSON.stringify({ path: file, ...(await readRows(file)) }));
}

main().catch((err) => {
  process.stderr.write(`transcript-lines: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
