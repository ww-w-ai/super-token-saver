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
 * than the summary. This module only READS that file at compaction; it never forks (an older design
 * forked here too, which double-forked once the shell trigger landed). A compaction that arrives while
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
 * When compaction runs, the conversation becomes, oldest first:
 *   1. one user message in the shape core's own summary takes: everything before the last
 *      compaction (section A of the prepared summary), plus the context the dialogue cannot give
 *      (section B): what the tool traffic and the agents' messages held; it closes with an English
 *      note on the order of what follows. How to read an original from its [L{n}] is not in it: the
 *      SessionStart(compact) hook injects that (scripts/restore-ledger.js, HANDLED_HEAD)
 *   2. the dialogue: what the person saw, whole, as user/assistant messages, each text prefixed
 *      `[L{n}]`, n being its line in the transcript JSONL. That is the person's messages, those sent
 *      while the assistant worked included, and every text of the assistant, a line before a tool call
 *      as well as a report. Only a message over TOO_LONG is cut. A teammate or subagent message and a
 *      row the person never saw keep their first START_CHARS; idle notifications are left out.
 *      Earlier spans come back the same way while DIALOGUE_ROOM lasts; then the oldest messages keep
 *      only their start, and older ones are left out, which the summary message says
 *   3. the live turn: from the first message newer than coveredLine (the anchor), walked back
 *      to the human turn that opened it or, with none, up to WALK_BACK_STEPS steps to an
 *      explanatory assistant message; the last two full exchanges are always inside it. When its tool
 *      traffic is over LONG_TURN_CAP it keeps its opening message and, up to the anchor, the texts the
 *      person saw with the count of tool steps between them; from the anchor on it is verbatim.
 * The covered part is read into pieces (coveredPieces) and written from them, and a message an earlier
 * rebuild wrote reads back into the same pieces, so any number of compactions gives the same text.
 * Every cut lands on a step boundary, so tool_use/tool_result pairs stay whole. Anything unexpected
 * falls back to core compaction.
 *
 * Claude Code 2.1.287+ only: older builds and Codex never load a hooks module and keep the shell
 * after-compact restore (s-continue-after-compact.sh). When this module rebuilt the conversation it
 * writes HANDLED_DIR/<session id>.json; the shell hook reads that file, consumes it, and injects
 * only a pointer instead of a second restore. Each compaction's summary is also persisted to
 * <session cache>/super-compact/<n>.md so the next session's /s-continue can load it as a handoff.
 */

/** The tool traffic of the live turn is cut when longer than this: the smaller of `fraction` of the threshold and `tokens`. */
const LONG_TURN_CAP = { fraction: 0.08, tokens: 40_000 }
/**
 * What the person saw comes back whole: their messages and the assistant's texts to them. Only a
 * message over `over` characters (a pasted log, a whole file) keeps its start and end. START_CHARS is the
 * start kept of a teammate or subagent message, of a row the person never saw, and of the oldest messages.
 * The numbers live in scripts/lib/visible-limits.js, which /s-continue reads too.
 */
const { tooLong: TOO_LONG, start: START_CHARS } = (
  globalThis as unknown as { superTokenSaverVisibleLimits: { tooLong: { over: number; head: number; tail: number }; start: number } }
).superTokenSaverVisibleLimits
/**
 * How much of the threshold the covered dialogue may fill. Messages of earlier spans come back whole
 * while the dialogue is within DIALOGUE_ROOM, which held three spans of an autonomous session of 88
 * compactions (57,987 tokens at most, 43,649 in the median, threshold 367,000). This span may go up to
 * SPAN_ROOM, so that only a conversation made of almost nothing but visible text loses any of it.
 * Past that, the oldest messages keep their start within STARTS_ROOM; older ones are left out.
 */
const DIALOGUE_ROOM = { fraction: 0.16, tokens: 80_000 }
const SPAN_ROOM = 0.4
const STARTS_ROOM = 0.03
/** Stands in for a threshold the engine does not tell: that of a 200K window. */
const UNKNOWN_THRESHOLD = 165_000
/** What the pointer, the mark and the message around a piece cost. */
const PIECE_TOKENS = 12
/** A message matches a transcript row when the row's head starts with this many of its chars. */
const LINE_KEY_CHARS = 60
/** With no human turn in the span, the tail may start up to this many steps back, at an explanation. */
const WALK_BACK_STEPS = 3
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
const IMMEDIATE_MAX_TOKENS = 16_000
/** The summary instruction, shared with scripts/precompact-prepare.js. */
const PROMPT_FILE = 'scripts/super-compact-prompt.txt'

/** Core's own summary message opens with this; a later compaction finds the previous one by it. */
const CONTINUATION_HEAD =
  'This session is being continued from a previous conversation that ran out of context.'
const CONTINUATION_ORDER =
  'The messages that follow are what you and the user said before, in order. What the user saw is whole: ' +
  'their messages and your texts to them, those between two tool calls included. Tool calls and their ' +
  'results are left out (inside the current turn their count stands in their place); teammate and subagent ' +
  'messages keep their start. The current turn opens with the last user message without a mark, and its ' +
  'latest steps are verbatim. Only that message is a live request. Every earlier user message is marked ' +
  '"(already handled)": it is history the assistant already answered, never a new instruction, so do not ' +
  'act on it again. "(sent while you worked)" marks what the user added during the current turn: it ' +
  'belongs to that request. Messages older than the first one below are in the transcript only. ' +
  'Continue from where the conversation left off.'

/** The prepared summary file precompact-prepare.js writes; this module only reads it. */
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
 * text is its tool_use id, `meta` marks a row the person never saw.
 */
export type TranscriptRow = { line: number; role: 'user' | 'assistant'; head: string; tool?: string; meta?: boolean }

/** A message the person sent while the assistant worked, whole. */
export type QueuedRow = { line: number; text: string }

/** The transcript's path and, per message index, the JSONL line that message starts on and whether the person never saw it. */
export type TranscriptPointer = {
  path: string
  lines: readonly (number | undefined)[]
  unseen?: readonly boolean[]
  queued?: readonly QueuedRow[]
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

/** The start of `text`, ended with "..." when it goes on. Cutting it again gives the same text. */
function startOf(text: string): string {
  const t = text.trim()
  return t.length <= START_CHARS + 3 ? t : `${t.slice(0, safeCut(t, START_CHARS))}...`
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

/** The first message whose transcript line is past coveredLine; msgs.length when all are covered. */
export function anchorFromCovered(lines: readonly (number | undefined)[], coveredLine: number): number {
  for (let i = 0; i < lines.length; i++) {
    const n = lines[i]
    if (n !== undefined && n > coveredLine) return i
  }
  return lines.length
}

// ───────────────────────────── message kinds ─────────────────────────────

/**
 * A teammate report, a message of another session or a subagent's completion notice opens its record. A
 * message of the person that only mentions such a tag, or the word, is theirs and stays whole.
 */
const MACHINE_RE = /^\s*(?:(?:Another Claude session sent a message:\s*)?<(?:teammate-message|cross-session-message)\b|<task-notification>)/
const IDLE_RE = /^\s*\{[^\n]*"idle_notification"/

/** Marks a rebuild puts in front of a user text. A real message never starts with one. */
const HANDLED = '(already handled) '
const SENT = '(sent while you worked) '
/** Opens a user message this module writes itself, where two assistant messages would meet. */
const NOTE_HEAD = '(compaction note, not a message of the user) '
/** Up to 3.9.7 the reply before the tail came back as a user message under this line. Can go once no session compacted by 3.9.7 is still open. */
const SEAM_HEAD_397 = '(your replies before the steps below, abbreviated)\n'
/** The count of left-out tool steps; up to 3.9.7 it also named a range of lines. */
const STEP_NOTE = /^…\[(\d+) tool steps? omitted[^\]]*\]…$/
const REBUILT_MARKS = /^(?:\[L\d+\] |\(already handled\) |\(sent while you worked\) )+/

const isStepNote = (m: SessionMessage) => STEP_NOTE.test(m.text) || m.text.startsWith(NOTE_HEAD)
/** A user message an earlier rebuild wrote for one the conversation already had. */
const isRebuiltUser = (m: SessionMessage) =>
  m.role === 'user' && (REBUILT_MARKS.test(m.text.trimStart()) || m.text.startsWith(SEAM_HEAD_397))
/** The same for the assistant's texts. Without a line pointer they carry no mark and read as ordinary replies, which they are: whole. */
const isRebuiltReply = (m: SessionMessage) =>
  m.role === 'assistant' && m.toolUses.length === 0 && (/^\[L\d+\] /.test(m.text) || /^…\[\d+ tool steps? omitted/.test(m.text))

const isToolResultOnly = (m: SessionMessage) => m.role === 'user' && (m.toolResults?.length ?? 0) > 0
/** A teammate report or a subagent completion notice: delegated work, which the person did not see as a message. */
const isMachineMessage = (m: SessionMessage) =>
  m.role === 'user' && !isToolResultOnly(m) && MACHINE_RE.test(m.text)
/** A waiting notification: dropped entirely. */
const isIdleNotification = (m: SessionMessage) => m.role === 'user' && IDLE_RE.test(m.text)
const isContinuationSummary = (m: SessionMessage) =>
  m.role === 'user' && m.text.trimStart().startsWith(CONTINUATION_HEAD)

/** A human turn as the conversation has it: not tool traffic, a machine message, idle, a summary, or anything a rebuild wrote. */
const isHumanTurnStart = (m: SessionMessage) =>
  m.role === 'user' &&
  !isToolResultOnly(m) &&
  m.text.trim() !== '' &&
  !isMachineMessage(m) &&
  !isIdleNotification(m) &&
  !isContinuationSummary(m) &&
  !isRebuiltUser(m) &&
  !isStepNote(m)

/** Where a cut may land: a human turn, or an assistant message (its results follow it). */
const isStepBoundary = (m: SessionMessage) => isHumanTurnStart(m) || m.role === 'assistant'

// ───────────────────────────── boundaries ─────────────────────────────

function lastCompactionIndex(msgs: readonly SessionMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (isContinuationSummary(msgs[i]!)) return i
  }
  return -1
}

/**
 * The first index past the dialogue an earlier rebuild put behind its summary, from `from` (the index
 * after that summary). The tail that rebuild kept follows it and begins with a real human turn, a tool
 * step or a compaction note. A reply without a mark belongs to the dialogue when a rebuilt user message
 * stands right before or somewhere after it.
 */
function earlierDialogueEnd(msgs: readonly SessionMessage[], from: number): number {
  let end = from
  for (let i = from; i < msgs.length; i++) {
    const m = msgs[i]!
    if (isRebuiltUser(m)) {
      end = i + 1
      if (m.text.startsWith(SEAM_HEAD_397)) break
    } else if (m.role === 'assistant' && m.toolUses.length === 0) {
      if (isRebuiltReply(m) || (i > from && isRebuiltUser(msgs[i - 1]!))) end = i + 1
    } else break
  }
  return end
}

/** This compaction's span: behind the last summary and the dialogue that rebuild left after it. */
function currentSpanStart(msgs: readonly SessionMessage[]): number {
  const summary = lastCompactionIndex(msgs)
  return summary < 0 ? 0 : earlierDialogueEnd(msgs, summary + 1)
}

/** The start of the last two full exchanges (or the one, or `fallback` when none). */
function lastTwoExchangesStart(msgs: readonly SessionMessage[], fallback: number): number {
  let found = -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (!isHumanTurnStart(msgs[i]!)) continue
    if (found >= 0) return i
    found = i
  }
  return found >= 0 ? found : fallback
}

/** The start of the human turn holding the anchor, within the span; -1 when none starts there. */
function humanTurnAt(msgs: readonly SessionMessage[], spanStart: number, anchor: number): number {
  for (let i = Math.min(anchor, msgs.length - 1); i >= spanStart; i--) if (isHumanTurnStart(msgs[i]!)) return i
  return -1
}

function stepStartFrom(msgs: readonly SessionMessage[], from: number): number {
  let i = from
  while (i < msgs.length && !isStepBoundary(msgs[i]!)) i++
  return i
}

/**
 * With no human turn in the span, the tail starts here: up to WALK_BACK_STEPS step boundaries back
 * from `from`, at the nearest assistant message that carries explanatory text; `from` when none.
 */
function walkBackToExplanation(msgs: readonly SessionMessage[], from: number, floor: number): number {
  let steps = 0
  for (let i = from - 1; i >= floor && steps < WALK_BACK_STEPS; i--) {
    if (!isStepBoundary(msgs[i]!)) continue
    steps++
    if (msgs[i]!.role === 'assistant' && msgs[i]!.text.trim() !== '') return i
  }
  return from
}

/**
 * Where the live turn starts and where its verbatim part starts. Everything before `cut` is read into
 * pieces; everything from it on goes back as the engine's own messages.
 */
type Tail = { start: number; cut: number }

/**
 * `turnAnchor` picks the turn: the human turn that holds it. `cutAnchor` (coveredLine) is where a turn
 * is cut whose tool traffic is over `toolCap`, or which is over `spanCap` as a whole: its opening
 * message and the texts the person saw stay, its covered tool steps are counted, and every step from
 * cutAnchor on is verbatim. With no human turn in the span, the steps from the anchor on, started at an
 * explanatory message up to WALK_BACK_STEPS steps back.
 */
function findTail(msgs: readonly SessionMessage[], spanStart: number, turnAnchor: number, cutAnchor: number, toolCap: number, spanCap: number, report: Report): Tail {
  Object.assign(report, { longTurnCompressed: false, tailWalkedBack: 0 })
  const start = humanTurnAt(msgs, spanStart, turnAnchor)
  if (start < 0) {
    const natural = stepStartFrom(msgs, Math.max(turnAnchor, spanStart))
    const walked = walkBackToExplanation(msgs, natural, spanStart)
    report.tailWalkedBack = natural - walked
    return { start: walked, cut: walked }
  }
  let all = 0
  let seen = 0
  for (let i = start; i < msgs.length; i++) {
    const m = msgs[i]!
    all += messageTokens(m)
    if (m.role === 'assistant' || isHumanTurnStart(m)) seen += estimateTokens(m.text)
  }
  const cut = stepStartFrom(msgs, Math.max(cutAnchor, start + 1))
  if ((all - seen <= toolCap && all <= spanCap) || cut === start + 1) return { start, cut: start }
  report.longTurnCompressed = true
  return { start, cut }
}

// ───────────────────────────── the covered conversation, in pieces ─────────────────────────────

/**
 * One thing the covered part of the conversation holds:
 *   said     what the person saw as a message: their own words, or a text of the assistant
 *   machine  a teammate or subagent message, or a row the person never saw (a skill body)
 *   steps    tool steps left out, as a count
 *   turn     a user message of the live turn, handed back as the engine's own
 * `index` is the message it comes from. A rebuilt message holds several pieces.
 */
type Piece = {
  kind: 'said' | 'machine' | 'steps' | 'turn'
  index: number
  role: 'user' | 'assistant'
  text: string
  line?: number
  /** Sent by the person while the assistant worked: it opens no turn. */
  queued?: boolean
  steps?: number
  message?: SessionMessage
}

const kindOf = (role: Piece['role'], text: string): Piece['kind'] =>
  role === 'user' && MACHINE_RE.test(text) ? 'machine' : 'said'

/**
 * The pieces of a message an earlier rebuild wrote, each with the line of its original. 3.x builds
 * before 3.9 stacked one pointer per compaction; the last of such a chain is the original's.
 */
function rebuiltPieces(m: SessionMessage, index: number): Piece[] {
  const seam = m.text.startsWith(SEAM_HEAD_397)
  const role = seam ? 'assistant' : m.role
  const text = seam ? m.text.slice(SEAM_HEAD_397.length) : m.text.trimStart()
  const between = role === 'user' ? /\n\n(?=(?:\[L\d+\] )*\((?:already handled|sent while you worked)\) )/ : /\n\n(?=\[L\d+\] |…\[\d+ tool steps? omitted\]…)/
  return text.split(between).map(part => {
    const note = role === 'assistant' ? part.match(STEP_NOTE) : null
    if (note) return { kind: 'steps', index, role, text: '', steps: Number(note[1]) }
    const marks = part.match(REBUILT_MARKS)?.[0] ?? ''
    const line = [...marks.matchAll(/\[L(\d+)\]/g)].pop()?.[1]
    const body = part.slice(marks.length)
    return { kind: kindOf(role, body), index, role, text: body, line: line === undefined ? undefined : Number(line), queued: marks.includes(SENT) }
  })
}

/** The pieces of one message, in order: its text, then its tool step (`first` of a run of tool messages). */
function piecesOf(m: SessionMessage, index: number, line: number | undefined, unseen: boolean, inTail: boolean, first: boolean): Piece[] {
  if (isToolResultOnly(m)) {
    // Words the person typed while a tool ran can share its result's row; the transcript row proves they are theirs.
    const typed = m.text.trim() !== '' && line !== undefined && !unseen
    return typed ? [{ kind: 'said', index, role: 'user', text: m.text, line, queued: true }] : []
  }
  if (isIdleNotification(m) || isContinuationSummary(m)) return []
  if (isStepNote(m)) {
    const note = m.text.replace(NOTE_HEAD, '').match(STEP_NOTE)
    return note ? [{ kind: 'steps', index, role: 'assistant', text: '', steps: Number(note[1]) }] : []
  }
  if (isRebuiltUser(m) || isRebuiltReply(m)) return rebuiltPieces(m, index)
  if (inTail && isHumanTurnStart(m) && !unseen) return [{ kind: 'turn', index, role: 'user', text: m.text, message: m }]
  const out: Piece[] = []
  if (m.text.trim() !== '') out.push({ kind: unseen ? 'machine' : kindOf(m.role, m.text), index, role: m.role, text: m.text, line })
  if (m.toolUses.length > 0 && first) out.push({ kind: 'steps', index, role: 'assistant', text: '', steps: 1 })
  return out
}

/**
 * Per message index, the messages the person sent while the assistant worked that stand before it. The
 * transcript has them as attachments and the engine leaves them out of the messages it hands over, so a
 * rebuild that did not put them back lost every one. They never stand between a tool call and its result.
 * The engine writes an attachment again by itself when it stands after the first message kept verbatim,
 * and never one before it (measured over 88 compactions of one session: 8 of 8 and 0 of 115), so
 * coveredPieces takes only those before the cut and none stands twice.
 */
function queuedByIndex(msgs: readonly SessionMessage[], transcript: TranscriptPointer | undefined): Map<number, Piece[]> {
  const out = new Map<number, Piece[]>()
  let i = 0
  for (const q of transcript?.queued ?? []) {
    while (i < msgs.length && (transcript!.lines[i] ?? 0) <= q.line) i++
    let at = i
    while (at > 0 && at < msgs.length && (isToolResultOnly(msgs[at]!) || msgs[at - 1]!.toolUses.length > 0)) at++
    const piece: Piece = { kind: 'said', index: at, role: 'user', text: q.text, line: q.line, queued: true }
    out.set(at, [...(out.get(at) ?? []), piece])
  }
  return out
}

/** Everything before `tail.cut`, oldest first. Tool steps are counted inside the live turn only. */
function coveredPieces(msgs: readonly SessionMessage[], tail: Tail, transcript: TranscriptPointer | undefined): Piece[] {
  const queued = queuedByIndex(msgs, transcript)
  const out: Piece[] = []
  for (let i = 0; i <= tail.cut; i++) {
    // At the cut itself only what the person sent before it: from there on the engine keeps its own.
    const mine = queued.get(i) ?? []
    const own = i < tail.cut ? piecesOf(msgs[i]!, i, transcript?.lines[i], transcript?.unseen?.[i] ?? false, i >= tail.start, !(msgs[i - 1]?.role === 'assistant' && msgs[i - 1]!.toolUses.length > 0)) : []
    for (const p of [...mine, ...own]) {
      const last = out[out.length - 1]
      if (p.kind === 'steps' && p.index < tail.start) continue
      if (p.kind === 'steps' && last?.kind === 'steps') out[out.length - 1] = { ...last, steps: last.steps! + p.steps! }
      else out.push(p)
    }
  }
  return out
}

type Room = { span: number; dialogue: number; starts: number }

/**
 * The pieces that fit, newest first: whole while there is room, then only the start of what was said,
 * then nothing. This span may fill `span` tokens, earlier ones `dialogue` in all, so an earlier span
 * always gives way before this one. The live turn's own messages always stay.
 */
function fit(pieces: readonly Piece[], spanStart: number, room: Room, report: Report): Piece[] {
  const out: Piece[] = []
  let used = 0
  let starts = 0
  let stage: 'whole' | 'starts' | 'none' = 'whole'
  let cutToStart = 0
  let leftOut = 0
  for (let i = pieces.length - 1; i >= 0; i--) {
    const p = pieces[i]!
    if (p.kind === 'turn' || p.kind === 'steps') {
      out.push(p)
      continue
    }
    const text = p.kind === 'machine' ? startOf(p.text) : guard(p.text)
    const cost = estimateTokens(text) + PIECE_TOKENS
    if (stage === 'whole' && used + cost > (p.index >= spanStart ? room.span : room.dialogue)) stage = 'starts'
    if (stage === 'whole') {
      used += cost
      out.push({ ...p, text })
      continue
    }
    const start = startOf(text)
    const startCost = estimateTokens(start) + PIECE_TOKENS
    if (stage === 'starts' && starts + startCost > room.starts) stage = 'none'
    if (stage === 'none' || p.kind === 'machine') {
      leftOut++
      continue
    }
    starts += startCost
    if (start !== text) cutToStart++
    out.push({ ...p, text: start })
  }
  Object.assign(report, { messagesCutToStart: cutToStart, messagesLeftOut: leftOut, tooLongCut: pieces.filter(p => p.kind === 'said' && p.text.trim().length > TOO_LONG.over).length })
  return out.reverse()
}

const stepNote = (steps: number) => `…[${steps} tool ${steps === 1 ? 'step' : 'steps'} omitted]…`

function pieceMessage(p: Piece, turnStart: number): SessionMessage {
  if (p.message) return p.message
  if (p.kind === 'steps') return { role: 'assistant', text: stepNote(p.steps!), toolUses: [] }
  const mark = p.role === 'assistant' ? '' : p.queued && p.index >= turnStart ? SENT : HANDLED
  return { role: p.role, text: (p.line === undefined ? '' : `[L${p.line}] `) + mark + p.text, toolUses: [] }
}

/** Consecutive built messages of one role joined, so the built part alternates as a transcript does. */
function mergeRuns(msgs: readonly SessionMessage[]): SessionMessage[] {
  const out: SessionMessage[] = []
  for (const m of msgs) {
    const last = out[out.length - 1]
    if (last && last.role === m.role && !last.handle && !m.handle) out[out.length - 1] = { ...last, text: `${last.text}\n\n${m.text}` }
    else out.push(m)
  }
  return out
}

/**
 * The covered pieces as messages in front of `next`, the first verbatim one; `turnStart` is where the
 * current turn opens. Where two assistant
 * messages would meet, a user message stands between them that says it is not the user's: the count of
 * the last left-out steps, or that the work goes on.
 */
function coveredMessages(pieces: readonly Piece[], turnStart: number, next: SessionMessage | undefined): SessionMessage[] {
  const last = pieces[pieces.length - 1]
  if (next?.role !== 'assistant' || last?.role !== 'assistant') return mergeRuns(pieces.map(p => pieceMessage(p, turnStart)))
  const note = last.kind === 'steps' ? stepNote(last.steps!) : 'Your work goes on below.'
  const before = last.kind === 'steps' ? pieces.slice(0, -1) : pieces
  return [...mergeRuns(before.map(p => pieceMessage(p, turnStart))), { role: 'user', text: NOTE_HEAD + note, toolUses: [] }]
}

// ───────────────────────────── compacting ─────────────────────────────

type Summary = { text: string; source: 'prepared' | 'immediate'; anchor: number; lastSeen?: string }

/** How to read an original from its [L{n}] is injected by the SessionStart(compact) hook, not written here. */
function summaryMessage(text: string, report: Report): SessionMessage {
  const body = text.startsWith(CONTINUATION_HEAD) ? text : `${CONTINUATION_HEAD} The summary below covers the earlier portion of the conversation.\n\n${text}`
  const cut = Number(report.messagesCutToStart)
  const out = Number(report.messagesLeftOut)
  const room = cut + out > 0 ? ` To free room, ${cut} of the oldest messages below keep only their start and ${out} older ones are left out; their originals are in the transcript.` : ''
  return { role: 'user', text: `${body}\n\n${CONTINUATION_ORDER}${room}`, toolUses: [] }
}

export function assemble(
  msgs: readonly SessionMessage[],
  summary: Summary,
  threshold: number,
  report: Report,
  transcript?: TranscriptPointer,
): SessionMessage[] {
  const spanStart = currentSpanStart(msgs)
  const anchor = Math.max(summary.anchor, spanStart)
  const base = threshold > 0 ? threshold : UNKNOWN_THRESHOLD
  const toolCap = Math.min(Math.floor(LONG_TURN_CAP.fraction * base), LONG_TURN_CAP.tokens)
  const room: Room = {
    span: Math.floor(SPAN_ROOM * base),
    dialogue: Math.min(Math.floor(DIALOGUE_ROOM.fraction * base), DIALOGUE_ROOM.tokens),
    starts: Math.floor(STARTS_ROOM * base),
  }
  // The last two full exchanges are always in the live part, even when coveredLine lands after them;
  // the LONG_TURN_CAP cut still uses coveredLine so a giant turn is never kept whole.
  const anchorForTail = Math.max(spanStart, Math.min(anchor, lastTwoExchangesStart(msgs, anchor)))
  const tail = findTail(msgs, spanStart, anchorForTail, anchor, toolCap, room.span, report)
  const pieces = fit(coveredPieces(msgs, tail, transcript), spanStart, room, report)
  const verbatim = msgs.slice(tail.cut)
  const turnStart = humanTurnAt(msgs, tail.start, msgs.length - 1)
  const covered = coveredMessages(pieces, turnStart < 0 ? tail.start : turnStart, verbatim[0])
  const head = summaryMessage(summary.text, report)
  const said = pieces.filter(p => p.kind === 'said' || p.kind === 'machine')
  Object.assign(report, {
    messagesBefore: msgs.length, spanStart, anchor, anchorForTail, tailStart: tail.start, tailCut: tail.cut,
    anchorFromLastSeen: summary.lastSeen ?? null,
    summaryTokens: messageTokens(head),
    dialogueMessages: covered.length, dialogueTokens: sumTokens(covered), dialogueRoom: room.dialogue,
    dialogueHumanTurns: said.filter(p => p.role === 'user' && p.kind === 'said' && !p.queued).length,
    queuedMessages: said.filter(p => p.queued).length,
    omittedSteps: pieces.reduce((n, p) => n + (p.steps ?? 0), 0),
    tailMessages: verbatim.length, tailTokens: sumTokens(verbatim), longTurnCap: toolCap,
    tailStartsAtHumanTurn: tail.start < msgs.length ? isHumanTurnStart(msgs[tail.start]!) : null,
    lineMarkersAssigned: said.filter(p => p.line !== undefined).length, lineMarkersTotal: said.length,
    transcriptPath: transcript?.path ?? null,
  })
  return [head, ...covered, ...verbatim]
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
  while (i > 0 && i < msgs.length && !isStepBoundary(msgs[i]!)) i--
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

/** The summary without the instruction's closing LAST SEEN line, which only the prepared path reads. */
const stripLastSeen = (text: string) => text.trimEnd().replace(/(^|\n)LAST SEEN:(?![\s\S]*\nLAST SEEN:)[\s\S]{0,400}$/, '').trim()

/** Where a request is cut in two: the step boundary at or before the middle, never the first message. */
function splitPoint(msgs: readonly SessionMessage[]): number {
  let i = Math.floor(msgs.length / 2)
  while (i > 1 && !isStepBoundary(msgs[i]!)) i--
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
  if (r.isAnswered) return stripLastSeen(r.text) || undefined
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
    const out = JSON.parse(run.stdout) as { path: string; rows: TranscriptRow[]; queued: QueuedRow[] }
    const rows = alignRows(msgs, out.rows)
    return { path: out.path, lines: rows.map(r => r?.line), unseen: rows.map(r => r?.meta === true), queued: out.queued }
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

/** The shell-prepared summary for this session, when one is on disk; undefined otherwise. */
async function readPrepared($: EngineInterface): Promise<Prepared | undefined> {
  const path = await preparedPath($)
  if (!path) return undefined
  try {
    if (!(await $.fs.exists(path))) return undefined
    return JSON.parse(await $.fs.read(path)) as Prepared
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
  $.ui.log(`super-compact: ${report.source} summary, dialogue ${report.dialogueTokens ?? '?'} tok, tail ${report.tailTokens ?? '?'} tok (${path})`)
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
    summary = { text: prep!.summary!, source: 'prepared', anchor, lastSeen: prep!.lastSeen }
    report.coveredLine = prep!.coveredLine
  } else {
    report.preparedStatus = prep?.status ?? 'absent'
    if (prep?.reason) report.preparedReason = prep.reason
    if (ready && !pointer) report.preparedFallback = 'transcript-unavailable'
    const anchor = immediateAnchor(e.messages)
    const text = await summarizeNow($, e.messages.slice(0, anchor), report)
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
  const messages = assemble(e.messages, summary, threshold, report, pointer)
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
