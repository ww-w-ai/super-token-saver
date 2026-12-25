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
 *   <data>/.super-compact/<session id>.prepared.json  { version, status:"ready", summary, lastSeen, coveredLine }
 * coveredLine is the transcript's line count when the fork began: every JSONL line after it is newer
 * than the summary. This module only READS that file at compaction; it never forks (an older design
 * forked here too, which double-forked once the shell trigger landed). A compaction that arrives while
 * the preparation is still running waits for it (scripts/precompact-wait.js decides how long). With no ready summary (none
 * started, failed, still running, made by another version of the plugin, or a /compact before the preparation) the module summarizes the conversation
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
 * When compaction runs, the conversation becomes, oldest first:
 *   1. one user message in the shape core's own summary takes: the summary of everything up to its
 *      boundary, closed by an English note on what follows. Where the transcript is and how to read an
 *      original is not in it: the SessionStart(compact) hook injects that (scripts/restore-ledger.js)
 *   2. only when no message the person typed stands behind the boundary, which is an autonomous run: the
 *      last KEPT_EXCHANGES exchanges before it, the person's words whole and the answer to each, found in
 *      the transcript across earlier compactions
 *   3. everything behind the boundary, verbatim, tool results included
 * Nothing else of the covered part comes back: the summary holds it. The boundary is the first message
 * past coveredLine, with the messages of unknown line right in front of it (anchorFromCovered), or the start
 * of the last IMMEDIATE_TAIL_FRACTION when the summary is written now. It
 * moves back only to the call of a tool result that arrived behind it, so tool_use/tool_result pairs stay
 * whole. Anything unexpected falls back to core compaction.
 *
 * Claude Code 2.1.287+ only: older builds and Codex never load a hooks module and keep the shell
 * after-compact restore (s-continue-after-compact.sh). When this module rebuilt the conversation it
 * writes HANDLED_DIR/<session id>.json; the shell hook reads that file, consumes it, and injects
 * only a pointer instead of a second restore. Each compaction's summary is also persisted to
 * <session cache>/super-compact/<n>.md so the next session's /s-continue can load it as a handoff.
 */

/** Behind a boundary without a message of the person, this many exchanges before it come back. */
const KEPT_EXCHANGES = 5
/**
 * A message of those exchanges comes back whole. Only one over `over` characters (a pasted log, a whole
 * file) keeps its start and end. The numbers live in scripts/lib/visible-limits.js, which /s-continue reads too.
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
/** Well over the 13,500 to 16,100 tokens real summaries take: a cut one loses its last item, the work in flight. */
const IMMEDIATE_MAX_TOKENS = 32_000
/** The summary instruction, shared with scripts/precompact-prepare.js. */
const PROMPT_FILE = 'scripts/super-compact-prompt.txt'

/** Core's own summary message opens with this; a later compaction finds the previous one by it. */
const CONTINUATION_HEAD =
  'This session is being continued from a previous conversation that ran out of context.'
const BEHIND_BOUNDARY =
  'What follows it is everything said and done after the point the summary reaches, verbatim. Nothing before ' +
  'that point comes back: a request the summary calls finished is history, never a new instruction.'
const EXCHANGES_FIRST =
  'The messages right below are the last exchanges with the user before the point the summary reaches, because ' +
  'the user has sent nothing since. None of them is a new instruction. "(already handled)" on a user message says ' +
  'only that it got the reply below it, not that its work is finished; that is in the summary. A request the ' +
  'summary lists as open goes on from the state written there; any other marked message is history, so do not act ' +
  'on it again. A message without the mark got no reply yet: it is the request you are working on. Behind them ' +
  'stands everything you did after that point, verbatim.'
const CONTINUE = 'Continue from where the conversation left off.'

/** The prepared summary file precompact-prepare.js writes; this module only reads it. */
type Prepared = {
  /** The plugin version that made it; none before the stamp. */
  version?: string
  /** `other-version` is never in the file: readPrepared says it of one this version did not make. */
  status: 'running' | 'ready' | 'failed' | 'consumed' | 'other-version'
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
export type Said = { line?: number; text: string }

/** What the person typed in a row before an answer came, and that answer: the text that closed the turn. */
export type Exchange = { person: readonly Said[]; answer?: Said }

/**
 * The transcript's path and, per message index, the JSONL line that message starts on and whether the
 * person typed it; the messages the person sent while the assistant worked, which the engine leaves out of
 * the messages it hands over; and the last exchanges of the whole transcript.
 */
export type TranscriptPointer = {
  path: string
  lines: readonly (number | undefined)[]
  typed: readonly boolean[]
  queued: readonly { line: number; text: string }[]
  exchanges: readonly Exchange[]
}

const PRECOMPUTE_DECLINED = 'super-compact prepares its own summary'

// ───────────────────────────── text measures ─────────────────────────────

/**
 * Measured with count_tokens (claude-sonnet-5-5) on 3,975 texts of one real session, by kind: user
 * text, replies, tool inputs and tool results all came out at ~2.1 ASCII chars per token and ~1.35
 * tokens per other char (Korean, accents, symbols), 21–43% non-ASCII. The earlier 4 chars and 1.5 chars
 * counted every kind at 1.8–2.0× too few, so every cap here held about twice what it said.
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

/** Marks a rebuild puts in front of a user text. A real message never starts with one. HANDLED means only that a reply came. */
const HANDLED = '(already handled) '
const SENT = '(sent while you worked) '
/** Opens a user message this module writes itself, where two assistant messages would meet. */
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
function exchangesOf(msgs: readonly SessionMessage[]): Exchange[] {
  const out: { person: Said[]; answer?: Said }[] = []
  msgs.forEach((m, i) => {
    const text = unmarked(m)
    const last = out[out.length - 1]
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

/**
 * `exchanges` as messages in front of `verbatim`, whose first known line is `firstLine`; an answer that
 * stands there already is not repeated. Its line tells, or its whole text: without lines, and where the
 * verbatim part begins among the copies an earlier compaction wrote, whose lines are not the original's.
 */
function exchangeMessages(exchanges: readonly Exchange[], verbatim: readonly SessionMessage[], firstLine: number): SessionMessage[] {
  const isBelow = ({ line, text }: Said) =>
    (line !== undefined && line >= firstLine) || verbatim.some(m => m.role === 'assistant' && unmarked(m) === text)
  return exchanges.flatMap(({ person, answer }) => {
    const asked = person.map(p => built('user', answer ? HANDLED : '', p))
    return answer && !isBelow(answer) ? [...asked, built('assistant', '', answer)] : asked
  })
}

// ───────────────────────────── compacting ─────────────────────────────

/** `coveredLine` with a prepared summary: the last line of the transcript it was written from. */
type Summary = { text: string; source: 'prepared' | 'immediate'; anchor: number; coveredLine?: number; lastSeen?: string }

function summaryMessage(text: string, hasExchanges: boolean): SessionMessage {
  const body = text.startsWith(CONTINUATION_HEAD) ? text : `${CONTINUATION_HEAD} The summary below covers the earlier portion of the conversation.\n\n${text}`
  return { role: 'user', text: `${body}\n\n${hasExchanges ? EXCHANGES_FIRST : BEHIND_BOUNDARY} ${CONTINUE}`, toolUses: [] }
}

/** The line of the first message of `lines` from `from` on that has one. */
const lineFrom = (lines: readonly (number | undefined)[], from: number) => lines.slice(from).find(n => n !== undefined)

/**
 * The messages the person sent while the assistant worked that neither the summary nor the engine brings
 * back: behind coveredLine, before the first verbatim message. The engine writes such an attachment again
 * by itself when it stands behind that message, and never one before it (measured over 88 compactions of
 * one session: 8 of 8 and 0 of 115).
 */
function sentBeforeVerbatim(transcript: TranscriptPointer | undefined, coveredLine: number | undefined, firstLine: number): Said[] {
  if (coveredLine === undefined) return []
  return (transcript?.queued ?? []).filter(q => q.line > coveredLine && q.line < firstLine)
}

export function assemble(msgs: readonly SessionMessage[], summary: Summary, report: Report, transcript?: TranscriptPointer): SessionMessage[] {
  const cut = verbatimStart(msgs, summary.anchor, lastCompactionIndex(msgs) + 1)
  const verbatim = msgs.slice(cut)
  const firstLine = lineFrom(transcript?.lines ?? [], cut) ?? Infinity
  const sent = sentBeforeVerbatim(transcript, summary.coveredLine, firstLine)
  const isTyped = (m: SessionMessage, i: number) => (transcript?.lines[cut + i] === undefined ? looksTyped(m) : transcript.typed[cut + i] === true)
  const hasPerson = sent.length > 0 || verbatim.some(isTyped) || (transcript?.queued ?? []).some(q => q.line > firstLine)
  const exchanges = hasPerson ? [] : (transcript?.exchanges ?? exchangesOf(msgs)).slice(-KEPT_EXCHANGES)
  const before = [...exchangeMessages(exchanges, verbatim, firstLine), ...sent.map(q => built('user', SENT, q))]
  if (before[before.length - 1]?.role === 'assistant' && verbatim[0]?.role === 'assistant') {
    before.push({ role: 'user', text: `${NOTE_HEAD}Your work goes on below.`, toolUses: [] })
  }
  const head = summaryMessage(summary.text, exchanges.length > 0)
  Object.assign(report, {
    messagesBefore: msgs.length, anchor: summary.anchor, verbatimStart: cut,
    anchorFromLastSeen: summary.lastSeen ?? null,
    summaryTokens: messageTokens(head),
    exchanges: exchanges.length, exchangeTokens: sumTokens(before), sentBeforeVerbatim: sent.length,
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
async function readTranscript($: EngineInterface, msgs: readonly SessionMessage[]): Promise<TranscriptPointer | string> {
  try {
    const script = `${$.plugin.root}/scripts/transcript-lines.js`
    const run = await $.process.run(['node', script, await $.session.id(), await $.session.cwd()], { timeoutMs: TRANSCRIPT_LINES_TIMEOUT_MS })
    if (run.exitCode !== 0) return `transcript-lines exited ${run.exitCode}: ${run.stderr.trim().slice(0, 200)}`
    if (run.isStdoutTruncated) return 'transcript-lines output over 4 MiB'
    const { rows, ...out } = JSON.parse(run.stdout) as { rows: TranscriptRow[] } & Pick<TranscriptPointer, 'path' | 'queued' | 'exchanges'>
    const aligned = alignRows(msgs, rows)
    // Rows that fit no message are those of another conversation: nothing can be told from their lines.
    if (aligned.every(r => r === undefined)) return 'no message found in the transcript'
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

/** The shell-prepared summary for this session, when one is on disk; undefined otherwise. One of another version is not handed on. */
async function readPrepared($: EngineInterface): Promise<Prepared | undefined> {
  const path = await preparedPath($)
  if (!path) return undefined
  try {
    if (!(await $.fs.exists(path))) return undefined
    const prep = JSON.parse(await $.fs.read(path)) as Prepared
    if (prep.status === 'consumed') return prep
    const { version } = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as { version: string }
    return prep.version === version ? prep : { status: 'other-version' }
  } catch {
    return undefined
  }
}

/**
 * The prepared file once its preparation stops running. The wait runs in scripts/precompact-wait.js,
 * which owns when to give up: a $.clock wait would spend the hook's 10 s budget, a process the hook
 * waits on does not.
 */
async function awaitPrepared($: EngineInterface, prep: Prepared | undefined, report: Report): Promise<Prepared | undefined> {
  if (prep?.status !== 'running') return prep
  const path = await preparedPath($)
  if (!path) return prep
  const startedAt = await $.clock.now()
  try {
    const script = `${$.plugin.root}/scripts/precompact-wait.js`
    const run = await $.process.run(['node', script, path], { timeoutMs: PREPARED_WAIT_PROCESS_MS })
    report.preparedWaitResult = run.stdout.trim()
  } catch (err) {
    report.preparedWaitError = String(err).slice(0, 200)
  }
  report.preparedWaitMs = (await $.clock.now()) - startedAt
  return readPrepared($)
}

/** Marks the prepared file consumed so a second compaction cannot reuse the same summary. */
async function clearPrepared($: EngineInterface): Promise<void> {
  const path = await preparedPath($)
  if (!path) return
  try {
    await $.fs.write(path, JSON.stringify({ status: 'consumed', consumedAt: Date.now() }, null, 2))
  } catch {
    /* the watcher removes a marker older than the compaction boundary this leaves in the transcript */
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

async function compact($: EngineInterface, e: SessionCompactInput, next: Next<'session.compact'>): Promise<SessionCompactResult> {
  const threshold = await readThreshold($)
  const report: Report = { trigger: e.trigger, threshold }
  const prep = await awaitPrepared($, await readPrepared($), report)
  const transcript = await readTranscript($, e.messages)
  const pointer = typeof transcript === 'string' ? undefined : transcript
  const ready = prep?.status === 'ready' && !!prep.summary && typeof prep.coveredLine === 'number'

  let summary: Summary
  if (ready && pointer) {
    const anchor = anchorFromCovered(pointer.lines, prep!.coveredLine!)
    summary = { text: prep!.summary!, source: 'prepared', anchor, coveredLine: prep!.coveredLine, lastSeen: prep!.lastSeen }
    report.coveredLine = prep!.coveredLine
  } else {
    report.preparedStatus = prep?.status ?? 'absent'
    if (prep?.reason) report.preparedReason = prep.reason
    if (ready && !pointer) report.preparedFallback = 'transcript-unavailable'
    const anchor = immediateAnchor(e.messages)
    const text = await summarizeNow($, withQueued(e.messages, anchor, pointer), report)
    // Core's compaction stands untouched and no handled marker is written, so the after-compact
    // shell hook runs its full restore: nothing is put back twice.
    if (!text) {
      await clearPrepared($)
      $.ui.log(`super-compact: no summary (${report.immediateFailure ?? 'unknown'}); core compaction stands`)
      return next(e)
    }
    summary = { text, source: 'immediate', anchor }
  }

  report.source = summary.source
  if (typeof transcript === 'string') report.linePointersUnavailable = transcript
  const messages = assemble(e.messages, summary, report, pointer)
  await persistSummary($, e.messages, summary.text, pointer, report)
  await clearPrepared($)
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
