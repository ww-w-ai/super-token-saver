/**
 * What stands after a compaction: the one place that holds these rules, for both hosts.
 *
 *   1. the summary of everything up to its boundary
 *   2. dated exchanges within the history budget, inside the continuation message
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
  /** Include the covered span and at least five exchanges across spans, subject to room. */
  const MIN_EXCHANGES = 5;
  const HISTORY_TOKENS = 20_000;
  const HISTORY_SHARE = 0.1;
  const MAX_REBUILT_SHARE = 0.75;
  /**
   * Apply the shared per-message guard before fitting the newest exchange to the remaining budget.
   * /s-continue reads the same limits from scripts/lib/visible-limits.js.
   */
  const { tooLong: TOO_LONG } = globalThis.superTokenSaverVisibleLimits;
  /** With no prepared summary at compaction, this share of the conversation stays verbatim at the end. */
  const IMMEDIATE_TAIL_FRACTION = 0.05;
  /** Core's own summary message opens with this; a later compaction finds the previous one by it. */
  const CONTINUATION_HEAD = "This session is being continued from a previous conversation that ran out of context.";
  const HISTORY_NOTE =
    "Everything in this summary is earlier conversation. The summary gives each request’s state. Resume only unfinished work.";
  const HISTORY_HEAD = "\n\n## Earlier conversation record (newest exchanges first, local time)\n";
  const CONTINUE = "Live messages follow. Continue from where the conversation left off.";
  // ───────────────────────────── text measures ─────────────────────────────

  /**
   * Estimate mixed scripts and tool output with separate weights for ASCII and other characters.
   * A flat four characters per token undercounts dense text.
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

  /** `text` whole, unless it is far too long (TOO_LONG): then a long start and end with the count between. */
  function guard(text) {
    const t = text.trim();
    if (t.length <= TOO_LONG.over) return t;
    const head = safeCut(t, TOO_LONG.head);
    const tail = safeCut(t, t.length - TOO_LONG.tail);
    return `${t.slice(0, head)}..[${tail - head} chars omitted]..${t.slice(tail)}`;
  }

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

  // ───────────────────────────── message kinds ─────────────────────────────

  /** A message of another agent, a notice of the host, an idle notification or a local command: not typed as a message. */
  const NOT_TYPED =
    /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message)\b|<(?:task-notification|system-reminder|local-command|command-name)|\[Request interrupted|\{[^\n]*"idle_notification")/;

  /** A queued message restored before the first live message. */
  const SENT = "(sent while you worked) ";
  /** Legacy rebuilds inserted notes between assistant messages. */
  const NOTE_HEAD = "(compaction note, not a message of the user) ";
  const REBUILT_MARKS = /^(?:\[L\d+\] |\(already handled\) |\(sent while you worked\) )+/;

  /** The text of a message without the marks of a rebuild. */
  const unmarked = (m) => m.text.trimStart().replace(REBUILT_MARKS, "").trim();

  const isToolResult = (m) => (m.toolResults?.length ?? 0) > 0;
  const isContinuationSummary = (m) => m.role === "user" && m.text.trimStart().startsWith(CONTINUATION_HEAD);

  /** Whether the person typed `m`, as far as the message itself tells; the transcript knows better (TranscriptPointer.typed). */
  const looksTyped = (m) =>
    m.role === "user" &&
    !isToolResult(m) &&
    m.text.trim() !== "" &&
    !isContinuationSummary(m) &&
    !m.text.startsWith(NOTE_HEAD) &&
    !NOT_TYPED.test(m.text.replace(REBUILT_MARKS, ""));

  // ───────────────────────────── the boundary ─────────────────────────────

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
      for (const r of msgs[i].toolResults ?? [])
        start = Math.max(floor, Math.min(start, callAt.get(r.tool_use_id) ?? start));
    }
    return start;
  }

  // ───────────────────────────── the last exchanges ─────────────────────────────

  /** Whether the response message `i` belongs to calls a tool, in it or in a later message of the same response. */
  function goesOnToCall(msgs, i) {
    for (let j = i; msgs[j]?.role === "assistant"; j++) if (msgs[j].toolUses.length > 0) return true;
    return false;
  }

  const built = (role, mark, said) => ({
    role,
    text: (said.line === undefined ? "" : `[L${said.line}] `) + mark + guard(said.text),
    toolUses: [],
  });

  /** The transcript is authoritative for dates. Never date an old message with the current time. */
  function localTime(timestamp) {
    const d = new Date(timestamp ?? "");
    if (!Number.isFinite(d.getTime())) return "time unknown";
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  }

  function entry(speaker, said, limit) {
    const line = said.line === undefined ? "line unknown" : `L${said.line}`;
    let text = guard(said.text);
    if (text.length > limit) {
      const start = safeCut(text, Math.ceil(limit / 2));
      const end = safeCut(text, text.length - Math.floor(limit / 2));
      text = text.slice(0, start) + `…[cut, read ${line}]…` + text.slice(end);
    }
    return `\n[${line}] ${speaker} | ${localTime(said.timestamp)}\n${text}\n`;
  }

  function exchangeText({ person, answer, continued }, limit = Infinity) {
    const asked = person.map((p, i) =>
      entry(!answer && !continued && i === person.length - 1 ? "User (in progress, no reply yet)" : "User", p, limit),
    );
    return asked.join("") + (answer ? entry("Assistant", answer, limit) : "");
  }

  /** Keep the covered span and reach into earlier spans only to fill the minimum. */
  function recentHistory(all, boundaryLine = 0, until = Infinity) {
    const current = all.filter((x) => x.person.some((p) => p.line > boundaryLine && p.line <= until)).length;
    const covered = all.filter((x) => (x.person[0].line ?? 0) <= until).length;
    return all.slice(Math.max(0, covered - Math.max(current, MIN_EXCHANGES)));
  }

  /** Replies and follow-ups may cross the cut. Never quote a message the engine is keeping live. */
  function coveredExchanges(transcript, through) {
    const out = [];
    for (const { person, answer } of transcript.exchanges) {
      const covered = person.filter((p) => (p.liveLine ?? p.line ?? 0) <= through);
      if (!covered.length) continue;
      const replied = answer && (answer.liveLine ?? answer.line ?? 0) <= through;
      const parts = replied && answer.more?.filter((part) => part.line <= through);
      const reply = parts?.length ? { ...answer, text: [answer, ...parts].map((part) => part.text).join("\n") } : answer;
      out.push({
        person: covered,
        answer: replied ? reply : undefined,
        continued: covered.length < person.length || (!!answer && !replied),
      });
    }
    return recentHistory(out, transcript.boundaryLine);
  }

  function omission(exchanges, count) {
    if (!count) return "";
    const first = exchanges[0].person[0].line;
    const last = exchanges[count - 1];
    const end = (last.answer ?? last.person[last.person.length - 1]).line;
    const range = first && end ? `read L${first}–L${end}` : "lines unavailable";
    return `\n${count} older exchange${count === 1 ? "" : "s"} omitted, ${range}.\n`;
  }

  /** A shared length cap shortens the longest messages first and leaves short ones intact. */
  function fitNewest(exchange, room) {
    let low = 4,
      high = TOO_LONG.over;
    let best = "";
    while (low <= high) {
      const limit = Math.floor((low + high) / 2);
      const text = exchangeText(exchange, limit);
      if (estimateTokens(text) <= room) {
        best = text;
        low = limit + 1;
      } else high = limit - 1;
    }
    return best;
  }

  /** Charge the heading and omission notice, too. Stop at the first exchange that cannot fit. */
  function historySection(exchanges, room, report) {
    const parts = [];
    let cost = estimateTokens(HISTORY_HEAD);
    let left = exchanges.length;
    while (left > 0) {
      const exchange = exchanges[left - 1];
      const available = room - cost - estimateTokens(omission(exchanges, left - 1));
      let next = exchangeText(exchange);
      if (!parts.length && estimateTokens(next) > available) next = fitNewest(exchange, available);
      if (!next || estimateTokens(next) > available) break;
      cost += estimateTokens(next);
      parts.push(next);
      left--;
    }
    const record = HISTORY_HEAD + parts.join("") + omission(exchanges, left);
    const notice = omission(exchanges, left);
    const text = exchanges.length && estimateTokens(record) <= room ? record : estimateTokens(notice) <= room ? notice : "";
    Object.assign(report, {
      exchanges: parts.length,
      omittedExchanges: left,
      exchangeTokens: estimateTokens(text),
      historyRoom: room,
    });
    return text;
  }

  function historyRoom(threshold, reserved) {
    if (!(threshold > 0)) return HISTORY_TOKENS;
    return Math.max(
      0,
      Math.floor(Math.min(HISTORY_TOKENS, threshold * HISTORY_SHARE, threshold * MAX_REBUILT_SHARE - reserved)),
    );
  }

  // ───────────────────────────── compacting ─────────────────────────────
  function summaryMessage(text, history) {
    const body = text.startsWith(CONTINUATION_HEAD) ? text : `${CONTINUATION_HEAD}\n\n${text}`;
    return { role: "user", text: `${body}\n\n${HISTORY_NOTE}${history}\n\n${CONTINUE}`, toolUses: [] };
  }

  /** The line of the first message of `lines` from `from` on that has one. */
  const lineFrom = (lines, from) => lines.slice(from).find((n) => n !== undefined);

  /**
   * The messages the person sent while the assistant worked that neither the summary nor the engine brings
   * back: behind coveredLine, before the first verbatim message. The engine writes such an attachment again
   * by itself when it stands behind that message and skips earlier attachments.
   */
  function sentBeforeVerbatim(transcript, coveredLine, firstLine) {
    if (coveredLine === undefined) return [];
    return (transcript?.queued ?? []).filter((q) => q.line > coveredLine && q.line < firstLine);
  }

  /** If the first live row is unaligned, stop at the last known covered row. */
  function historyThrough(pointer, cut, live, covered) {
    let end = pointer.lines[cut] === undefined ? Infinity : pointer.lines[cut] - 1;
    if (live && end === Infinity) {
      let i = cut - 1;
      while (i >= 0 && pointer.lines[i] === undefined) i--;
      end = pointer.lines[i] ?? pointer.boundaryLine ?? 0;
    }
    return Math.min(covered ?? Infinity, end);
  }

  function assemble(msgs, summary, report, transcript) {
    const cut = verbatimStart(msgs, summary.anchor, lastCompactionIndex(msgs) + 1);
    const verbatim = msgs.slice(cut);
    const firstLine = lineFrom(transcript?.lines ?? [], cut) ?? Infinity;
    const sent = sentBeforeVerbatim(transcript, summary.coveredLine, firstLine);
    const before = sent.map((q) => built("user", SENT, q));
    const exchanges = transcript
      ? coveredExchanges(transcript, historyThrough(transcript, cut, verbatim.length, summary.coveredLine))
      : exchangesOf(msgs, undefined, cut);
    const reserved = messageTokens(summaryMessage(summary.text, "")) + sumTokens(before) + sumTokens(verbatim);
    const room = historyRoom(Number(report.threshold), reserved);
    const head = summaryMessage(summary.text, historySection(exchanges, room, report));
    Object.assign(report, {
      messagesBefore: msgs.length,
      anchor: summary.anchor,
      verbatimStart: cut,
      anchorFromLastSeen: summary.lastSeen ?? null,
      summaryTokens: messageTokens(head),
      sentBeforeVerbatim: sent.length,
      verbatimMessages: verbatim.length,
      verbatimTokens: sumTokens(verbatim),
      transcriptPath: transcript?.path ?? null,
    });
    return [head, ...before, ...verbatim];
  }
  /**
   * Where the verbatim tail starts when the module summarizes at compaction: the last
   * IMMEDIATE_TAIL_FRACTION of the conversation's tokens, moved back to a step boundary so a tool
   * call and its result are never split.
   */
  function immediateAnchor(msgs) {
    const budget = IMMEDIATE_TAIL_FRACTION * sumTokens(msgs);
    let i = msgs.length;
    let kept = 0;
    while (i > 0 && kept + messageTokens(msgs[i - 1]) <= budget) kept += messageTokens(msgs[--i]);
    while (i > 0 && i < msgs.length && isToolResult(msgs[i])) i--;
    return i;
  }
  function staleCoverage(pointer, line) {
    if (line <= (pointer.boundaryLine ?? 0)) return "before-last-boundary";
    if (line > (pointer.lineCount ?? 0)) return "past-transcript-end";
    return undefined;
  }

  /**
   * The exchanges `msgs` hold: consecutive messages of the person are one exchange, and the answer is the
   * first text after them whose response called no tool. What an earlier rebuild wrote counts with its
   * marks taken off. `known` gives the line of each message and whether the person typed it, where the
   * transcript was read. A message of another role then stands between two responses, so further texts of the
   * answering one are known as such and belong to the answer. scripts/transcript-lines.js applies the same rule
   * to Claude Code's transcript.
   */
  function exchangesOf(msgs, known, cut = msgs.length) {
    const out = [];
    /** The answer whose response is still being read. */
    let answering;
    msgs.forEach((m, i) => {
      if (m.role !== "assistant") answering = undefined;
      const said = { ...(known ? { line: known.lines[i], timestamp: known.timestamps?.[i] } : {}), text: unmarked(m) };
      const last = out[out.length - 1];
      if (i >= cut) {
        if (last && !last.answer && (looksTyped(m) || (m.role === "assistant" && said.text && !goesOnToCall(msgs, i))))
          last.continued = true;
        return;
      }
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

  /** One message as plain text: its text, each tool call with its input, each result whole. */
  function renderMessage(m) {
    const parts = [m.text.trim()];
    for (const u of m.toolUses)
      parts.push(`[tool call ${u.tool}] ${typeof u.input === "string" ? u.input : JSON.stringify(u.input ?? {})}`);
    for (const r of m.toolResults ?? []) parts.push(`[tool result${r.isError ? ", error" : ""}] ${r.text}`);
    return `### ${m.role}\n${parts.filter((p) => p !== "").join("\n")}`;
  }

  return Object.freeze({
    CONTINUATION_HEAD,
    MIN_EXCHANGES,
    recentHistory,
    SENT,
    anchorFromCovered,
    assemble,
    staleCoverage,
    built,
    estimateTokens,
    exchangesOf,
    guard,
    immediateAnchor,
    isContinuationSummary,
    isToolResult,
    lineFrom,
    renderMessage,
    sumTokens,
    unmarked,
  });
})();

globalThis.superTokenSaverCompactRules = compactRules;
if (typeof module !== "undefined") module.exports = compactRules;
