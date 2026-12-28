import type {
  EngineInterface,
  ModelCompleteResult,
  Next,
  Register,
  SessionCompactInput,
  SessionCompactResult,
  SessionMessage,
} from 'claude-code'
import '../scripts/lib/visible-limits.js'

/**
 * Super compaction in Claude Code's own message shape.
 *
 * The summary is prepared by a shell fork, not by this module. precompact-watch.js (a PostToolUse /
 * Stop hook) measures the context and, the first time it comes near the auto-compact threshold (armPoint there),
 * starts precompact-prepare.js, which forks the session off its transcript on disk and writes
 *   <data>/.super-compact/<session id>.prepared.json  { status:"ready", summary, lastSeen, coveredLine }
 * coveredLine is the transcript's line count when the fork began: every JSONL line after it is newer
 * than the summary. The first reader claims a ready summary before processing it.
 * A compaction that arrives while
 * the preparation is still running waits for it (scripts/precompact-wait.js decides how long). With no ready summary (none
 * started, failed, still running, or a /compact before the preparation) the module summarizes the conversation
 * itself at that moment, all but its last IMMEDIATE_TAIL_FRACTION, with the same instruction
 * (PROMPT_FILE); a request refused as too long is split in two. When that fails too, core's
 * compaction stands untouched and no handled marker is written, so the shell restore runs.
 *
 * Idle compaction reaches this module too. In the terminal it arrives as `auto` and takes the path
 * above. A `precompute`, by which the engine asks for a result to install later, is always declined
 * (PRECOMPUTE_DECLINED): the engine installs a kept result without calling this module again, so no
 * handled marker stood there and the after-compact hook put the whole dialogue back a second time.
 * Declined, the compaction itself comes here and finds the summary the shell fork prepared.
 *
 * One continuation message holds the summary and a dated record of covered exchanges, newest
 * first within the history budget. Only the uncovered messages follow it as live turns, including
 * tool results and messages sent while working. The boundary is the first message past coveredLine,
 * or the start of the last IMMEDIATE_TAIL_FRACTION when the summary is written now. It
 * moves back only to the call of a tool result that arrived behind it, so tool_use/tool_result pairs stay
 * whole. Anything unexpected falls back to core compaction.
 *
 * Claude Code 2.1.287+ only: older builds and Codex never load a hooks module and keep the shell
 * after-compact restore (s-continue-after-compact.sh). When this module rebuilt the conversation it
 * writes HANDLED_DIR/<session id>.json; the shell hook reads that file, consumes it, and injects
 * only a pointer instead of a second restore. Each compaction's summary is also persisted to
 * <session cache>/super-compact/<n>.md so the next session's /s-continue can load it as a handoff.
 */

/** Include the covered span and at least five exchanges across spans, subject to room. */
const MIN_EXCHANGES = 5
const HISTORY_TOKENS = 20_000
const HISTORY_SHARE = 0.1
const MAX_REBUILT_SHARE = 0.75
/**
 * Apply the shared per-message guard before fitting the newest exchange to the remaining budget.
 * /s-continue reads the same limits from scripts/lib/visible-limits.js.
 */
const { tooLong: TOO_LONG } = (
  globalThis as unknown as { superTokenSaverVisibleLimits: { tooLong: { over: number; head: number; tail: number } } }
).superTokenSaverVisibleLimits
/** A message matches a transcript row when the row's head starts with this many of its chars. */
const LINE_KEY_CHARS = 60
const TRANSCRIPT_LINES_TIMEOUT_MS = 60_000
/**
 * How long the wait process for a running preparation may run. When to stop waiting is decided by
 * scripts/precompact-wait.js (its WAIT_CAP_MS, 5 min); this is only that cap plus a margin, so a
 * stuck process cannot hold compaction past it.
 */
const PREPARED_WAIT_PROCESS_MS = 5 * 60_000 + 15_000
/** With no prepared summary at compaction, this share of the conversation stays verbatim at the end. */
const IMMEDIATE_TAIL_FRACTION = 0.05
/** How long one immediate summary request may take before compaction falls back to core. */
const IMMEDIATE_TIMEOUT_MS = 5 * 60_000
/** A summary request refused as too long is split in two, at most this many levels deep. */
const IMMEDIATE_MAX_SPLITS = 3
/** Leave room for the last section, which describes work in progress. */
const IMMEDIATE_MAX_TOKENS = 32_000
/** The summary instruction, shared with scripts/precompact-prepare.js. */
const PROMPT_FILE = 'scripts/super-compact-prompt.txt'

/** Core's own summary message opens with this; a later compaction finds the previous one by it. */
const CONTINUATION_HEAD =
  'This session is being continued from a previous conversation that ran out of context.'
const HISTORY_NOTE =
  'Everything in this summary is earlier conversation. The summary gives each request’s state. Resume only unfinished work.'
const HISTORY_HEAD = '\n\n## Earlier conversation record (newest exchanges first, local time)\n'
const CONTINUE = 'Live messages follow. Continue from where the conversation left off.'

/** A ready summary reaches this module only after the marker was consumed. */
type Prepared = {
  status: 'running' | 'ready' | 'failed' | 'consumed'
  summary?: string
  lastSeen?: string
  /** The transcript's line count when the fork began: the anchor is the first message past it. */
  coveredLine?: number
  reason?: string
}

type Report = Record<string, unknown>

/**
 * One row of the transcript JSONL, as scripts/transcript-lines.js prints it: `tool` on a row without
 * text is its tool_use id, `typed` marks a message the person typed.
 */
export type TranscriptRow = { line: number; role: 'user' | 'assistant'; head: string; tool?: string; typed?: boolean }

/** A text with its line in the transcript, where one is known. */
export type Said = { line?: number; liveLine?: number; text: string; timestamp?: string }

/** What the person typed in a row before an answer came, and that answer: the text that closed the turn. */
export type Exchange = { person: readonly Said[]; answer?: Said; continued?: boolean }

/**
 * The transcript's path and, per message index, the JSONL line that message starts on and whether the
 * person typed it; the messages the person sent while the assistant worked, which the engine leaves out of
 * the messages it hands over; and the last exchanges of the whole transcript.
 */
export type TranscriptPointer = {
  path: string
  boundaryLine?: number
  lineCount?: number
  lines: readonly (number | undefined)[]
  typed: readonly boolean[]
  queued: readonly { line: number; text: string }[]
  exchanges: readonly Exchange[]
}

const PRECOMPUTE_DECLINED = 'super-compact prepares its own summary'

// ───────────────────────────── text measures ─────────────────────────────

/**
 * Estimate mixed scripts and tool output with separate weights for ASCII and other characters.
 * A flat four characters per token undercounts dense text.
 */
const ASCII_CHARS_PER_TOKEN = 2.1
const OTHER_TOKENS_PER_CHAR = 1.35

export function estimateTokens(text: string): number {
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN + (text.length - ascii) * OTHER_TOKENS_PER_CHAR)
}

/** A tool use's own `text` is its result, already counted on the user message that carries it. */
function messageTokens(m: SessionMessage): number {
  const uses = m.toolUses.map(u => JSON.stringify(u.input ?? {})).join('')
  const results = (m.toolResults ?? []).map(r => r.text).join('')
  return estimateTokens(m.text + uses + results) + 4
}

const sumTokens = (msgs: readonly SessionMessage[]) => msgs.reduce((s, m) => s + messageTokens(m), 0)

/** `at`, or one less where cutting there would leave half of a surrogate pair. */
function safeCut(t: string, at: number): number {
  const code = t.charCodeAt(at - 1)
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at
}

/** `text` whole, unless it is far too long (TOO_LONG): then a long start and end with the count between. */
function guard(text: string): string {
  const t = text.trim()
  if (t.length <= TOO_LONG.over) return t
  const head = safeCut(t, TOO_LONG.head)
  const tail = safeCut(t, t.length - TOO_LONG.tail)
  return `${t.slice(0, head)}..[${tail - head} chars omitted]..${t.slice(tail)}`
}

const collapse = (t: string) => t.replace(/\s+/g, ' ').trim()

// ───────────────────────────── transcript line pointers ─────────────────────────────

/**
 * The transcript row of each message. A message with text takes the next row after the previous match,
 * of the same role, whose head starts with the message's first LINE_KEY_CHARS characters (whitespace
 * collapsed); one assistant message may span several rows (one per content block) and takes the first.
 * A message without text takes the row of its first tool call or result, by id. Rows are indexed once
 * per distinct key length, so the walk stays linear in rows and messages.
 */
function alignRows(msgs: readonly SessionMessage[], rows: readonly TranscriptRow[]): (TranscriptRow | undefined)[] {
  const keys = msgs.map(m => collapse(m.text).slice(0, LINE_KEY_CHARS))
  const lengths = new Set(keys.filter(k => k !== '').map(k => k.length))
  const buckets = new Map<string, { rows: TranscriptRow[]; next: number }>()
  const byTool = new Map<string, TranscriptRow>()
  for (const r of rows) {
    if (r.tool !== undefined) byTool.set(`${r.role}\u0000${r.tool}`, r)
    for (const n of lengths) {
      if (r.head.length < n) continue
      const key = `${r.role}\u0000${r.head.slice(0, n)}`
      const bucket = buckets.get(key) ?? { rows: [], next: 0 }
      bucket.rows.push(r)
      buckets.set(key, bucket)
    }
  }
  let after = 0
  return msgs.map((m, i) => {
    const head = keys[i]!
    if (!head) {
      const tool = m.toolUses[0]?.tool_use_id ?? m.toolResults?.[0]?.tool_use_id
      const row = tool === undefined ? undefined : byTool.get(`${m.role}\u0000${tool}`)
      if (row) after = Math.max(after, row.line)
      return row
    }
    const bucket = buckets.get(`${m.role}\u0000${head}`)
    if (!bucket) return undefined
    while (bucket.next < bucket.rows.length && bucket.rows[bucket.next]!.line <= after) bucket.next++
    const row = bucket.rows[bucket.next]
    if (!row) return undefined
    bucket.next++
    after = row.line
    return row
  })
}

/** The JSONL line of each message (alignRows). */
export function alignLines(msgs: readonly SessionMessage[], rows: readonly TranscriptRow[]): (number | undefined)[] {
  return alignRows(msgs, rows).map(r => r?.line)
}

/**
 * Where the part the summary does not cover starts: at the first message whose line is past coveredLine,
 * and before it at the messages without a known line that stand right in front. What is not known to be
 * covered counts as not covered, so it is never lost.
 */
export function anchorFromCovered(lines: readonly (number | undefined)[], coveredLine: number): number {
  const past = lines.findIndex(n => n !== undefined && n > coveredLine)
  let anchor = past === -1 ? lines.length : past
  while (anchor > 0 && lines[anchor - 1] === undefined) anchor--
  return anchor
}

// ───────────────────────────── message kinds ─────────────────────────────

/** A message of another agent, a notice of the host, an idle notification or a local command: not typed as a message. */
const NOT_TYPED = /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message)\b|<(?:task-notification|system-reminder|local-command|command-name)|\[Request interrupted|\{[^\n]*"idle_notification")/

/** A queued message restored before the first live message. */
const SENT = '(sent while you worked) '
/** Legacy rebuilds inserted notes between assistant messages. */
const NOTE_HEAD = '(compaction note, not a message of the user) '
const REBUILT_MARKS = /^(?:\[L\d+\] |\(already handled\) |\(sent while you worked\) )+/

/** The text of a message without the marks of a rebuild. */
const unmarked = (m: SessionMessage) => m.text.trimStart().replace(REBUILT_MARKS, '').trim()

const isToolResult = (m: SessionMessage) => (m.toolResults?.length ?? 0) > 0
const isContinuationSummary = (m: SessionMessage) =>
  m.role === 'user' && m.text.trimStart().startsWith(CONTINUATION_HEAD)

/** Whether the person typed `m`, as far as the message itself tells; the transcript knows better (TranscriptPointer.typed). */
const looksTyped = (m: SessionMessage) =>
  m.role === 'user' && !isToolResult(m) && m.text.trim() !== '' && !isContinuationSummary(m) && !m.text.startsWith(NOTE_HEAD) && !NOT_TYPED.test(m.text.replace(REBUILT_MARKS, ''))

// ───────────────────────────── the boundary ─────────────────────────────

function lastCompactionIndex(msgs: readonly SessionMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) if (isContinuationSummary(msgs[i]!)) return i
  return -1
}

/**
 * Where the verbatim part starts: at `anchor`, the first message the summary does not cover, or at the
 * call of a tool result behind it. A summary is often begun while a tool runs, so its result comes later;
 * calls made in parallel come along together. Never before `floor`.
 */
function verbatimStart(msgs: readonly SessionMessage[], anchor: number, floor: number): number {
  const callAt = new Map<string, number>()
  msgs.forEach((m, i) => m.toolUses.forEach(u => callAt.set(u.tool_use_id, i)))
  let start = Math.max(anchor, floor)
  for (let i = msgs.length - 1; i >= start; i--) {
    for (const r of msgs[i]!.toolResults ?? []) start = Math.max(floor, Math.min(start, callAt.get(r.tool_use_id) ?? start))
  }
  return start
}

// ───────────────────────────── the last exchanges ─────────────────────────────

/**
 * The exchanges `msgs` hold, for a compaction that cannot read the transcript. What an earlier rebuild
 * wrote counts with its marks taken off. scripts/transcript-lines.js applies the same rule to the
 * transcript: consecutive messages of the person are one exchange, and the answer is the first text after
 * them whose response called no tool.
 */
function exchangesOf(msgs: readonly SessionMessage[], cut: number): Exchange[] {
  const out: { person: Said[]; answer?: Said; continued?: boolean }[] = []
  msgs.forEach((m, i) => {
    const text = unmarked(m)
    const last = out[out.length - 1]
    if (i >= cut) {
      if (last && !last.answer && (looksTyped(m) || (m.role === 'assistant' && text && !goesOnToCall(msgs, i)))) last.continued = true
      return
    }
    if (looksTyped(m)) {
      if (last && !last.answer) last.person.push({ text })
      else out.push({ person: [{ text }] })
    } else if (m.role === 'assistant' && last && !last.answer && text !== '' && !goesOnToCall(msgs, i)) last.answer = { text }
  })
  return out
}

/** Whether the response message `i` belongs to calls a tool, in it or in a later message of the same response. */
function goesOnToCall(msgs: readonly SessionMessage[], i: number): boolean {
  for (let j = i; msgs[j]?.role === 'assistant'; j++) if (msgs[j]!.toolUses.length > 0) return true
  return false
}

const built = (role: SessionMessage['role'], mark: string, said: Said): SessionMessage => ({
  role,
  text: (said.line === undefined ? '' : `[L${said.line}] `) + mark + guard(said.text),
  toolUses: [],
})

/** The transcript is authoritative for dates. Never date an old message with the current time. */
function localTime(timestamp?: string): string {
  const d = new Date(timestamp ?? '')
  if (!Number.isFinite(d.getTime())) return 'time unknown'
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

function entry(speaker: string, said: Said, limit: number): string {
  const line = said.line === undefined ? 'line unknown' : `L${said.line}`
  let text = guard(said.text)
  if (text.length > limit) {
    const start = safeCut(text, Math.ceil(limit / 2))
    const end = safeCut(text, text.length - Math.floor(limit / 2))
    text = text.slice(0, start) + `…[cut, read ${line}]…` + text.slice(end)
  }
  return `\n[${line}] ${speaker} | ${localTime(said.timestamp)}\n${text}\n`
}

function exchangeText({ person, answer, continued }: Exchange, limit = Infinity): string {
  const asked = person.map((p, i) =>
    entry(!answer && !continued && i === person.length - 1 ? 'User (in progress, no reply yet)' : 'User', p, limit))
  return asked.join('') + (answer ? entry('Assistant', answer, limit) : '')
}

/** Replies and follow-ups may cross the cut. Never quote a message the engine is keeping live. */
function coveredExchanges(transcript: TranscriptPointer, through: number): Exchange[] {
  const out: Exchange[] = []
  for (const { person, answer } of transcript.exchanges) {
    const covered = person.filter(p => (p.liveLine ?? p.line ?? 0) <= through)
    if (!covered.length) continue
    const replied = answer && (answer.liveLine ?? answer.line ?? 0) <= through
    out.push({ person: covered, answer: replied ? answer : undefined,
      continued: covered.length < person.length || (!!answer && !replied) })
  }
  const first = out.findIndex(x => (x.person[x.person.length - 1]!.line ?? 0) > (transcript.boundaryLine ?? 0))
  return out.slice(Math.max(0, Math.min(first < 0 ? out.length : first, out.length - MIN_EXCHANGES)))
}

function omission(exchanges: readonly Exchange[], count: number): string {
  if (!count) return ''
  const first = exchanges[0]!.person[0]!.line
  const last = exchanges[count - 1]!
  const end = (last.answer ?? last.person[last.person.length - 1]!).line
  const range = first && end ? `read L${first}–L${end}` : 'lines unavailable'
  return `\n${count} older exchange${count === 1 ? '' : 's'} omitted, ${range}.\n`
}

/** A shared length cap shortens the longest messages first and leaves short ones intact. */
function fitNewest(exchange: Exchange, room: number): string {
  let low = 4, high = TOO_LONG.over
  let best = ''
  while (low <= high) {
    const limit = Math.floor((low + high) / 2)
    const text = exchangeText(exchange, limit)
    if (estimateTokens(text) <= room) {
      best = text
      low = limit + 1
    } else high = limit - 1
  }
  return best
}

/** Charge the heading and omission notice, too. Stop at the first exchange that cannot fit. */
function historySection(exchanges: readonly Exchange[], room: number, report: Report): string {
  const parts: string[] = []
  let cost = estimateTokens(HISTORY_HEAD)
  let left = exchanges.length
  while (left > 0) {
    const exchange = exchanges[left - 1]!
    const available = room - cost - estimateTokens(omission(exchanges, left - 1))
    let next = exchangeText(exchange)
    if (!parts.length && estimateTokens(next) > available) next = fitNewest(exchange, available)
    if (!next || estimateTokens(next) > available) break
    cost += estimateTokens(next)
    parts.push(next)
    left--
  }
  const record = HISTORY_HEAD + parts.join('') + omission(exchanges, left)
  const notice = omission(exchanges, left)
  const text = exchanges.length && estimateTokens(record) <= room ? record : estimateTokens(notice) <= room ? notice : ''
  Object.assign(report, { exchanges: parts.length, omittedExchanges: left, exchangeTokens: estimateTokens(text), historyRoom: room })
  return text
}

function historyRoom(threshold: number, reserved: number): number {
  if (!(threshold > 0)) return HISTORY_TOKENS
  return Math.max(0, Math.floor(Math.min(HISTORY_TOKENS, threshold * HISTORY_SHARE, threshold * MAX_REBUILT_SHARE - reserved)))
}

// ───────────────────────────── compacting ─────────────────────────────

/** `coveredLine` with a prepared summary: the last line of the transcript it was written from. */
type Summary = { text: string; source: 'prepared' | 'immediate'; anchor: number; coveredLine?: number; lastSeen?: string }

function summaryMessage(text: string, history: string): SessionMessage {
  const body = text.startsWith(CONTINUATION_HEAD) ? text : `${CONTINUATION_HEAD}\n\n${text}`
  return { role: 'user', text: `${body}\n\n${HISTORY_NOTE}${history}\n\n${CONTINUE}`, toolUses: [] }
}

/** The line of the first message of `lines` from `from` on that has one. */
const lineFrom = (lines: readonly (number | undefined)[], from: number) => lines.slice(from).find(n => n !== undefined)

/**
 * The messages the person sent while the assistant worked that neither the summary nor the engine brings
 * back: behind coveredLine, before the first verbatim message. The engine writes such an attachment again
 * by itself when it stands behind that message and skips earlier attachments.
 */
function sentBeforeVerbatim(transcript: TranscriptPointer | undefined, coveredLine: number | undefined, firstLine: number): Said[] {
  if (coveredLine === undefined) return []
  return (transcript?.queued ?? []).filter(q => q.line > coveredLine && q.line < firstLine)
}

/** If the first live row is unaligned, stop at the last known covered row. */
function historyThrough(pointer: TranscriptPointer, cut: number, live: number, covered?: number): number {
  let end = pointer.lines[cut] === undefined ? Infinity : pointer.lines[cut]! - 1
  if (live && end === Infinity) {
    let i = cut - 1
    while (i >= 0 && pointer.lines[i] === undefined) i--
    end = pointer.lines[i] ?? pointer.boundaryLine ?? 0
  }
  return Math.min(covered ?? Infinity, end)
}

export function assemble(msgs: readonly SessionMessage[], summary: Summary, report: Report, transcript?: TranscriptPointer): SessionMessage[] {
  const cut = verbatimStart(msgs, summary.anchor, lastCompactionIndex(msgs) + 1)
  const verbatim = msgs.slice(cut)
  const firstLine = lineFrom(transcript?.lines ?? [], cut) ?? Infinity
  const sent = sentBeforeVerbatim(transcript, summary.coveredLine, firstLine)
  const before = sent.map(q => built('user', SENT, q))
  const exchanges = transcript
    ? coveredExchanges(transcript, historyThrough(transcript, cut, verbatim.length, summary.coveredLine))
    : exchangesOf(msgs, cut)
  const reserved = messageTokens(summaryMessage(summary.text, '')) + sumTokens(before) + sumTokens(verbatim)
  const room = historyRoom(Number(report.threshold), reserved)
  const head = summaryMessage(summary.text, historySection(exchanges, room, report))
  Object.assign(report, {
    messagesBefore: msgs.length, anchor: summary.anchor, verbatimStart: cut,
    anchorFromLastSeen: summary.lastSeen ?? null,
    summaryTokens: messageTokens(head),
    sentBeforeVerbatim: sent.length,
    verbatimMessages: verbatim.length, verbatimTokens: sumTokens(verbatim),
    transcriptPath: transcript?.path ?? null,
  })
  return [head, ...before, ...verbatim]
}

/**
 * The messages before `until`, with those the person sent while the assistant worked in their places: a
 * summary written now reads this, and the engine leaves them out of what it hands over.
 */
export function withQueued(msgs: readonly SessionMessage[], until: number, transcript: TranscriptPointer | undefined): SessionMessage[] {
  const queued = transcript?.queued ?? []
  const lines = transcript?.lines ?? []
  let next = 0
  const sentBefore = (line: number) => {
    const from = next
    while (next < queued.length && queued[next]!.line < line) next++
    return queued.slice(from, next).map(q => built('user', SENT, q))
  }
  const out = msgs.slice(0, until).flatMap((m, i) => [...sentBefore(lines[i] ?? 0), m])
  return [...out, ...sentBefore(lineFrom(lines, until) ?? Infinity)]
}

// ───────────────────────────── immediate summary ─────────────────────────────

/**
 * Where the verbatim tail starts when the module summarizes at compaction: the last
 * IMMEDIATE_TAIL_FRACTION of the conversation's tokens, moved back to a step boundary so a tool
 * call and its result are never split.
 */
export function immediateAnchor(msgs: readonly SessionMessage[]): number {
  const budget = IMMEDIATE_TAIL_FRACTION * sumTokens(msgs)
  let i = msgs.length
  let kept = 0
  while (i > 0 && kept + messageTokens(msgs[i - 1]!) <= budget) kept += messageTokens(msgs[--i]!)
  while (i > 0 && i < msgs.length && isToolResult(msgs[i]!)) i--
  return i
}

/** One message as the summarizer reads it: its text, each tool call with its input, each result whole. */
function renderForSummary(m: SessionMessage): string {
  const parts = [m.text.trim()]
  for (const u of m.toolUses) parts.push(`[tool call ${u.tool}] ${JSON.stringify(u.input ?? {})}`)
  for (const r of m.toolResults ?? []) parts.push(`[tool result${r.isError ? ', error' : ''}] ${r.text}`)
  return `### ${m.role}\n${parts.filter(p => p !== '').join('\n')}`
}

/** The request: the conversation to summarize, then the shared instruction. */
export function summaryRequest(msgs: readonly SessionMessage[], instruction: string): string {
  const body = msgs.map(renderForSummary).join('\n\n')
  return `<conversation>\n${body}\n</conversation>\n\nThe conversation above is the one to summarize.\n\n${instruction}`
}

/** The line the instruction asks for at the very end; only the prepared path reads what it says. */
const LAST_SEEN = /(^|\n)LAST SEEN:(?![\s\S]*\nLAST SEEN:)[\s\S]{0,400}$/

/** Where a request is cut in two: the step boundary at or before the middle, never the first message. */
function splitPoint(msgs: readonly SessionMessage[]): number {
  let i = Math.floor(msgs.length / 2)
  while (i > 1 && isToolResult(msgs[i]!)) i--
  return Math.max(1, i)
}

export type Complete = (prompt: string) => Promise<ModelCompleteResult>

/** A refusal a shorter request may pass: the API's 400 (prompt too long) or 413. */
const isTooLong = (r: ModelCompleteResult) =>
  !r.isAnswered && r.reason === 'api-error' && (r.status === 400 || r.status === 413)

/**
 * The summary of `msgs`, or undefined. A request refused as too long is cut in two: the older half
 * is summarized first and carried, as a continuation summary, in front of the newer half — the
 * instruction's section A is written for exactly that message.
 */
export async function summarizeMessages(
  msgs: readonly SessionMessage[],
  instruction: string,
  complete: Complete,
  report: Report,
  depth = 0,
): Promise<string | undefined> {
  const r = await complete(summaryRequest(msgs, instruction))
  report.immediateRequests = ((report.immediateRequests as number | undefined) ?? 0) + 1
  if (r.isAnswered) {
    const text = r.text.trimEnd()
    // The engine does not say that an answer ran into maxTokens; without its last line it counts as cut.
    if (!LAST_SEEN.test(text)) report.immediateCut = true
    return text.replace(LAST_SEEN, '').trim() || undefined
  }
  report.immediateFailure = r.reason === 'api-error' ? `api-error ${r.status}` : r.reason
  if (!isTooLong(r) || depth >= IMMEDIATE_MAX_SPLITS || msgs.length < 2) return undefined
  const mid = splitPoint(msgs)
  const older = await summarizeMessages(msgs.slice(0, mid), instruction, complete, report, depth + 1)
  if (!older) return undefined
  const carried: SessionMessage = { role: 'user', text: `${CONTINUATION_HEAD}\n\n${older}`, toolUses: [] }
  return summarizeMessages([carried, ...msgs.slice(mid)], instruction, complete, report, depth + 1)
}

/** Summarizes `msgs` now, on the session's own model; undefined when no summary came back. */
async function summarizeNow($: EngineInterface, msgs: readonly SessionMessage[], report: Report): Promise<string | undefined> {
  if (msgs.length === 0) {
    report.immediateFailure = 'nothing-before-tail'
    return undefined
  }
  const startedAt = await $.clock.now()
  try {
    const instruction = (await $.fs.read(`${$.plugin.root}/${PROMPT_FILE}`)).trimEnd()
    const model = await $.session.model()
    report.immediateModel = model
    const complete: Complete = prompt =>
      $.model.complete({ model, prompt, maxTokens: IMMEDIATE_MAX_TOKENS, timeoutMs: IMMEDIATE_TIMEOUT_MS })
    return await summarizeMessages(msgs, instruction, complete, report)
  } catch (err) {
    report.immediateFailure = `refused: ${String(err).slice(0, 200)}`
    return undefined
  } finally {
    report.immediateMs = (await $.clock.now()) - startedAt
  }
}

/** The engine's own threshold, read each time: it follows the model. */
async function readThreshold($: EngineInterface): Promise<number> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  return context.breakdown?.autoCompactThreshold ?? 0
}

/** What the last write of publishThreshold said, with its session. */
let published = ''

/**
 * Writes the engine's threshold where precompact-watch.js reads it, whenever it differs from the last one
 * written: it moves within a session with a setting, a command or the model. The watcher cannot work it
 * out when the engine takes it from a server-side setting.
 */
async function publishThreshold($: EngineInterface): Promise<void> {
  const sid = await $.session.id()
  const threshold = await readThreshold($)
  const home = await $.env.get('HOME')
  if (!home || threshold <= 0 || published === `${sid} ${threshold}`) return
  await $.fs.write(`${home}/${PREPARED_DIR}/${sid}.engine.json`, JSON.stringify({ threshold }))
  published = `${sid} ${threshold}`
}

/** Runs scripts/transcript-lines.js and aligns its rows; a reason string when it cannot. */
async function readTranscript($: EngineInterface, msgs: readonly SessionMessage[], coveredLine = 0): Promise<TranscriptPointer | string> {
  try {
    const script = `${$.plugin.root}/scripts/transcript-lines.js`
    const run = await $.process.run(['node', script, await $.session.id(), await $.session.cwd(), String(coveredLine)], { timeoutMs: TRANSCRIPT_LINES_TIMEOUT_MS })
    if (run.exitCode !== 0) return `transcript-lines exited ${run.exitCode}: ${run.stderr.trim().slice(0, 200)}`
    if (run.isStdoutTruncated) return 'transcript-lines output over 4 MiB'
    const { rows, ...out } = JSON.parse(run.stdout) as { rows: TranscriptRow[] } & Pick<TranscriptPointer, 'path' | 'boundaryLine' | 'lineCount' | 'queued' | 'exchanges'>
    const aligned = alignRows(msgs, rows)
    return { ...out, lines: aligned.map(r => r?.line), typed: aligned.map(r => r?.typed === true) }
  } catch (err) {
    return `transcript-lines failed: ${err}`
  }
}

/**
 * The marker directories under the plugin's data root (cache-paths.listProjects() skips dot dirs).
 * The plugin root is not used: an installed plugin's folder is overwritten on every update.
 */
const DATA_DIR = '.claude/super-token-saver-data'
const PREPARED_DIR = `${DATA_DIR}/.super-compact`
const HANDLED_DIR = `${DATA_DIR}/.super-compact`

const dirname = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')))
const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1)

async function preparedPath($: EngineInterface): Promise<string | undefined> {
  const home = await $.env.get('HOME')
  if (!home) return undefined
  return `${home}/${PREPARED_DIR}/${await $.session.id()}.prepared.json`
}

/** The same one-shot claim as the shell restore. No ready text crosses the process boundary twice. */
async function takePrepared($: EngineInterface, report: Report): Promise<Prepared | undefined> {
  const path = await preparedPath($)
  if (!path || !(await $.fs.exists(path))) return undefined
  const script = `${$.plugin.root}/scripts/precompact-wait.js`
  const startedAt = await $.clock.now()
  try {
    const run = await $.process.run(['node', script, path, '--claim'], { timeoutMs: PREPARED_WAIT_PROCESS_MS })
    if (run.exitCode !== 0 || run.isStdoutTruncated || !run.stdout) throw new Error('prepared claim failed')
    const prep = JSON.parse(run.stdout) as Prepared
    report.preparedWaitResult = prep.status
    return prep
  } catch (err) {
    report.preparedWaitError = String(err).slice(0, 200)
    return undefined
  } finally {
    report.preparedWaitMs = (await $.clock.now()) - startedAt
  }
}

/** Persists this compaction's summary to <session cache>/super-compact/<n>.md for next session's /s-continue. */
async function persistSummary($: EngineInterface, msgs: readonly SessionMessage[], summaryText: string, transcript: TranscriptPointer | undefined, report: Report): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home || !transcript || !summaryText.trim()) {
    report.summaryPersisted = false
    return
  }
  const projectHash = basename(dirname(transcript.path))
  const sid = basename(transcript.path).replace(/\.jsonl$/, '')
  const n = msgs.filter(isContinuationSummary).length + 1
  const path = `${home}/${DATA_DIR}/${projectHash}/${sid}/super-compact/${n}.md`
  try {
    await $.fs.write(path, `${summaryText}\n`)
    report.summaryFile = path
  } catch (err) {
    report.summaryPersisted = `failed: ${err}`
  }
}

/** Writes the report as the handled marker; returns its path, or undefined when HOME is unknown. */
async function writeReport($: EngineInterface, report: Report): Promise<string | undefined> {
  const home = await $.env.get('HOME')
  if (!home) {
    $.ui.log('super-compact: HOME unset, no handled marker written; the shell restore will also run')
    return undefined
  }
  const path = `${home}/${HANDLED_DIR}/${await $.session.id()}.json`
  await $.fs.write(path, JSON.stringify({ ...report, writtenAt: Date.now() }, null, 2))
  $.ui.log(`super-compact: ${report.source} summary, exchanges ${report.exchangeTokens ?? '?'} tok, verbatim ${report.verbatimTokens ?? '?'} tok (${path})`)
  return path
}

function staleCoverage(pointer: TranscriptPointer, line: number): string | undefined {
  if (line < (pointer.boundaryLine ?? 0)) return 'before-last-boundary'
  if (line > (pointer.lineCount ?? 0)) return 'past-transcript-end'
  return undefined
}

async function compact($: EngineInterface, e: SessionCompactInput, next: Next<'session.compact'>): Promise<SessionCompactResult> {
  const report: Report = { trigger: e.trigger }
  const prep = await takePrepared($, report)
  report.threshold = await readThreshold($)
  const transcript = await readTranscript($, e.messages, prep?.coveredLine)
  const pointer = typeof transcript === 'string' ? undefined : transcript
  const ready = prep?.status === 'ready' && !!prep.summary?.trim() && Number.isSafeInteger(prep.coveredLine)
  const stale = ready && pointer && staleCoverage(pointer, prep!.coveredLine!)

  let summary: Summary
  if (ready && pointer && !stale) {
    const anchor = anchorFromCovered(pointer.lines, prep!.coveredLine!)
    summary = { text: prep!.summary!, source: 'prepared', anchor, coveredLine: prep!.coveredLine, lastSeen: prep!.lastSeen }
    report.coveredLine = prep!.coveredLine
  } else {
    report.preparedStatus = prep?.status ?? 'absent'
    if (prep?.reason) report.preparedReason = prep.reason
    if (ready && !pointer) report.preparedFallback = 'transcript-unavailable'
    if (stale) report.preparedFallback = stale
    const anchor = immediateAnchor(e.messages)
    const text = await summarizeNow($, withQueued(e.messages, anchor, pointer), report)
    // Core's compaction stands untouched and no handled marker is written, so the after-compact
    // shell hook runs its full restore: nothing is put back twice.
    if (!text) {
      $.ui.log(`super-compact: no summary (${report.immediateFailure ?? 'unknown'}); core compaction stands`)
      return next(e)
    }
    summary = { text, source: 'immediate', anchor }
  }

  report.source = summary.source
  if (typeof transcript === 'string') report.linePointersUnavailable = transcript
  const messages = assemble(e.messages, summary, report, pointer)
  await persistSummary($, e.messages, summary.text, pointer, report)
  await writeReport($, report)
  return { messages, tokensBefore: sumTokens(e.messages) }
}

// ───────────────────────────── spinner label ─────────────────────────────

/**
 * What the client's spinner says while SessionStart(compact) hooks run. After a compaction this
 * module replaced, the client sends `compact_end` before it runs those hooks and never sends
 * another, so the text outlives the hooks until the turn ends (Claude Code 2.1.316). The hooks are
 * long finished by then, and the text reads as a hung hook.
 */
export const STALE_HOOKS_LABEL = 'Running SessionStart hooks…'

// ───────────────────────────── wiring ─────────────────────────────

export const register: Register = on => {
  // Draws the spinner as if that text were not set: the engine falls back to its own word. Only the
  // drawing changes — the client's stored state and the label's colour are not reachable from here.
  on('ui.render', { component: 'Spinner' }, ($, e, next) => {
    if (e.component !== 'Spinner' || e.props.message !== STALE_HOOKS_LABEL) return next(e)
    return next({ ...e, props: { ...e.props, message: null } })
  })

  on('turn.start', async ($, e, next) => {
    try {
      if (e.agentId === undefined) await publishThreshold($)
    } catch (err) {
      $.ui.log(`super-compact: threshold not written, the watcher works it out itself: ${err}`)
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    if (e.trigger === 'precompute') return { skip: PRECOMPUTE_DECLINED }
    let coreRan = false
    const core: Next<'session.compact'> = Object.assign((x: SessionCompactInput) => {
      coreRan = true
      return next(x)
    }, next)
    try {
      return await compact($, e, core)
    } catch (err) {
      $.ui.log(`super-compact: fell back to core compaction: ${err}`)
      return coreRan ? { skip: `super-compact failed after core ran: ${err}` } : next(e)
    }
  }).catch(($, e, next) =>
    next.called || e.trigger === 'precompute' ? { skip: 'super-compact: its hook failed' } : next(e))
}
