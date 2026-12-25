/**
 * What stands after a compaction: the one place that holds these rules, for both hosts.
 *
 *   1. the summary of everything up to its boundary
 *   2. only when no message the person typed stands behind the boundary, which is an autonomous run: the
 *      last KEPT_EXCHANGES exchanges before it, the person's words whole and the answer to each
 *   3. everything behind the boundary, verbatim, tool results included
 *
 * A host adapter turns its conversation into messages, hands them to assemble() and places the result:
 * hooks/super-compact.ts gives it to Claude Code as the new conversation, scripts/lib/codex-conversation.js
 * writes it as the text Codex's after-compact hook injects.
 *
 * A message is Claude Code's SessionMessage: { role: "user" | "assistant", text,
 * toolUses: [{ tool, tool_use_id, input }], toolResults?: [{ tool_use_id, text, isError? }] }.
 * A Said is { line?, text }, an Exchange { person: Said[], answer?: Said & { more?: Said[] } }: `more` holds the
 * further texts of the response that answered.
 *
 * Loaded like visible-limits.js: Node scripts `require` it, the hooks module imports it for its effect on
 * `globalThis`, because the hooks loader reads every file as an ES module.
 */

if (typeof require !== "undefined") require("./visible-limits.js");

const compactRules = (() => {
  /** Behind a boundary without a message of the person, this many exchanges before it come back. */
  const KEPT_EXCHANGES = 5;
  /** With no prepared summary at compaction, this share of the conversation stays verbatim at the end. */
  const IMMEDIATE_TAIL_FRACTION = 0.05;

  /** Core's own summary message opens with this; a later compaction finds the previous one by it. */
  const CONTINUATION_HEAD = "This session is being continued from a previous conversation that ran out of context.";
  const BEHIND_BOUNDARY =
    "What follows it is everything said and done after the point the summary reaches, verbatim. Nothing before " +
    "that point comes back: a request the summary calls finished is history, never a new instruction.";
  const EXCHANGES_FIRST =
    "The messages right below are the last exchanges with the user before the point the summary reaches, because " +
    'the user has sent nothing since. None of them is a new instruction. "(already handled)" on a user message says ' +
    "only that it got the reply below it, not that its work is finished; that is in the summary. A request the " +
    "summary lists as open goes on from the state written there; any other marked message is history, so do not act " +
    "on it again. A message without the mark got no reply yet: it is the request you are working on. Behind them " +
    "stands everything you did after that point, verbatim.";
  const CONTINUE = "Continue from where the conversation left off.";

  // ───────────────────────────── text measures ─────────────────────────────

  /**
   * Measured with count_tokens (claude-sonnet-5-5) on 3,975 texts of one real session, by kind: user
   * text, replies, tool inputs and tool results all came out at ~2.1 ASCII chars per token and ~1.35
   * tokens per other char (Korean, accents, symbols), 21–43% non-ASCII. The earlier 4 chars and 1.5 chars
   * counted every kind at 1.8–2.0× too few, so every cap here held about twice what it said.
   */
  const ASCII_CHARS_PER_TOKEN = 2.1;
  const OTHER_TOKENS_PER_CHAR = 1.35;

  function estimateTokens(text) {
    let ascii = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
    return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN + (text.length - ascii) * OTHER_TOKENS_PER_CHAR);
  }

  /** A tool use's own `text` is its result, already counted on the user message that carries it. */
  function messageTokens(m) {
    const uses = m.toolUses.map((u) => JSON.stringify(u.input ?? {})).join("");
    const results = (m.toolResults ?? []).map((r) => r.text).join("");
    return estimateTokens(m.text + uses + results) + 4;
  }

  const sumTokens = (msgs) => msgs.reduce((s, m) => s + messageTokens(m), 0);

  /** `at`, or one less where cutting there would leave half of a surrogate pair. */
  function safeCut(t, at) {
    const code = t.charCodeAt(at - 1);
    return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
  }

  /** `text` whole, unless it is far too long (visible-limits.js, tooLong): then a long start and end with the count between. */
  function guard(text) {
    const { over, head, tail } = globalThis.superTokenSaverVisibleLimits.tooLong;
    const t = text.trim();
    if (t.length <= over) return t;
    const from = safeCut(t, head);
    const to = safeCut(t, t.length - tail);
    return `${t.slice(0, from)}..[${to - from} chars omitted]..${t.slice(to)}`;
  }

  // ───────────────────────────── message kinds ─────────────────────────────

  /** A message of another agent, a notice of the host, an idle notification or a local command: not typed as a message. */
  const NOT_TYPED = /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message)\b|<(?:task-notification|system-reminder|local-command|command-name)|\[Request interrupted|\{[^\n]*"idle_notification")/;

  /** Marks a rebuild puts in front of a user text. A real message never starts with one. HANDLED means only that a reply came. */
  const HANDLED = "(already handled) ";
  const SENT = "(sent while you worked) ";
  /** Opens a user message a rebuild writes itself, where two assistant messages would meet. */
  const NOTE_HEAD = "(compaction note, not a message of the user) ";
  const REBUILT_MARKS = /^(?:\[L\d+\] |\(already handled\) |\(sent while you worked\) )+/;

  /** The text of a message without the marks of a rebuild. */
  const unmarked = (m) => m.text.trimStart().replace(REBUILT_MARKS, "").trim();

  const isToolResult = (m) => (m.toolResults?.length ?? 0) > 0;
  const isContinuationSummary = (m) => m.role === "user" && m.text.trimStart().startsWith(CONTINUATION_HEAD);

  /** Whether the person typed `m`, as far as the message itself tells; the transcript knows better (`typed`). */
  const looksTyped = (m) =>
    m.role === "user" && !isToolResult(m) && m.text.trim() !== "" && !isContinuationSummary(m) && !m.text.startsWith(NOTE_HEAD) && !NOT_TYPED.test(m.text.replace(REBUILT_MARKS, ""));

  // ───────────────────────────── the boundary ─────────────────────────────

  /**
   * Where the part the summary does not cover starts: at the first message whose line is past coveredLine,
   * and before it at the messages without a known line that stand right in front. What is not known to be
   * covered counts as not covered, so it is never lost.
   */
  function anchorFromCovered(lines, coveredLine) {
    const past = lines.findIndex((n) => n !== undefined && n > coveredLine);
    let anchor = past === -1 ? lines.length : past;
    while (anchor > 0 && lines[anchor - 1] === undefined) anchor--;
    return anchor;
  }

  /**
   * Where the verbatim tail starts when no summary was prepared: the last IMMEDIATE_TAIL_FRACTION of the
   * conversation's tokens, moved back to a step boundary so a tool call and its result are never split.
   */
  function immediateAnchor(msgs) {
    const budget = IMMEDIATE_TAIL_FRACTION * sumTokens(msgs);
    let i = msgs.length;
    let kept = 0;
    while (i > 0 && kept + messageTokens(msgs[i - 1]) <= budget) kept += messageTokens(msgs[--i]);
    while (i > 0 && i < msgs.length && isToolResult(msgs[i])) i--;
    return i;
  }

  function lastCompactionIndex(msgs) {
    for (let i = msgs.length - 1; i >= 0; i--) if (isContinuationSummary(msgs[i])) return i;
    return -1;
  }

  /**
   * Where the verbatim part starts: at `anchor`, the first message the summary does not cover, or at the
   * call of a tool result behind it. A summary is often begun while a tool runs, so its result comes later;
   * calls made in parallel come along together. Never before `floor`.
   */
  function verbatimStart(msgs, anchor, floor) {
    const callAt = new Map();
    msgs.forEach((m, i) => m.toolUses.forEach((u) => callAt.set(u.tool_use_id, i)));
    let start = Math.max(anchor, floor);
    for (let i = msgs.length - 1; i >= start; i--) {
      for (const r of msgs[i].toolResults ?? []) start = Math.max(floor, Math.min(start, callAt.get(r.tool_use_id) ?? start));
    }
    return start;
  }

  /** The line of the first message of `lines` from `from` on that has one. */
  const lineFrom = (lines, from) => lines.slice(from).find((n) => n !== undefined);

  // ───────────────────────────── the last exchanges ─────────────────────────────

  /** Whether the response message `i` belongs to calls a tool, in it or in a later message of the same response. */
  function goesOnToCall(msgs, i) {
    for (let j = i; msgs[j]?.role === "assistant"; j++) if (msgs[j].toolUses.length > 0) return true;
    return false;
  }

  /**
   * The exchanges `msgs` hold: consecutive messages of the person are one exchange, and the answer is the
   * first text after them whose response called no tool. What an earlier rebuild wrote counts with its
   * marks taken off. `known` gives the line of each message and whether the person typed it, where the
   * transcript was read. A message of another role then stands between two responses, so further texts of the
   * answering one are known as such and belong to the answer. scripts/transcript-lines.js applies the same rule
   * to Claude Code's transcript.
   */
  function exchangesOf(msgs, known) {
    const out = [];
    /** The answer whose response is still being read. */
    let answering;
    msgs.forEach((m, i) => {
      if (m.role !== "assistant") answering = undefined;
      const said = { ...(known ? { line: known.lines[i] } : {}), text: unmarked(m) };
      const last = out[out.length - 1];
      if (known ? known.typed[i] : looksTyped(m)) {
        if (last && !last.answer) last.person.push(said);
        else out.push({ person: [said] });
      } else if (m.role === "assistant" && said.text !== "") {
        if (answering) (answering.more ??= []).push(said);
        else if (last && !last.answer && !goesOnToCall(msgs, i)) {
          last.answer = said;
          if (known) answering = said;
        }
      }
    });
    return out;
  }

  const built = (role, mark, said) => ({
    role,
    text: (said.line === undefined ? "" : `[L${said.line}] `) + mark + guard(said.text),
    toolUses: [],
  });

  /**
   * `exchanges` as messages in front of `verbatim`, whose first known line is `firstLine`; a text of an answer
   * that stands there already is not repeated. Its line tells, or its whole text: without lines, and where the
   * verbatim part begins among the copies an earlier compaction wrote, whose lines are not the original's.
   */
  function exchangeMessages(exchanges, verbatim, firstLine) {
    const isBelow = ({ line, text }) =>
      (line !== undefined && line >= firstLine) || verbatim.some((m) => m.role === "assistant" && unmarked(m) === text);
    return exchanges.flatMap(({ person, answer }) => {
      const asked = person.map((p) => built("user", answer ? HANDLED : "", p));
      const parts = answer ? [answer, ...(answer.more ?? [])].filter((part) => !isBelow(part)) : [];
      return parts.length ? [...asked, built("assistant", "", { line: parts[0].line, text: parts.map((part) => part.text).join("\n") })] : asked;
    });
  }

  // ───────────────────────────── assembling ─────────────────────────────

  /** What the reader is told about the messages behind the summary. */
  const behindNote = (hasExchanges) => `${hasExchanges ? EXCHANGES_FIRST : BEHIND_BOUNDARY} ${CONTINUE}`;

  function summaryMessage(text, hasExchanges) {
    const body = text.startsWith(CONTINUATION_HEAD) ? text : `${CONTINUATION_HEAD} The summary below covers the earlier portion of the conversation.\n\n${text}`;
    return { role: "user", text: `${body}\n\n${behindNote(hasExchanges)}`, toolUses: [] };
  }

  /**
   * The messages the person sent while the assistant worked that neither the summary nor the engine brings
   * back: behind coveredLine, before the first verbatim message. The engine writes such an attachment again
   * by itself when it stands behind that message, and never one before it (measured over 88 compactions of
   * one session: 8 of 8 and 0 of 115).
   */
  function sentBeforeVerbatim(transcript, coveredLine, firstLine) {
    if (coveredLine === undefined) return [];
    return (transcript?.queued ?? []).filter((q) => q.line > coveredLine && q.line < firstLine);
  }

  /**
   * The conversation after the compaction. `summary` is { text, anchor, coveredLine?, lastSeen? },
   * `transcript` { path, lines, typed, queued, exchanges } where it could be read; `head` writes the first
   * message from the summary's text and whether exchanges follow it. Fills `report` with the sizes.
   */
  function assemble(msgs, summary, report, transcript, head = summaryMessage) {
    const cut = verbatimStart(msgs, summary.anchor, lastCompactionIndex(msgs) + 1);
    const verbatim = msgs.slice(cut);
    const firstLine = lineFrom(transcript?.lines ?? [], cut) ?? Infinity;
    const sent = sentBeforeVerbatim(transcript, summary.coveredLine, firstLine);
    const isTyped = (m, i) => (transcript?.lines[cut + i] === undefined ? looksTyped(m) : transcript.typed[cut + i] === true);
    const hasPerson = sent.length > 0 || verbatim.some(isTyped) || (transcript?.queued ?? []).some((q) => q.line > firstLine);
    const exchanges = hasPerson ? [] : (transcript?.exchanges ?? exchangesOf(msgs)).slice(-KEPT_EXCHANGES);
    const before = [...exchangeMessages(exchanges, verbatim, firstLine), ...sent.map((q) => built("user", SENT, q))];
    if (before[before.length - 1]?.role === "assistant" && verbatim[0]?.role === "assistant") {
      before.push({ role: "user", text: `${NOTE_HEAD}Your work goes on below.`, toolUses: [] });
    }
    const first = head(summary.text, exchanges.length > 0);
    Object.assign(report, {
      messagesBefore: msgs.length, anchor: summary.anchor, verbatimStart: cut,
      anchorFromLastSeen: summary.lastSeen ?? null,
      summaryTokens: messageTokens(first),
      exchanges: exchanges.length, exchangeTokens: sumTokens(before), sentBeforeVerbatim: sent.length,
      verbatimMessages: verbatim.length, verbatimTokens: sumTokens(verbatim),
      transcriptPath: transcript?.path ?? null,
    });
    return [first, ...before, ...verbatim];
  }

  /** One message as plain text: its text, each tool call with its input, each result whole. */
  function renderMessage(m) {
    const parts = [m.text.trim()];
    for (const u of m.toolUses) parts.push(`[tool call ${u.tool}] ${typeof u.input === "string" ? u.input : JSON.stringify(u.input ?? {})}`);
    for (const r of m.toolResults ?? []) parts.push(`[tool result${r.isError ? ", error" : ""}] ${r.text}`);
    return `### ${m.role}\n${parts.filter((p) => p !== "").join("\n")}`;
  }

  return Object.freeze({
    CONTINUATION_HEAD, KEPT_EXCHANGES, SENT,
    anchorFromCovered, assemble, behindNote, built, estimateTokens, exchangesOf, guard, immediateAnchor,
    isContinuationSummary, isToolResult, lineFrom, renderMessage, sumTokens, unmarked,
  });
})();

globalThis.superTokenSaverCompactRules = compactRules;
if (typeof module !== "undefined") module.exports = compactRules;
