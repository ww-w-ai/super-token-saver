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
import '../scripts/lib/compact-rules.js'

/**
 * Super compaction in Claude Code's own message shape.
 *
 * The summary is prepared by a shell fork, not by this module. precompact-watch.js (a PostToolUse /
 * Stop hook) measures the context and, the first time it comes near the auto-compact threshold (armPoint there),
 * starts precompact-prepare.js, which forks the session off its transcript on disk and writes
 *   <data>/.super-compact/<session id>.prepared.json  { status:"ready", summary, coveredLine }
 * coveredLine is the transcript's line count when the fork began: every JSONL line after it is newer
 * than the summary. The first reader claims a ready summary before processing it.
 * A live writer can defer an automatic switch while work advances and both windows have room.
 * Otherwise rebuild locally and let the next writer recover from the transcript. Only an explicit
 * compaction may request an immediate summary.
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

/** A message matches a transcript row when the row's head starts with this many of its chars. */
const LINE_KEY_CHARS = 60
const TRANSCRIPT_LINES_TIMEOUT_MS = 60_000
/** How long one immediate summary request may take before compaction falls back to core. */
const IMMEDIATE_TIMEOUT_MS = 5 * 60_000
/** A summary request refused as too long is split in two, at most this many levels deep. */
const IMMEDIATE_MAX_SPLITS = 3
/** Leave room for the last section, which describes work in progress. */
const IMMEDIATE_MAX_TOKENS = 32_000
/** The summary instruction, shared with scripts/precompact-prepare.js. */
const PROMPT_FILE = 'scripts/super-compact-prompt.txt'

/** A ready summary reaches this module only after the marker was consumed. */
type Prepared = {
  status: string
  generation?: string
  armedAt?: number
  attempts?: number
  retry?: boolean
  sid?: string
  host?: string
  transcript?: string
  summary?: string
  /** The transcript's line count when the fork began: the anchor is the first message past it. */
  coveredLine?: number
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
  partial?: boolean
  queueOverflow?: boolean
  source?: object
  previous?: { summary: string }
  prefixTokens?: number
  boundaryAt?: number
  bytesRead?: number
  lastActivityAt?: number
  boundaryLine?: number
  lineCount?: number
  lines: readonly (number | undefined)[]
  typed: readonly boolean[]
  queued: readonly Said[]
  exchanges: readonly Exchange[]
  backup?: readonly Exchange[]
  boundaries?: readonly number[]
}

const PRECOMPUTE_DECLINED = 'super-compact prepares its own summary'

/** `coveredLine` with a prepared summary: the last line of the transcript it was written from. */
type Summary = { text: string; source: 'prepared' | 'immediate' | 'none'; anchor: number; coveredLine?: number }

type Messages = readonly SessionMessage[]
type Lines = readonly (number | undefined)[]

/** scripts/lib/compact-rules.js: what stands after a compaction, the same for Claude Code and Codex. */
const rules = (
  globalThis as unknown as {
    superTokenSaverCompactRules: {
      CONTINUATION_HEAD: string
      SENT: string
      originalGuide(options: { path: string; lineCount?: number; sid: string }): string
      splitReply(text: string): string | undefined
      gapNote(pointer?: TranscriptPointer): string
      writerContext(pointer: TranscriptPointer | undefined, options: { host: 'claude'; sid: string }): string
      staleCoverage(pointer: TranscriptPointer, line: number): string | undefined
      anchorFromCovered(lines: Lines, coveredLine: number): number
      assemble(msgs: Messages, summary: Summary, report: Report, transcript?: TranscriptPointer): SessionMessage[]
      built(role: SessionMessage['role'], mark: string, said: Said): SessionMessage
      safeLimit(threshold: number): number
      estimateTokens(text: string): number
      immediateAnchor(msgs: Messages): number
      isToolResult(m: SessionMessage): boolean
      lineFrom(lines: Lines, from: number): number | undefined
      renderMessage(m: SessionMessage): string
      sumTokens(msgs: Messages): number
    }
  }
).superTokenSaverCompactRules
const { staleCoverage, CONTINUATION_HEAD, SENT, built, isToolResult, lineFrom, renderMessage, sumTokens } = rules
export const { anchorFromCovered, assemble, estimateTokens, immediateAnchor } = rules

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
 * The messages before `until`, with those the person sent while the assistant worked in their places: a
 * summary written now reads this, and the engine leaves them out of what it hands over.
 */
export function withQueued(msgs: readonly SessionMessage[], until: number, transcript: TranscriptPointer | undefined): SessionMessage[] {
  // Rows without positions go into the live continuation once. They cannot be placed in this prompt.
  const queued = transcript?.queued.filter((q): q is Said & { line: number } => q.line !== undefined) ?? []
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
/** The request: the conversation to summarize, then the shared instruction. */
export function summaryRequest(msgs: readonly SessionMessage[], instruction: string): string {
  const body = msgs.map(renderMessage).join('\n\n')
  return `<conversation>\n${body}\n</conversation>\n\nThe conversation above is the one to summarize.\n\n${instruction}`
}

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
    const summary = rules.splitReply(r.text)
    if (!summary) report.immediateCut = true
    return summary
  }
  report.immediateFailure = r.reason === 'api-error' ? `api-error ${r.status}` : 'model-refused'
  if (!isTooLong(r) || depth >= IMMEDIATE_MAX_SPLITS || msgs.length < 2) return undefined
  const mid = splitPoint(msgs)
  const older = await summarizeMessages(msgs.slice(0, mid), instruction, complete, report, depth + 1)
  if (!older) return undefined
  const carried: SessionMessage = { role: 'user', text: `${CONTINUATION_HEAD}\n\n${older}`, toolUses: [] }
  return summarizeMessages([carried, ...msgs.slice(mid)], instruction, complete, report, depth + 1)
}

/** Summarizes `msgs` now, on the session's own model; undefined when no summary came back. */
async function summarizeNow($: EngineInterface, msgs: readonly SessionMessage[], report: Report, extra?: string): Promise<string | undefined> {
  if (msgs.length === 0) {
    report.immediateFailure = 'nothing-before-tail'
    return undefined
  }
  const startedAt = await $.clock.now()
  try {
    const instruction = (await $.fs.read(`${$.plugin.root}/${PROMPT_FILE}`)).trimEnd()
    const model = await $.session.model()
    const complete: Complete = prompt =>
      $.model.complete({ model, prompt, maxTokens: IMMEDIATE_MAX_TOKENS, timeoutMs: IMMEDIATE_TIMEOUT_MS })
    return await summarizeMessages(msgs, extra ? instruction + '\n\n' + extra : instruction, complete, report)
  } catch {
    report.immediateFailure = 'model-error'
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
async function readTranscript($: EngineInterface, msgs: readonly SessionMessage[], coveredLine = 0, auto = false): Promise<TranscriptPointer | string> {
  try {
    const script = `${$.plugin.root}/scripts/transcript-lines.js`
    const run = await $.process.run(['node', script, await $.session.id(), await $.session.cwd(), String(coveredLine), '--fast'], { timeoutMs: auto ? 2500 : TRANSCRIPT_LINES_TIMEOUT_MS })
    if (run.exitCode !== 0) return 'transcript-process-error'
    if (run.isStdoutTruncated) return 'transcript-lines output over 4 MiB'
    const { rows, ...out } = JSON.parse(run.stdout) as { rows: TranscriptRow[] } & Omit<TranscriptPointer, 'lines' | 'typed'>
    const aligned = alignRows(msgs, rows)
    if (msgs.length && !aligned.some(Boolean)) out.partial = true
    return { ...out, lines: aligned.map(r => r?.line), typed: aligned.map(r => r?.typed === true) }
  } catch {
    return 'transcript-read-error'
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

/** The watcher has already seen attachments which the engine omits. Use its
 * dialogue as quotations only, never to authorize a claim or move a live cut. */
async function savedDialogue($: EngineInterface, sid: string, file: string, pointer?: TranscriptPointer): Promise<TranscriptPointer | undefined> {
  try {
    const path = dirname(file) + '/' + sid + '.dialogue.json'
    if (!await $.fs.exists(path)) return pointer
    const saved = JSON.parse(await $.fs.read(path))
    if (saved.sid !== sid || saved.cwd !== await $.session.cwd() || !saved.path ||
        (pointer && (saved.path !== pointer.path || (pointer.boundaryAt && pointer.boundaryAt !== saved.boundaryAt))) ||
        !Array.isArray(saved.exchanges)) return pointer
    const backup = saved.unnumbered ? saved.exchanges.map((x: Exchange) => {
      const quote = (s: Said) => ({ text: s.text, timestamp: s.timestamp,
        spansAgo: saved.boundaries?.filter((line: number) => line > s.line!).length ?? 0 })
      return { person: x.person.map(quote), answer: x.answer && quote(x.answer) }
    }) : saved.exchanges
    const cuts = saved.unnumbered ? {} : { boundaryLine: saved.boundaryLine, boundaries: saved.boundaries }
    return { path: saved.path, lines: [], typed: [], exchanges: [], queued: [], ...cuts, ...pointer, partial: true, backup }
  } catch { return pointer }
}

/** The same one-shot claim as the shell restore. No ready text crosses the process boundary twice. */
async function markerAction($: EngineInterface, path: string, ...args: string[]): Promise<Prepared> {
  try {
    const run = await $.process.run(['node', `${$.plugin.root}/scripts/precompact-wait.js`, path, ...args], { timeoutMs: 5000 })
    if (run.exitCode === 0 && !run.isStdoutTruncated) return JSON.parse(run.stdout)
  } catch { /* use the local continuation */ }
  return { status: 'claim-error' }
}

/** Persists this compaction's summary to <session cache>/super-compact/<n>.md for next session's /s-continue. */
async function persistSummary($: EngineInterface, summaryText: string, transcript: TranscriptPointer | undefined, report: Report): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home || !transcript?.path || !summaryText.trim()) {
    report.summaryPersisted = false
    return
  }
  const projectHash = basename(dirname(transcript.path))
  const sid = basename(transcript.path).replace(/\.jsonl$/, '')
  const folder = `${home}/${DATA_DIR}/${projectHash}/${sid}/super-compact`
  try {
    let n = 1
    while (await $.fs.exists(`${folder}/${n}.md`)) n++
    const path = `${folder}/${n}.md`
    const guide = rules.originalGuide({ path: transcript.path, lineCount: transcript.lineCount, sid })
    await $.fs.write(path, `${summaryText}\n\n${guide}\n`)
    report.summaryFile = path
  } catch {
    report.summaryPersisted = false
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
  await $.fs.write(path, JSON.stringify({ ...report, writtenAt: await $.clock.now() }, null, 2))
  $.ui.log(`super-compact: ${report.source} summary, exchanges ${report.exchangeTokens ?? '?'} tok, verbatim ${report.verbatimTokens ?? '?'} tok (${path})`)
  return path
}

type Decision = { sid: string; handle: unknown; refusals: number }
// A reactive retry may arrive as another "auto" on exactly the same message.
let deferred: Decision | undefined
const IDLE_MS = 45 * 60_000
const OUTPUT_AND_NEXT_INPUT = 128_000 + 64_000

function refusalReason(prep: Prepared, pointer: TranscriptPointer | undefined, sid: string) {
  if (prep.sid && prep.sid !== sid) return 'other-session'
  if (prep.host && prep.host !== 'claude') return 'other-host'
  if (prep.status !== 'ready' && prep.status !== 'running') return ['absent', 'dead', 'expired', 'failed', 'consumed', 'retired', 'other-version', 'busy', 'claim-error'].includes(prep.status) ? prep.status : 'invalid'
  if (!pointer) return 'transcript-unavailable'
  if (pointer.boundaryAt && prep.armedAt && prep.armedAt <= pointer.boundaryAt) return 'before-last-boundary'
  if (prep.transcript && prep.transcript !== pointer.path) return 'other-transcript'
  if (prep.status === 'running') return 'running'
  if (pointer.partial) return 'transcript-unavailable'
  if (!prep.summary?.trim() || !Number.isSafeInteger(prep.coveredLine)) return 'invalid'
  return staleCoverage(pointer, prep.coveredLine!)
}

/** Keep failures diagnosable after SessionStart consumes the handled file. No conversation text. */
async function remember($: EngineInterface, file: string | undefined, prep: Prepared, report: Report) {
  if (!file) return
  try {
    const path = file + '.mod-timings'
    const old = await $.fs.exists(path) ? JSON.parse(await $.fs.read(path)) : []
    const { refusals, bytesRead, claimMs, assembleMs, readMs, source, preparedFallback, decision } = report
    const generation = /^[a-f0-9-]{36}$/.test(prep.generation ?? '') ? prep.generation : undefined
    const entry = { at: await $.clock.now(), generation, refusals, bytesRead, claimMs, assembleMs, readMs, source, reason: preparedFallback ?? 'ready', decision }
    await $.fs.write(path, JSON.stringify([...old.slice(-31), entry]))
  } catch { /* diagnostic failures cannot switch the session to core */ }
}

async function compact($: EngineInterface, e: SessionCompactInput, next: Next<'session.compact'>): Promise<SessionCompactResult> {
  const sid = await $.session.id()
  const file = await preparedPath($)
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const start = await $.clock.now()
  const prep = file && await $.fs.exists(file) ? await markerAction($, file, '--claim', '', sid, 'claude') : { status: 'absent' }
  const claimed = await $.clock.now()
  const usage = context.breakdown
  const threshold = usage?.autoCompactThreshold ?? 0
  const transcript = await readTranscript($, e.messages, prep.coveredLine, e.trigger === 'auto')
  let pointer = typeof transcript === 'string' ? undefined : transcript
  if (file && e.trigger === 'auto' && (!pointer || pointer.partial)) pointer = await savedDialogue($, sid, file, pointer)
  const now = await $.clock.now()
  const previous = deferred?.sid === sid ? deferred : undefined
  const report: Report = { trigger: e.trigger, sid, threshold, claimMs: claimed - start, readMs: now - claimed,
    bytesRead: pointer?.bytesRead, refusals: previous?.refusals ?? 0, preparedStatus: prep.status }
  if (typeof transcript === 'string') report.linePointersUnavailable = transcript
  const reason = e.instructions?.trim() ? 'instructions' : refusalReason(prep, pointer, sid)
  report.preparedFallback = reason
  let summary: Summary | undefined
  if (!reason && pointer) {
    const anchor = anchorFromCovered(pointer.lines, prep.coveredLine!)
    summary = { text: prep.summary!, source: 'prepared', anchor, coveredLine: prep.coveredLine }
  } else if (e.trigger === 'auto') {
    const handle = e.messages.at(-1)?.handle
    const active = pointer?.lastActivityAt != null && now >= pointer.lastActivityAt && now - pointer.lastActivityAt < IDLE_MS
    const room = usage && [threshold, usage.totalTokens, usage.rawMaxTokens, context.window].every(Number.isSafeInteger) &&
      threshold > 0 && threshold <= usage.totalTokens && usage.totalTokens < usage.rawMaxTokens &&
      context.window - usage.totalTokens > OUTPUT_AND_NEXT_INPUT
    report.decision = !handle || previous?.handle === handle ? 'same-message' : !active ? 'idle' : !room ? 'no-room' : 'fallback'
    if (file && pointer?.path && !e.instructions?.trim() && handle && previous?.handle !== handle && active && room) {
      let running = reason === 'running'
      const retryable = ['dead', 'expired', 'failed', 'ready'].includes(prep.status) &&
        (prep.attempts ?? 1) < 2 && prep.generation && prep.retry !== false
      if (retryable) {
        const result = await markerAction($, file, '--retry', sid, pointer.path, await $.session.cwd(), prep.generation!, String(threshold))
        running = result.status === 'running'
      }
      if (running) {
        deferred = { sid, handle, refusals: (previous?.refusals ?? 0) + 1 }
        report.refusals = deferred.refusals
        report.decision = retryable ? 'retry' : 'defer'
        await remember($, file, prep, report)
        return { skip: 'Work continues while the summary finishes.' }
      }
    }
  } else {
    // Explicit compaction is the only path allowed to ask the session model synchronously.
    const anchor = immediateAnchor(e.messages)
    const input = withQueued(e.messages, anchor, pointer)
    const context = rules.writerContext(pointer, { host: 'claude', sid })
    const text = await summarizeNow($, input, report, [context, e.instructions].filter(Boolean).join('\n\n'))
    if (!text && !report.immediateCut) {
      if (file && prep.generation) await markerAction($, file, '--retire', prep.generation)
      report.decision = 'core'
      await remember($, file, prep, report)
      return next(e)
    }
    if (text) {
      const live = pointer?.lines[anchor]
      const coveredLine = pointer && !pointer.partial && Number.isSafeInteger(pointer.lineCount) && pointer.lines.every(line => line !== undefined)
        ? live === undefined ? pointer.lineCount : live - 1
        : undefined
      summary = { text: coveredLine ? text : text + '\n\n' + rules.gapNote(pointer), source: 'immediate', anchor, coveredLine }
    }
  }
  deferred = undefined
  // A ready result was already consumed atomically by --claim.
  if (file && prep.generation && prep.status !== 'ready' && prep.status !== 'consumed' && prep.status !== 'retired') await markerAction($, file, '--retire', prep.generation)
  summary ??= { text: rules.gapNote(pointer), source: 'none', anchor: immediateAnchor(e.messages) }

  const assembling = await $.clock.now()
  report.source = summary.source
  const tokensBefore = sumTokens(e.messages)
  report.tokensBefore = tokensBefore
  // A reactive overflow includes the rejected input. Its excess over the
  // trigger cannot be attributed to fixed host instructions.
  report.prefixTokens = Math.max(pointer?.prefixTokens ?? 0, Math.min(threshold, usage?.totalTokens ?? 0) - tokensBefore)
  if (!pointer?.path) {
    try { report.lookup = await $.fs.read(`${$.plugin.root}/scripts/lib/transcript-lookup.sh`) } catch {}
  }
  const messages = assemble(e.messages, summary, report, pointer)
  delete report.lookup
  report.assembleMs = (await $.clock.now()) - assembling
  const after = sumTokens(messages)
  const safeLimit = e.trigger === 'auto' ? rules.safeLimit(threshold) : threshold
  if (pointer?.queueOverflow || after >= tokensBefore || (threshold > 0 && after + (e.trigger === 'auto' ? Number(report.prefixTokens) : 0) >= safeLimit)) {
    report.decision = 'cannot-shrink'
    await remember($, file, prep, report)
    return next(e)
  }
  await remember($, file, prep, report)
  if (summary.coveredLine && pointer) {
    if (file && pointer.source) {
      await $.fs.write(file + '.last.json', JSON.stringify({
        host: 'claude', sid, transcript: pointer.path, source: pointer.source, summary: summary.text,
      }))
    }
    await persistSummary($, summary.text, pointer, report)
  }
  await writeReport($, report)
  return { messages, tokensBefore }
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
    } catch {
      $.ui.log('super-compact: threshold-write-error')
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
    } catch {
      $.ui.log('super-compact: compaction-error')
      return coreRan ? { skip: 'super-compact: core-compaction-error' } : next(e)
    }
  }).catch(($, e, next) =>
    next.called || e.trigger === 'precompute' ? { skip: 'super-compact: its hook failed' } : next(e))
}
