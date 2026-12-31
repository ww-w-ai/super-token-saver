/**
 * What the person saw in a transcript, and how a restore fits it into its room. Shared by
 * preprocess.js, restore.js, restore-ledger.js and transcript-lines.js; the limits themselves are in
 * visible-limits.js. The super-compact module has its own rule: it quotes covered exchanges inside its summary.
 */

const LIMITS = require("./visible-limits.js");

/** What the marks and the line around a message cost. */
const PIECE_TOKENS = 12;

/** The text blocks of a message content, joined. */
function textBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * The message a transcript record holds when the person sent it while the assistant worked, or null.
 * Claude Code stores it as a `queued_command` attachment, not as a user record. Notifications and
 * messages of other agents come the same way; they carry another mode, `isMeta` or another origin.
 */
function ownerText(content, line) {
  if (!Array.isArray(content) || !line) return textBlocks(content);
  return textBlocks(content.map(b => b?.type === "image" || b?.type === "input_image"
    ? { type: "text", text: "[image L" + line + "]" } : b));
}

function queuedText(obj, line) {
  const a = obj && obj.type === "attachment" ? obj.attachment : undefined;
  if (!a || a.type !== "queued_command" || a.commandMode !== "prompt" || a.isMeta) return null;
  if (a.origin && a.origin.kind !== "human") return null;
  const text = ownerText(a.prompt, line).trim();
  return !text || isNotice(text) ? null : text;
}

/** How a compaction's summary message opens, core's and the super-compact module's alike. */
const SUMMARY_HEAD = "This session is being continued from a previous conversation that ran out of context.";
/**
 * A message of another agent or a subagent's completion notice, which Claude Code writes as a user
 * record. It opens the record; a message of the person that only mentions such a tag is theirs.
 */
const AGENT_MESSAGE = /^\s*(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message)\b/;
const TASK_NOTICE = /^\s*<(?:task-notification|hook-output|hook_prompt|subagent_notification|system-notice)\b/;
function isNotice(text) {
  return [AGENT_MESSAGE, TASK_NOTICE, HOST_TEXT].some(re => re.test(text)) ||
    /^\s*\{\s*"type"\s*:\s*"idle_notification"/.test(text) || text.startsWith(SUMMARY_HEAD);
}

/** Rows Claude Code writes itself as a user's: reminders, local commands, the note of an interrupted turn. */
const HOST_TEXT = /^\s*(?:<(?:system-reminder|local-command|command-name|turn_aborted\b|codex_internal_context\b|bash-std(?:out|err)>)|\[Request interrupted)/;

/**
 * The message a transcript record holds when the person typed it, also while the assistant worked; else
 * null. A record names its origin since Claude Code 2.1; an older one is told by its text. A skill the
 * person called with a slash is theirs (`<command-message>`), a local command (`/login`) is not a message,
 * and neither is a copy a compaction built.
 */
function typedText(obj, line) {
  if (!obj) return null;
  if (obj.type === "attachment") return queuedText(obj, line);
  if (obj.type !== "user" || obj.isMeta || obj.isCompactSummary || obj.message?.isCompactSummary || !obj.message) return null;
  if (obj.origin && obj.origin.kind !== "human") return null;
  const text = ownerText(obj.message.content, line).trim();
  // Numbered reads already passed copyFilter. A literal line pointer can be user text.
  const isTheirs = text && (builtText(text) === null || (line && /^\[L\d+\] /.test(text))) && !isNotice(text);
  return isTheirs && text !== "Tool loaded." ? text : null;
}

/** What the super-compact module puts in front of a message it wrote; builds before 3.9 only the pointers. */
const MARKS = /^(?:\[L\d+\] |\((?:already handled|sent while you worked)\) )+/;
/** Up to 3.9.7 a reply stood in a user message under this line. */
const SEAM_397 = "(your replies before the steps below, abbreviated)\n";
/** A line the module wrote itself. */
const NOTE = /^\(compaction note, not a message of the user\) |^…\[\d+ tool steps? omitted/;
const PART = /\n\n(?=\[L\d+\] |\((?:already handled|sent while you worked)\) |…\[\d+ tool steps? omitted)/;

/** The original text in a message the module wrote ("" when it holds only notes); null for any other. */
function builtText(text) {
  const body = text.startsWith(SEAM_397) ? text.slice(SEAM_397.length) : text;
  if (body === text && !MARKS.test(text) && !NOTE.test(text)) return null;
  return body.split(PART).filter((p) => !NOTE.test(p)).map((p) => p.replace(MARKS, "")).join("\n\n").trim();
}

/**
 * What Claude Code writes as a reply when it closes a turn without one: the only such line in 28,338
 * transcripts, 4,115 times with an id like a rebuilt reply's and 64 times with a `msg_` one.
 */
const HOST_REPLY = "No response requested.";

const isBoundary = (obj) =>
  Boolean(obj) && obj.type === "system" && obj.subtype === "compact_boundary" && !obj.isSidechain;

/** Shorter than any start an abbreviation ever kept, so a shortened copy and its original have the same key. */
const HEAD_KEY_CHARS = 40;
const headKey = (role, text) => `${role}\u0000${text.replace(/\s+/g, " ").trim().slice(0, HEAD_KEY_CHARS)}`;

/**
 * A filter for the copies a compaction leaves in the transcript. It writes the conversation it hands up
 * again right behind its boundary, so one message stands there once per compaction. Call it on every
 * record from the first line on; it answers true for a copy.
 *
 * Copies stand only between a boundary and the first new row behind it. There a row is a copy when
 *   - the module built it and its original stood in this file before, or it holds only notes. The time
 *     does not count: some versions wrote these rows with the time of the compaction; or
 *   - it is older than the boundary and the same text stood there before (for a reply the module built
 *     without marks, `<synthetic>`, its start).
 * Anything else stays. In a session forked after a compaction the originals are in the other file, and
 * the built message is all there is: `filter.record` is then the record with its text freed of the marks.
 * `filter.isPlainReply` tells a reply built without marks from the host's own `<synthetic>` lines, by the row
 * alone: it stands among the copies, has no flag of an API error and is not HOST_REPLY.
 *
 * `originalLine` points to the matching source when the caller supplies transcript line numbers.
 * `isMidFile`: the reading starts at a boundary with originals before it, which this filter has not seen.
 * Every boundary in the window may repeat those originals. A full read resolves forks.
 */
function copyFilter({ isMidFile = false } = {}) {
  const seen = new Map();
  const heads = new Map();
  let boundaryTs = "";
  let behind = false;
  const filter = (obj, line) => {
    filter.originalLine = undefined;
    filter.record = obj;
    filter.isPlainReply = false;
    if (isBoundary(obj)) {
      boundaryTs = obj.timestamp || "";
      behind = true;
      return false;
    }
    const message = obj && obj.message;
    const queued = queuedText(obj);
    const text = queued || (message ? textBlocks(message.content).trim() : "");
    if (!text) return false;
    const built = behind && !queued ? builtText(text) : null;
    const role = queued ? "user" : text.startsWith(SEAM_397) ? "assistant" : obj.type;
    const key = `${queued ? "queued" : role}\u0000${text}`;
    const head = headKey(role, built === null ? text : built);
    const older = Boolean(boundaryTs && obj.timestamp && obj.timestamp < boundaryTs);
    const isUnseenCopy = isMidFile && behind;
    const isSynthetic = role === "assistant" && message.model === "<synthetic>";
    let copy = false;
    if (built !== null) {
      copy = built === "" || heads.has(head) || isUnseenCopy;
      if (!copy) filter.record = { ...obj, type: role, message: { ...message, content: built } };
    } else if (behind && older) {
      copy = isUnseenCopy || seen.has(key) || (isSynthetic && heads.has(head));
      filter.isPlainReply = isSynthetic && !obj.isApiErrorMessage && text !== HOST_REPLY;
    } else if (behind && !obj.isMeta && !text.startsWith(SUMMARY_HEAD)) {
      behind = false;
    }
    if (copy) {
      const ref = built && /^\[L(\d+)\] /.exec(text);
      filter.originalLine = ref ? Number(ref[1]) : seen.get(key) ?? heads.get(head);
    }
    seen.set(key, copy ? filter.originalLine : line);
    if (!copy) heads.set(head, line);
    return copy;
  };
  return filter;
}

/** `at`, or one less where cutting there would leave half of a surrogate pair. */
function safeCut(text, at) {
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

/** `text` whole, unless it is far too long: then a long start and end, and what to read for the rest. */
function guard(text, line) {
  const t = text.trim();
  const { over, head, tail } = LIMITS.tooLong;
  if (t.length <= over) return t;
  const from = safeCut(t, head);
  const to = safeCut(t, t.length - tail);
  return `${t.slice(0, from)}..[${to - from} chars omitted, read L${line}]..${t.slice(to)}`;
}

/** The start of `text`, with what to read when it goes on. */
function startOf(text, line) {
  const t = text.trim();
  if (t.length <= LIMITS.start) return t;
  const cut = safeCut(t, LIMITS.start);
  return `${t.slice(0, cut)}..[+${t.length - cut} chars, read L${line}]`;
}

/** A message with every line after its first indented, so that none reads as a line of the format around it. */
const indent = (text) => text.replace(/\n(?=[^\n])/g, "\n  ");
const dedent = (text) => text.replace(/\n {2}/g, "\n");

/** Measured with count_tokens: ~2.1 ASCII characters per token, ~1.35 tokens per other character. */
function estimateTokens(text) {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 2.1 + (text.length - ascii) * 1.35);
}

/**
 * Fits messages, given oldest first, into `room` ({ whole, starts } in the unit of `estimate`): the
 * newest whole, older ones by their start, the oldest left out. A message with `first` takes its room
 * before all others.
 *
 * Returns `texts`, one entry per item (null when left out), with the counts `cut` and `leftOut`.
 */
function fitNewestFirst(items, room, estimate = estimateTokens) {
  const texts = items.map(() => null);
  const spent = { whole: 0, starts: 0 };
  let stage = "whole";
  let cut = 0;
  let leftOut = 0;
  const take = (i) => {
    const whole = guard(items[i].text, items[i].line);
    if (stage === "whole") {
      const cost = estimate(whole) + PIECE_TOKENS;
      if (spent.whole + cost <= room.whole) {
        spent.whole += cost;
        texts[i] = whole;
        return;
      }
      stage = "starts";
    }
    const start = startOf(items[i].text, items[i].line);
    const cost = estimate(start) + PIECE_TOKENS;
    if (stage === "starts" && spent.starts + cost > room.starts) stage = "none";
    if (stage === "none") {
      leftOut++;
      return;
    }
    spent.starts += cost;
    if (start !== whole) cut++;
    texts[i] = start;
  };
  for (let i = items.length - 1; i >= 0; i--) if (items[i].first) take(i);
  for (let i = items.length - 1; i >= 0; i--) if (!items[i].first) take(i);
  return { texts, cut, leftOut };
}

module.exports = {
  AGENT_MESSAGE,
  LIMITS,
  SUMMARY_HEAD,
  TASK_NOTICE,
  copyFilter,
  dedent,
  estimateTokens,
  fitNewestFirst,
  guard,
  indent,
  isBoundary, isNotice, ownerText,
  queuedText,
  startOf,
  textBlocks,
  typedText,
};
