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
  // Only explicit manual compaction uses a separate history budget.
  const HISTORY_TOKENS = 20_000;
  const HISTORY_SHARE = 0.1;
  const MAX_REBUILT_SHARE = 0.75;
  // Native /compact keeps its own guard. Dialogue uses only the older-span fill lengths.
  const { tooLong: TOO_LONG, manual: FILL } = globalThis.superTokenSaverVisibleLimits;
  /** With no prepared summary at compaction, this share of the conversation stays verbatim at the end. */
  const IMMEDIATE_TAIL_FRACTION = 0.05;
  /** Match the host's continuation format. */
  const CONTINUATION_HEAD = "This session is being continued from a previous conversation that ran out of context.";
  const HISTORY_NOTE =
    "Everything in this summary is earlier conversation. A queued message with no reply is not answered yet. Resume only unfinished work.";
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

  /**
   * Where the verbatim part starts: at `anchor`, the first message the summary does not cover, or at the
   * call of a tool result behind it. A summary is often begun while a tool runs, so its result comes later;
   * calls made in parallel come along together.
   */
  function verbatimStart(msgs, anchor) {
    const callAt = new Map();
    msgs.forEach((m, i) => m.toolUses.forEach((u) => callAt.set(u.tool_use_id, i)));
    let start = anchor;
    for (let i = msgs.length - 1; i >= start; i--) {
      for (const r of msgs[i].toolResults ?? [])
        start = Math.min(start, callAt.get(r.tool_use_id) ?? start);
    }
    return start;
  }

  // ───────────────────────────── the last exchanges ─────────────────────────────

  /** Whether the response message `i` belongs to calls a tool, in it or in a later message of the same response. */
  function goesOnToCall(msgs, i) {
    for (let j = i; msgs[j]?.role === "assistant"; j++) if (msgs[j].toolUses.length > 0) return true;
    return false;
  }

  const built = (role, mark, said, whole = false) => ({
    role,
    text: (said.line === undefined ? "" : `[L${said.line}] `) + mark + (whole ? said.text : guard(said.text)),
    toolUses: [],
  });

  /** The transcript is authoritative for dates. Never date an old message with the current time. */
  function localTime(timestamp) {
    const d = new Date(timestamp ?? "");
    if (!Number.isFinite(d.getTime())) return "time unknown";
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  }

  function entry(speaker, said, limit, whole = false) {
    const line = said.line === undefined ? "line unknown" : `L${said.line}`;
    let text = whole ? said.text : guard(said.text);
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

  // Keep all current messages, even those after preparation. Only covered
  // requests count when the reader needs a snapshot up to a specific line.
  function recentHistory(all, boundaryLine = 0, until = Infinity) {
    let needed = FILL.turns;
    for (let i = all.length - 1; i >= 0; i--) {
      const x = all[i];
      for (let j = x.person.length - 1; j >= 0; j--) {
        const p = x.person[j];
        const old = p.spansAgo > 0 || p.line <= boundaryLine;
        if (old && needed <= 0) {
          const keep = x.person.slice(j + 1);
          const rest = all.slice(i + 1);
          if (keep.length) rest.unshift({ ...x, person: keep });
          return rest;
        }
        if (p.line === undefined || p.line <= until) needed--;
      }
    }
    return all;
  }

  /** Replies and follow-ups may cross the cut. Never quote a message the engine is keeping live. */
  function coveredExchanges(transcript, through, automatic) {
    const out = [];
    // Live turns count toward five even though they remain outside the record.
    const all = automatic ? recentHistory(transcript.exchanges, transcript.boundaryLine) : transcript.exchanges;
    for (const { person, answer, omittedFrom } of all) {
      const covered = person.filter((p) => (p.liveLine ?? p.line ?? 0) <= through);
      if (!covered.length) continue;
      const replied = answer && (answer.liveLine ?? answer.line ?? 0) <= through;
      const parts = replied && answer.more?.filter((part) => part.line <= through);
      let reply = answer;
      if (replied && automatic && answer.sections) {
        const sections = answer.sections;
        const more = sections.filter(s => s.line <= through).map((s, i) => ({
          ...s, text: answer.text.slice(s.offset, sections[i + 1] ? sections[i + 1].offset - 1 : undefined),
        }));
        reply = { ...answer, text: answer.text.slice(0, sections[0].offset - 1), more };
      } else if (replied && answer.more) {
        reply = automatic ? { ...answer, more: parts }
          : { ...answer, text: [answer, ...parts].map(part => part.text).join("\n") };
      }
      out.push({
        person: covered, omittedFrom,
        answer: replied ? reply : undefined,
        continued: covered.length < person.length || (!!answer && !replied),
      });
    }
    return automatic ? out : recentHistory(out, transcript.boundaryLine);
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

  // Include visible replies even during autonomous work with no new user turn.
  // The exchange reader only identifies the first complete answer. Match it
  // by line, or by occurrence when the host cannot supply line numbers.
  function withReports(exchanges, msgs, cut, transcript) {
    const known = new Set();
    const counts = new Map();
    const out = [];
    for (const x of exchanges) {
      out.push(x);
      if (!x.answer) continue;
      for (const answer of [x.answer, ...(x.answer.more ?? [])]) {
        if (answer.line != null) known.add(answer.liveLine ?? answer.line);
        if (answer.spansAgo > 0 || answer.line <= transcript?.boundaryLine) continue;
        counts.set(answer.text, (counts.get(answer.text) || 0) + 1);
      }
    }
    for (let i = 0; i < cut; i++) {
      const m = msgs[i];
      if (m.role !== "assistant" || !m.text.trim() || REBUILT_MARKS.test(m.text)) continue;
      const line = transcript?.lines?.[i];
      const text = m.text.trim();
      const n = counts.get(text) ?? 0;
      if (n) counts.set(text, n - 1);
      if (known.has(line) || n) continue;
      out.push({ person: [], answer: { text, line, timestamp: transcript?.timestamps?.[i] } });
    }
    return out.sort((a, b) => ((a.person[0] ?? a.answer).line ?? Infinity) - ((b.person[0] ?? b.answer).line ?? Infinity));
  }

  /** Chronological visible messages only. Notices and tools never split a turn. */
  function dialogue(entries) {
    const out = [];
    let replies = [];
    function flush() {
      let skipped;
      for (let i = 0; i < replies.length; i++) {
        const e = replies[i];
        if (!i || i === replies.length - 1 || e.text.split(/\r?\n/).filter(line => line.trim()).length >= 3) {
          out.push(e);
        } else {
          if (!skipped) {
            skipped = { ...e, count: 0, notice: true };
            out.push(skipped);
          }
          skipped.count++;
          const range = skipped.line && e.line ? "L" + skipped.line + "–L" + e.line : "lines unavailable";
          skipped.text = "[" + skipped.count + " short " + (skipped.count === 1 ? "reply" : "replies") + " omitted, " + range + "]";
        }
      }
      replies = [];
    }
    let span;
    for (const e of entries) {
      if (e.user || e.span !== span) flush();
      span = e.span;
      if (e.user) out.push(e);
      else replies.push(e);
    }
    flush();
    return out.map(e => {
      if (!e.fill || e.notice) return e;
      const length = e.user ? FILL.fillUser : FILL.fillReply;
      const chars = Array.from(e.text);
      return chars.length <= length ? e : { ...e, text: chars.slice(0, length).join("") + "…" };
    });
  }

  // Allow one more turn before the next trigger. Do not reserve a quarter
  // of a large context when the host's normal output buffer is sufficient.
  function safeLimit(threshold) {
    return threshold - Math.min(13000, Math.ceil(threshold / 10));
  }

  // Keep requests before replies, newest first within each group.
  function automaticHistory(exchanges, room, report, transcript) {
    const last = transcript?.boundaryLine ?? 0;
    const cuts = transcript?.boundaries ?? (last ? [last] : []);
    const rows = [];
    let boundary = 0;
    for (const x of exchanges) {
      const messages = [...x.person, x.answer, ...(x.answer?.more ?? [])];
      for (const [index, said] of messages.entries()) {
        if (!said) continue;
        const answer = index >= x.person.length;
        while (boundary < cuts.length && cuts[boundary] < said.line) boundary++;
        const span = said.spansAgo ?? (said.line === undefined ? 0 : cuts.length - boundary);
        const old = span > 0;
        const speaker = answer ? "Assistant" : !old && !x.answer && !x.continued && said === x.person.at(-1)
          ? "User (in progress, no reply yet)" : "User";
        rows.push({ x, said, span, speaker, text: said.text, line: said.line, user: !answer, fill: old });
      }
    }
    // Pending requests can occur between two reports from one assistant response.
    rows.sort((a,b) => (a.line ?? Infinity) - (b.line ?? Infinity));
    const items = dialogue(rows).map(e => {
      const text = e.notice ? "\n" + e.text + "\n" : entry(e.speaker, { ...e.said, text: e.text }, Infinity, true);
      return { ...e, text, cost: estimateTokens(text), rank: Number(!e.user) };
    });
    const heading = HISTORY_HEAD + "Earlier requests are dated records. Check the summary for what remains open.\n";
    const marker = (span) => "\n--- Compaction " + (cuts.at(-span) ? "at L" + cuts.at(-span) : "(line unknown)") + " ---\n";
    const marks = new Set();
    let left = room - estimateTokens(heading);
    const selected = new Set();
    // Reserve a range even when the last available entry would use up the room.
    const notice = (a, b) => "\nMessages omitted, " + (a && b ? "read L" + a + "–L" + b : "lines unavailable") + ".\n";
    const prior = exchanges[0]?.omittedFrom;
    const end = items.findLast(item => item.said.line)?.said.line;
    const reserve = Math.max(estimateTokens(notice(end, end)), estimateTokens(notice()));
    select: for (let rank = 0; rank < 2; rank++) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (item.rank !== rank || item.said.omitted) continue;
        const mark = item.span && !marks.has(item.span);
        const cost = item.cost + (mark ? estimateTokens(marker(item.span)) : 0);
        if (cost + (prior || selected.size + 1 < items.length ? reserve : 0) > left) break select;
        left -= cost;
        selected.add(item);
        if (mark) marks.add(item.span);
      }
    }
    const omitted = items.filter(item => !selected.has(item));
    const first = prior ?? omitted[0]?.said.line;
    const missing = omitted.length || prior ? notice(first, omitted.length ? omitted.at(-1).said.line : items[0].said.line - 1) : "";
    const parts = [];
    const kept = new Set();
    // Newest turns first, original order within each turn, including standalone reports.
    let group = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (selected.has(item)) {
        group.push(item.text);
        kept.add(item.x);
      }
      if (i === 0 || item.user || items[i - 1].span !== item.span) {
        if (group.length) {
          if (marks.delete(item.span)) parts.push(marker(item.span));
          parts.push(group.reverse().join(""));
          group = [];
        }
      }
    }
    const text = (parts.length ? heading + parts.join("") : "") + missing;
    const result = estimateTokens(text) <= room ? text : "";
    Object.assign(report, { exchanges: kept.size, omittedExchanges: exchanges.length - kept.size,
      omittedMessages: omitted.length, exchangeTokens: estimateTokens(result), historyRoom: room });
    return result;
  }

  function historyRoom(threshold, reserved) {
    if (!(threshold > 0)) return HISTORY_TOKENS;
    return Math.max(
      0,
      Math.floor(Math.min(HISTORY_TOKENS, threshold * HISTORY_SHARE, threshold * MAX_REBUILT_SHARE - reserved)),
    );
  }

  // ───────────────────────────── compacting ─────────────────────────────
  // Both writers require the closing line. The copied excerpt can span lines, but is never stored.
  function splitReply(text) {
    const reply = String(text ?? "").trimEnd();
    const at = reply.lastIndexOf("\nLAST SEEN:");
    const suffix = reply.slice(at + "\nLAST SEEN:".length).trim();
    if (at >= 0 && suffix && suffix.length <= 400) return reply.slice(0, at).trim() || undefined;
  }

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
    return (transcript?.queued ?? []).filter((q) => q.line === undefined || (q.line > coveredLine && q.line < firstLine));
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

  function originalGuide({ path, lineCount, sid, host, lookup } = {}) {
    const codex = host === "codex";
    const id = /^[a-zA-Z0-9_-]+$/.test(sid || "") ? sid : '${SID:?Set SID to the session ID}';
    let file;
    if (path && /^(?:\/|[A-Za-z]:[\\/])/.test(path)) {
      file = "'" + path.replace(/'/g, "'\\''") + "'";
    } else {
      // The printed recovery command also works if Node itself is unavailable.
      if (!lookup && typeof require === "function") {
        lookup = require("node:fs").readFileSync(require.resolve("./transcript-lookup.sh"), "utf8");
      }
      file = lookup ? '$(set -- ' + (codex ? 'codex "rollout-*-' : 'claude "') + id + '.jsonl"\n' + lookup.trim() + '\n)'
        : '"${FILE:?Set FILE to the transcript path}"';
    }
    const end = lineCount > 0 ? "through L" + lineCount : "through the last line before this compaction";
    return "An earlier switch may have left requests only in the original. " +
      "For anything missing, search the original transcript (" + end + ") before guessing or asking again. " +
      "Replace term and 1 with the search text and line number." + (codex ? "" : " Or Read FILE at offset N, limit 1.") +
      "\n```bash\nFILE=" + file + "\ngrep -nF -- 'term' \"$FILE\"\nsed -n '1p' \"$FILE\"\n```";
  }

  function gapNote(pointer, includeBody = true) {
    const end = pointer?.lineCount;
    const previous = pointer?.previous?.summary;
    const span = previous
      ? "the messages since the last complete summary" + (end ? " through L" + end : " up to this switch")
      : end ? "L1–L" + end : "the original conversation before this switch";
    return "No summary for " + span + ". See FILE below." +
      (includeBody && previous ? "\n\nLast complete summary (earlier work):\n" + previous : "");
  }

  function writerContext(pointer, { host, sid }) {
    if (!pointer?.previous && !pointer?.boundaryLine) return "";
    return gapNote(pointer) + "\n\n" + originalGuide({ ...pointer, host, sid }) +
      "\nUse the original if needed and available. Carry this pointer forward for any details missing from the summary.";
  }

  // A partial read cannot establish coverage. Keep the watcher's dated
  // quotations, supplement them from the readable tail and the engine, and
  // account for repeated identical requests by occurrence, never by a Set.
  function recoveredExchanges(msgs, cut, transcript) {
    const out = [];
    const counts = new Map();
    const key = (role, text) => role + "\0" + text;
    function include(list) {
      const seen = new Map();
      function fresh(role, said) {
        const id = key(role, said.text);
        const n = (seen.get(id) ?? 0) + 1;
        seen.set(id, n);
        if (n <= (counts.get(id) ?? 0)) return false;
        counts.set(id, n);
        return true;
      }
      for (const x of list) {
        const person = x.person.filter(p => fresh("user", p));
        const answer = x.answer && fresh("assistant", x.answer) ? x.answer : undefined;
        if (person.length || answer) out.push({ ...x, person, answer });
      }
    }
    const primary = transcript.backup ?? transcript.exchanges;
    // The engine only echoes the current interval. A repeated instruction from
    // an earlier interval must not cancel a new one with the same words.
    const old = s => s.spansAgo > 0 || s.line <= transcript.boundaryLine;
    for (const x of primary) {
      const person = x.person.filter(old);
      const answer = x.answer && old(x.answer) ? x.answer : undefined;
      if (person.length || answer) out.push({ ...x, person, answer });
    }
    const earlier = out.length;
    include(primary.map(x => ({
      ...x, person: x.person.filter(p => !old(p)), answer: x.answer && !old(x.answer) ? x.answer : undefined,
    })));
    if (transcript.backup) include(transcript.exchanges.filter(x => !old(x.person[0])));
    include(transcript.queued.map(q => ({ person: [q] })));
    include(exchangesOf(msgs));
    const selected = recentHistory(out, transcript.boundaryLine);
    const live = new Map();
    for (const m of msgs.slice(cut)) {
      const id = key(m.role, unmarked(m));
      live.set(id, (live.get(id) ?? 0) + 1);
    }
    function kept(role, said) {
      const id = key(role, said.text);
      if (!live.get(id)) return true;
      live.set(id, live.get(id) - 1);
      return false;
    }
    for (let i = out.length - 1; i >= earlier; i--) {
      const x = out[i];
      x.person = x.person.slice().reverse().filter(p => kept("user", p)).reverse();
      if (x.answer && !kept("assistant", x.answer)) {
        delete x.answer;
        x.continued = true;
      }
    }
    return selected.filter(x => x.person.length || x.answer);
  }

  function assemble(msgs, summary, report, transcript) {
    const cut = verbatimStart(msgs, summary.anchor);
    const verbatim = msgs.slice(cut);
    const firstLine = lineFrom(transcript?.lines ?? [], cut) ?? Infinity;
    const automatic = report.trigger === "auto" || report.host === "codex";
    const recover = automatic && transcript?.partial;
    const exchanges = recover ? recoveredExchanges(msgs, cut, transcript)
      : transcript && !transcript.partial
        ? coveredExchanges(transcript, historyThrough(transcript, cut, verbatim.length, summary.coveredLine), automatic)
        : exchangesOf(msgs, undefined, cut);
    const quoted = new Set(exchanges.flatMap(x => x.person.map(p => p.line)));
    const sent = recover ? [] : sentBeforeVerbatim(transcript, summary.source === "none" ? transcript?.boundaryLine ?? 0 : summary.coveredLine, firstLine)
      .filter(q => q.line === undefined || !quoted.has(q.line));
    const before = sent.map((q) => built("user", SENT, q, report.trigger === "auto"));
    const text = summary.text + "\n\n" + originalGuide({ ...report, path: transcript?.path, lineCount: transcript?.lineCount });
    let reserved = messageTokens(summaryMessage(text, "")) + sumTokens(before) + sumTokens(verbatim);
    // On a reactive overflow the engine may be far below its usual threshold.
    const threshold = Number(report.threshold);
    const prefix = report.prefixTokens ?? transcript?.prefixTokens ?? 0;
    const safeRoom = threshold ? safeLimit(threshold) - prefix : Infinity;
    const ceiling = Math.min(safeRoom, report.tokensBefore || Infinity);
    // A single late tool can fill the window. Preserve the call/result pairing,
    // the original line and all user text. Never mutate the host's messages.
    let requests = 0;
    if (automatic && verbatim.length) {
      for (const x of exchanges) for (const p of x.person) {
        if (p.spansAgo > 0 || p.line <= transcript?.boundaryLine) continue;
        requests += estimateTokens(entry("User", p, Infinity, true));
      }
      if (requests) requests += estimateTokens(HISTORY_HEAD) + 80; // record header and omission reference
    }
    if (automatic && reserved + requests >= safeRoom) {
      for (let i = 0; i < verbatim.length && reserved + requests >= safeRoom; i++) {
        const original = verbatim[i];
        if (!original.toolResults?.length) continue;
        const line = transcript?.lines?.[cut + i];
        const reference = line ? "read L" + line : "see original transcript";
        const toolResults = original.toolResults.map(r => ({ ...r, text: "[Tool result omitted, " + reference + "]" }));
        const replacement = { ...original, toolResults };
        const saved = messageTokens(original) - messageTokens(replacement);
        if (saved <= 0) continue;
        verbatim[i] = replacement;
        reserved -= saved;
      }
    }
    const room = automatic
      ? Math.max(0, Math.floor(ceiling - reserved - 1))
      : historyRoom(report.trigger ? Math.min(threshold || Infinity, sumTokens(msgs)) : threshold, reserved);
    const history = automatic
      ? automaticHistory(withReports(exchanges, msgs, cut, transcript), room, report, transcript)
      : historySection(exchanges, room, report);
    const head = summaryMessage(text, history);
    Object.assign(report, {
      messagesBefore: msgs.length,
      anchor: summary.anchor,
      verbatimStart: cut,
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
      if (known?.spansAgo) said.spansAgo = known.spansAgo[i];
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
    originalGuide, gapNote, splitReply, writerContext,
    CONTINUATION_HEAD,
    recentHistory, dialogue, safeLimit,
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
