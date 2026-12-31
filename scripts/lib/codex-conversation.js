/**
 * codex-conversation.js — the Codex adapter of compact-rules.js: reads a rollout as the messages those rules
 * take, and writes what they assemble as the text the after-compact hook injects.
 *
 * What Codex does itself (0.177.1, compact.rs and compact_remote_v2.rs), and no hook can change: it writes a
 * summary of the whole conversation, encrypted when its server wrote it, and keeps the person's newest
 * messages whole, up to 64,000 tokens (20,000 with a summary written locally). The `compacted` row lists
 * them. Keep live messages whole even when the native replacement includes the same text.
 */

const fs = require("fs");
const rules = require("./compact-rules.js");
const { MAX_WINDOW, TranscriptChanged, readSnapshot, readWindow, writeSnapshot } = require("./transcript-snapshot.js");
const { isNotice } = require("./visible-text.js");
const { INCOMING_ENVELOPE, forEachLine, isMetaUserText, textFromBlocks } = require("./codex-transcript.js");

// ───────────────────────────── rows as messages ─────────────────────────────

/** The text of content blocks, a picture as its place. */
function contentText(content, line) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content);
  return content.map((b) => (["image", "input_image"].includes(b?.type) ? (line ? "[image L" + line + "]" : "[image]") : textFromBlocks([b]))).filter(Boolean).join("\n");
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
function messageOf(p, line) {
  const type = p.type ?? "";
  if (type === "message") {
    const text = contentText(p.content, line);
    if (!text.trim()) return null;
    if (p.role === "assistant") return message("assistant", text);
    if (p.role === "developer") return INCOMING_ENVELOPE.test(text.trimStart()) ? message("user", text) : null;
    if (p.role !== "user" || isInjected(p, text)) return null;
    return message("user", text, !isNotice(text));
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
function scan(feed, saved) {
  let line = saved?.lineCount ?? 0;
  let number = saved?.number ?? 0;
  const boundaries = saved?.boundaries ?? (saved?.boundaryLine ? [saved.boundaryLine] : []);
  // A repeat may replay the same work, but a preparation belongs to just one interval.
  let previous = saved?.previous ?? 0;
  let latest = saved?.boundaryLine ?? 0;
  let before = saved?.before ?? { span: [], compacted: undefined, talked: 0 };
  let span = saved?.span ?? [];
  let hasWork = saved?.hasWork ?? false;
  let meta = saved?.meta;
  let prefixTokens = saved?.prefixTokens;
  const talk = saved?.talk ?? { messages: [], lines: [], typed: [], timestamps: [] };
  const say = (m, at, isTyped, timestamp) => { talk.timestamps.push(timestamp); talk.messages.push(m); talk.lines.push(at); talk.typed.push(isTyped); };
  feed((json) => {
    line++;
    const [, kind, item] = ROW_KIND.exec(json.slice(0, 300)) ?? [];
    if (kind === "session_meta" && !meta) {
      const { id, cwd } = payloadOf(json);
      meta = { id, cwd };
    }
    if (!prefixTokens && (kind === "token_usage_record" || item === "token_count")) {
      const p = payloadOf(json);
      const initial = (p.usage ?? p.info?.last_token_usage)?.input_tokens;
      if (Number.isSafeInteger(initial) && initial > 0) prefixTokens = initial;
    }
    if (isResponseEnd(kind, item)) say(RESPONSE_END, line, false);
    if (kind === "compacted") {
      previous = latest;
      latest = line;
      boundaries.push(line);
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
    const m = messageOf(row.payload ?? {}, line);
    if (!m) return;
    if (m.message.role === "assistant") hasWork = true;
    say(m.message.toolUses.length ? { ...m.message, toolUses: [{ tool_use_id: m.message.toolUses[0].tool_use_id }] } : m.message, line, m.isTyped, row.timestamp);
  });
  return { lineCount: line, boundaryLine: latest, omittedFrom: saved?.omittedFrom, boundaries, previous, number, before, span, hasWork, talk, meta, prefixTokens };
}

function finish({ lineCount, boundaryLine, omittedFrom, boundaries, previous, number, before, span, hasWork, talk, meta, prefixTokens }) {
  // Work behind the newest `compacted` row: that row belongs to an earlier compaction.
  if (hasWork || !before.compacted) return { span, compacted: undefined, talk, number: number + 1, boundaryLine, omittedFrom, boundaries, lineCount, meta, prefixTokens };
  const cut = (list) => list.slice(0, before.talked);
  return { boundaryLine: previous, omittedFrom, boundaries: boundaries.slice(0, -1), lineCount: boundaryLine - 1, span: before.span, compacted: before.compacted,
    prefixTokens, talk: { messages: cut(talk.messages), lines: cut(talk.lines), typed: cut(talk.typed), timestamps: cut(talk.timestamps) }, number, meta };
}

function readRollout(file) {
  return finish(scan((read) => forEachLine(file, read)));
}

/** Keep only the fields the adapter renders. Never copy reasoning, image data or host metadata. */
function visibleRows(span) {
  const projected = span.map(({ line, json }) => {
    const p = payloadOf(json);
    return { line, p, ...messageOf(p, line) };
  }).filter((r) => r.message);
  // Old closed calls and outputs are covered by the writer. Keep the recent tail and any
  // outstanding call: its result can arrive after the cut and must bring that call back.
  const messages = projected.map((r) => r.message);
  const oversized = span.reduce((size, row) => size + Buffer.byteLength(row.json), 0) > MAX_WINDOW;
  const start = oversized ? rules.immediateAnchor(messages) : 0;
  const omitted = new Set(messages.slice(0, start).flatMap((m) => (m.toolResults ?? []).map((r) => r.tool_use_id)));
  const rows = [];
  for (const [index, { line, p, message, isTyped }] of projected.entries()) {
    const payload = { type: p.type };
    if (message.toolUses.length) {
      const { tool, input, tool_use_id } = message.toolUses[0];
      if (index < start && omitted.has(tool_use_id)) continue;
      Object.assign(payload, { name: tool, input, call_id: tool_use_id });
    } else if (message.toolResults?.length) {
      if (index < start) continue;
      const { text, tool_use_id } = message.toolResults[0];
      Object.assign(payload, { output: text, call_id: tool_use_id });
    } else if (p.type === "agent_message") {
      payload.content = [{ type: "input_text", text: message.text }];
    } else {
      Object.assign(payload, { role: p.role, content: message.text });
      if (isTyped) payload.internal_chat_message_metadata_passthrough = { content_item_kinds: ["user.text"] };
    }
    rows.push({ line, json: JSON.stringify({ payload }) });
  }
  return rows;
}

/** Limit history before the current span to the exchanges that can be quoted after this cut. */
function trimHistory(state) {
  const { talk, boundaryLine, before } = state;
  const recent = rules.recentHistory(rules.exchangesOf(talk.messages, talk), boundaryLine);
  const first = recent[0]?.person[0].line ?? Infinity;
  state.omittedFrom = recent[0]?.omittedFrom;
  const drop = talk.lines.findIndex((line) => line >= Math.min(first, boundaryLine + 1));
  const count = drop < 0 ? talk.lines.length : drop;
  for (const list of Object.values(talk)) list.splice(0, count);
  before.talked = Math.max(0, before.talked - count);
}

/** Background writer. The saved cut counts physical lines, including the last compaction itself. */
function prepareRollout(file, sid, io = fs) {
  let window;
  const state = scan((read) => { window = readWindow(file, { limit: Infinity, io }, read); });
  if (state.meta && state.meta.id !== sid) throw Error("other-session");
  trimHistory(state);
  state.span = visibleRows(state.span);
  if (state.hasWork) {
    state.before = { span: [], talked: 0 };
  } else if (state.before.compacted) {
    const kept = [...keptTexts(state.before.compacted)];
    const replacement_history = kept.map((content) => ({ type: "message", role: "user", content }));
    state.before.compacted = JSON.stringify({ payload: { replacement_history } });
    state.before.span = visibleRows(state.before.span);
  }
  writeSnapshot(file, sid, window, { ...state, host: "codex" }, io);
  return { lineCount: state.lineCount, boundaryLine: state.boundaryLine, source: window.source };
}

function partialRollout(snapshot, bytesRead) {
  const span = snapshot.span.map(({ json }) => ({ json }));
  const spansAgo = snapshot.talk.lines.map(line => snapshot.boundaries.filter(cut => cut > line).length);
  const talk = { ...snapshot.talk, spansAgo, lines: snapshot.talk.lines.map(() => undefined) };
  return { span, talk, compacted: snapshot.compacted, partial: true, bytesRead };
}

/** Foreground reader. Never scan a large rollout from the beginning to recover a missing cut. */
function readFastRollout(file, sid, io = fs) {
  const saved = readSnapshot(file, sid, io);
  const cut = saved?.host === "codex" ? saved : undefined;
  const tail = io.statSync(file).size - (cut?.offset ?? 0) > MAX_WINDOW;
  const options = tail ? { tail, limit: 1 << 20, io } : { offset: cut?.offset, source: cut?.source, io };
  let window;
  try {
    const state = scan((read) => { window = readWindow(file, options, read); }, tail ? undefined : cut);
    const snapshot = finish(state);
    if (tail || window.partial) return partialRollout(snapshot, window.bytesRead);
    return { ...snapshot, bytesRead: window.bytesRead, partial: false };
  } catch (err) {
    if (!(err instanceof TranscriptChanged)) throw err;
    return partialRollout(finish(scan(() => {})), err.bytesRead);
  }
}

/** The texts Codex kept whole in the conversation it goes on with. */
function keptTexts(compacted) {
  const kept = new Set();
  for (const entry of compacted ? payloadOf(compacted).replacement_history ?? [] : []) {
    const m = messageOf(entry.item ?? entry);
    if (m?.message.role === "user" && m.message.text) kept.add(m.message.text);
  }
  return kept;
}

// ───────────────────────────── the text for the hook ─────────────────────────────

const TITLE = "# Put back after the compaction by super-token-saver";
const CODEX_KEPT =
  "Codex's own summary stands above. This text was written right after the " +
  "compaction, before Codex added anything new: a user message that stands after it is newer than everything in it " +
  "and is the request to work on now.";
const NO_SUMMARY = "No summary of super-token-saver was ready. Use Codex's own summary above.";

/**
 * What the after-compact hook of Codex injects. The shared rules add the original transcript guide.
 * The optional `guide` points at the ledger. The fallback also names the unsummarized range.
 */
function restoreText({ rollout, prepared, guide, threshold, snapshot, sid }) {
  snapshot ??= rollout ? readRollout(rollout) : partialRollout(finish(scan(() => {})), 0);
  const { span, compacted, talk, number } = snapshot;
  // Native replacement messages remain in context in addition to hook output.
  const native = compacted ? payloadOf(compacted) : {};
  const retained = (native.replacement_history ?? []).map(entry => messageOf(entry.item ?? entry)?.message).filter(Boolean);
  const prefixTokens = (snapshot.prefixTokens ?? 0) + rules.sumTokens(retained) + rules.estimateTokens(native.message ?? "");
  const rows = span.map(({ line, json }) => ({ line, ...messageOf(payloadOf(json), line) })).filter((r) => r.message);
  const report = { threshold: threshold ?? prepared?.threshold, host: "codex", sid: sid ?? snapshot.meta?.id };
  const messages = rows.map((r) => r.message);
  const lines = rows.map((r) => r.line);
  const transcript = { path: rollout, prefixTokens, boundaryLine: snapshot.boundaryLine, boundaries: snapshot.boundaries, lineCount: snapshot.lineCount,
    partial: snapshot.partial, lines, typed: rows.map((r) => r.isTyped), queued: [], exchanges: rules.exchangesOf(talk.messages, talk) };
  if (snapshot.omittedFrom && transcript.exchanges.length) transcript.exchanges[0].omittedFrom = snapshot.omittedFrom;
  const ready = prepared && !snapshot.partial && Number.isSafeInteger(prepared.coveredLine) &&
    !rules.staleCoverage(snapshot, prepared.coveredLine);
  const summary = ready
    ? { source: "prepared", text: prepared.summary, anchor: rules.anchorFromCovered(lines, prepared.coveredLine), coveredLine: prepared.coveredLine }
    : { source: "none", text: NO_SUMMARY + "\n" + rules.gapNote(snapshot), anchor: rules.immediateAnchor(messages) };
  summary.text = [TITLE, CODEX_KEPT, guide, summary.text].filter(Boolean).join("\n\n");
  const [first, ...rest] = rules.assemble(messages, summary, report, transcript);
  return { text: [first.text, ...rest.map(rules.renderMessage)].join("\n\n"), report, number };
}

module.exports = { messageOf, readRollout, prepareRollout, readFastRollout, restoreText };
