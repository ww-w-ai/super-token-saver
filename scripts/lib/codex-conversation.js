/**
 * codex-conversation.js — the Codex adapter of compact-rules.js: reads a rollout as the messages those rules
 * take, and writes what they assemble as the text the after-compact hook injects.
 *
 * What Codex does itself (0.177.1, compact.rs and compact_remote_v2.rs), and no hook can change: it writes a
 * summary of the whole conversation, encrypted when its server wrote it, and keeps the person's newest
 * messages whole, up to 64,000 tokens (20,000 with a summary written locally). The `compacted` row lists
 * them, and it is on disk before the hook runs. So a live message found there comes back by its start only.
 */

const rules = require("./compact-rules.js");
const { INCOMING_ENVELOPE, forEachLine, isMetaUserText, textFromBlocks } = require("./codex-transcript.js");

/** User rows Codex writes itself that are not the opening context isMetaUserText() knows. */
const HOST_NOTE = /^<(?:turn_aborted|codex_internal_context|hook_prompt|subagent_notification)\b/;
/** Characters of a message Codex kept: enough to find it above. */
const START_CHARS = 60;

// ───────────────────────────── rows as messages ─────────────────────────────

/** The text of content blocks, a picture as its place. */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content.map((b) => (b?.type === "input_image" ? "[image]" : textFromBlocks([b]))).filter(Boolean).join("\n");
}

function parsed(json) {
  try { return JSON.parse(json); } catch { return json; }
}

/**
 * Whether Codex put a user row there: it names the kind of every part since 0.169, before that the text tells.
 */
function isInjected(p, text) {
  const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
  return Array.isArray(kinds) ? !kinds.some((k) => String(k).startsWith("user.")) : isMetaUserText(text);
}

const message = (role, text, isTyped = false) => ({ message: { role, text, toolUses: [] }, isTyped });

/** The message a response_item holds and whether the person typed it; null for what is no part of the conversation. */
function messageOf(p) {
  const type = p.type ?? "";
  if (type === "message") {
    const text = contentText(p.content);
    if (!text.trim()) return null;
    if (p.role === "assistant") return message("assistant", text);
    if (p.role === "developer") return INCOMING_ENVELOPE.test(text.trimStart()) ? message("user", text) : null;
    if (p.role !== "user" || isInjected(p, text)) return null;
    return message("user", text, !HOST_NOTE.test(text.trimStart()));
  }
  if (type === "agent_message") {
    const isSealed = (p.content ?? []).some((b) => b?.type === "encrypted_content");
    return message("user", `${contentText(p.content)}${isSealed ? "\n[the rest is encrypted, only Codex can read it]" : ""}`);
  }
  const id = p.call_id ?? p.id;
  if (/_output$/.test(type)) return { message: { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id: id, text: contentText(p.output ?? p.tools) }] }, isTyped: false };
  if (/_call$/.test(type)) {
    const input = typeof p.arguments === "string" ? parsed(p.arguments) : p.arguments ?? p.input ?? p.action ?? {};
    return { message: { role: "assistant", text: "", toolUses: [{ tool: p.name ?? type.replace(/_call$/, ""), tool_use_id: id, input }] }, isTyped: false };
  }
  return null;
}

/** The payload of a row; a line still being written has none. */
const rowOf = (json) => {
  try { return JSON.parse(json) ?? {}; } catch { return {}; }
};
const payloadOf = (json) => rowOf(json).payload ?? {};

// ───────────────────────────── reading the rollout ─────────────────────────────

const ROW_KIND = /"type":"(\w+)"(?:,"payload":\{"type":"(\w+)")?/;
const isWork = (kind) => kind === "agent_message" || /_(?:call|output)$/.test(kind);
/** The rows that stand between two responses. */
const isResponseEnd = (kind, item) => kind === "turn_context" || kind === "token_usage_record" || item === "token_count";
/** Stands for such a row among the messages the exchanges are read from: a call behind it is not the answer's. */
const RESPONSE_END = { role: "user", text: "", toolUses: [] };

/**
 * The rollout around its newest compaction:
 *   span       the response_item rows of the stretch it ended, as { line, json }; a compaction with no work
 *              since the one before it (/compact twice) ends the same stretch: what a restore put back in
 *              between, if one ran, went with it
 *   compacted  its `compacted` row, undefined when the rollout does not hold it yet
 *   talk       what was said in the whole rollout up to it, with { lines, typed }; tool calls without their input
 *   number     how many compactions the session has had, this one included
 */
function readRollout(file) {
  let line = 0;
  let number = 0;
  // A repeat may replay the same work, but a preparation belongs to just one interval.
  let previous = 0;
  let latest = 0;
  let before = { span: [], compacted: undefined, talked: 0 };
  let span = [];
  let hasWork = false;
  const talk = { messages: [], lines: [], typed: [], timestamps: [] };
  const say = (m, at, isTyped, timestamp) => { talk.timestamps.push(timestamp); talk.messages.push(m); talk.lines.push(at); talk.typed.push(isTyped); };
  forEachLine(file, (json) => {
    line++;
    const [, kind, item] = ROW_KIND.exec(json.slice(0, 300)) ?? [];
    if (isResponseEnd(kind, item)) say(RESPONSE_END, line, false);
    if (kind === "compacted") {
      previous = latest;
      latest = line;
      number++;
      before = { span: hasWork ? span : [...before.span, ...span], compacted: json, talked: talk.messages.length };
      span = [];
      hasWork = false;
    }
    if (kind !== "response_item" || item === "reasoning") return;
    span.push({ line, json });
    if (item && !isWork(item) && item !== "message") return;
    if (/_output$/.test(item ?? "")) { hasWork = true; return; }
    const row = rowOf(json);
    const m = messageOf(row.payload ?? {});
    if (!m) return;
    if (m.message.role === "assistant") hasWork = true;
    say(m.message.toolUses.length ? { ...m.message, toolUses: [{ tool_use_id: m.message.toolUses[0].tool_use_id }] } : m.message, line, m.isTyped, row.timestamp);
  });
  // Work behind the newest `compacted` row: that row belongs to an earlier compaction.
  if (hasWork || !before.compacted) return { span, compacted: undefined, talk, number: number + 1, boundaryLine: latest, lineCount: line };
  const cut = (list) => list.slice(0, before.talked);
  return { boundaryLine: previous, lineCount: latest - 1, span: before.span, compacted: before.compacted, talk: { messages: cut(talk.messages), lines: cut(talk.lines), typed: cut(talk.typed), timestamps: cut(talk.timestamps) }, number };
}

/** The texts Codex kept whole in the conversation it goes on with. */
function keptTexts(compacted) {
  const kept = new Set();
  for (const entry of compacted ? payloadOf(compacted).replacement_history ?? [] : []) {
    const m = messageOf(entry.item ?? entry);
    if (m?.message.role === "user" && m.message.text) kept.add(rules.guard(m.message.text));
  }
  return kept;
}

// ───────────────────────────── the text for the hook ─────────────────────────────

const TITLE = "# Put back after the compaction by super-token-saver";
const CODEX_KEPT =
  "Codex's own summary of the conversation stands above, with the user's newest messages whole. A live message that " +
  'comes up below is given by its start and marked "(whole above)". This text was written right after the ' +
  "compaction, before Codex added anything new: a user message that stands after it is newer than everything in it " +
  "and is the request to work on now.";
const NO_SUMMARY = "No summary of super-token-saver was ready. Use Codex's own summary above.";

/** A message Codex kept, by its start; any other as it is. */
function withoutKept(m, kept) {
  const text = rules.unmarked(m);
  if (m.role !== "user" || text.length <= START_CHARS || !kept.has(rules.guard(text))) return m;
  const marks = m.text.trimStart().slice(0, m.text.trimStart().indexOf(text));
  return { ...m, text: `${marks}(whole above) ${text.slice(0, START_CHARS).replace(/\s+/g, " ")}..` };
}

/**
 * What the after-compact hook of Codex injects: `guide` (where the originals are), the summary, and behind it
 * what compact-rules.js puts there. `prepared` is the ready marker of precompact-prepare.js, if there is one.
 * Returns { text, report, number }, the text "" when there is neither a summary nor anything in the span.
 */
function restoreText({ rollout, prepared, guide, threshold, snapshot = readRollout(rollout) }) {
  const { span, compacted, talk, number } = snapshot;
  const rows = span.map(({ line, json }) => ({ line, ...messageOf(payloadOf(json)) })).filter((r) => r.message);
  const report = { threshold: threshold ?? prepared?.threshold };
  if (!rows.length && !prepared) return { text: "", report, number };
  const messages = rows.map((r) => r.message);
  const lines = rows.map((r) => r.line);
  const transcript = { path: rollout, boundaryLine: snapshot.boundaryLine, lines, typed: rows.map((r) => r.isTyped), queued: [], exchanges: rules.exchangesOf(talk.messages, talk) };
  const summary = prepared
    ? { text: prepared.summary, anchor: rules.anchorFromCovered(lines, prepared.coveredLine), coveredLine: prepared.coveredLine }
    : { text: NO_SUMMARY, anchor: rules.immediateAnchor(messages) };
  summary.text = [TITLE, CODEX_KEPT, guide, summary.text].filter(Boolean).join("\n\n");
  const [first, ...rest] = rules.assemble(messages, summary, report, transcript);
  const kept = keptTexts(compacted);
  return { text: [first.text, ...rest.map((m) => rules.renderMessage(withoutKept(m, kept)))].join("\n\n"), report, number };
}

module.exports = { messageOf, readRollout, restoreText };
