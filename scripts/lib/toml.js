/**
 * toml.js — the statements of a TOML file: which key stands in which table, with its value as written.
 *
 * Codex's config.toml holds long instructions in multi-line strings and lists over several lines. A line in
 * one of them can look like a table or like a key, so the file is split by its strings, comments and
 * brackets before a line is read. Inline tables are not opened.
 */

const PIECE = /"""(?:\\[\s\S]|[^\\])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[[\]{}\n]|[^"'#[\]{}\n]+|["']/g;
const KEY_PART = /"(?:\\.|[^"\\])*"|'[^']*'|[^\s."']+/g;
const HEADER = /^\s*\[\[?(.*?)\]?\]\s*$/;
const KEY_VALUE = /^((?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'=])+)=([\s\S]*)$/;

/** A one-line string without its quotes; any other value as it stands. */
function unquote(text) {
  if (/^'.*'$/.test(text)) return text.slice(1, -1);
  if (!/^".*"$/.test(text)) return text;
  try { return JSON.parse(text); } catch { return text.slice(1, -1); }
}

const keyPath = (text) => (text.match(KEY_PART) ?? []).map(unquote);

/**
 * The lines a statement may start on: comments left out, strings and brackets kept on the line they open on. A
 * bracket that is never closed gives one more line, which is no statement.
 */
function logicalLines(toml) {
  const lines = [""];
  let depth = 0;
  for (const [piece] of toml.matchAll(PIECE)) {
    if (piece === "\n" && depth === 0) {
      lines.push("");
      continue;
    }
    if (piece === "[" || piece === "{") depth++;
    if (piece === "]" || piece === "}") depth = Math.max(0, depth - 1);
    if (piece[0] !== "#") lines[lines.length - 1] += piece;
  }
  return depth === 0 ? lines : [...lines, "["];
}

/** Every `key = value` of the file in its order, as { path, value }; `path` starts with the names of its table. */
function statements(toml) {
  let table = [];
  return logicalLines(toml).flatMap((line) => {
    const header = HEADER.exec(line);
    if (header) {
      table = keyPath(header[1]);
      return [];
    }
    const [, key, value] = KEY_VALUE.exec(line) ?? [];
    return key ? [{ path: [...table, ...keyPath(key)], value: unquote(value.trim()) }] : [];
  });
}

/** Whether every line of the file is one this module can split: a table, a key with its value, or nothing. */
const isUnderstood = (toml) => logicalLines(toml).every((line) => !line.trim() || HEADER.test(line) || KEY_VALUE.test(line));

module.exports = { isUnderstood, statements, unquote };
