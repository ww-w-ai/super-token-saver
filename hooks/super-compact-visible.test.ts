import { describe, expect, test } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { alignLines, anchorFromCovered, assemble, estimateTokens, withQueued, type Exchange, type TranscriptPointer, type TranscriptRow } from './super-compact'

/**
 * Covered history belongs inside the summary. Only uncovered messages stay live.
 */

const THRESHOLD: number = 370_000

/** The engine stamps a handle on every message it hands over, the ones an earlier rebuild made included. */
let handles = 0
const stamp = (msgs: readonly SessionMessage[]): SessionMessage[] => msgs.map(m => ({ ...m, handle: `h${handles++}` }))

const say = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [] })
const call = (id: string, text = ''): SessionMessage => ({
  role: 'assistant', text, toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: 'c'.repeat(300) } } as SessionMessage['toolUses'][number]],
})
const answer = (id: string, chars = 1_500): SessionMessage => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: 'z'.repeat(chars), isError: false }] })
const step = (id: string, text = '', chars?: number): SessionMessage[] => [call(id, text), answer(id, chars)]
const NOTICE = '<task-notification>agent one finished: 12 of 12 tests pass</task-notification>'
const AGENT = '<teammate-message from="b">part two is merged</teammate-message>'
const SCHEDULED = '10 minutes passed: report how it goes.'

/** Message i stands on line 10 + 2i; `typed` are the indexes of what the person typed. */
const pointer = (msgs: readonly SessionMessage[], typed: readonly number[], more: Partial<TranscriptPointer> = {}): TranscriptPointer => ({
  path: '/p/s.jsonl', lines: msgs.map((_m, i) => 10 + 2 * i), typed: msgs.map((_m, i) => typed.includes(i)), queued: [], exchanges: [], ...more,
})
const exchange = (n: number): Exchange => ({ person: [{ line: n, text: `question ${n}` }], answer: { line: n + 1, text: `answer ${n}` } })
const five = [1, 3, 5, 7, 9].map(exchange)

const joined = (out: readonly SessionMessage[]) => out.slice(1).map(m => m.text).join('\n\n')
const handlesOf = (msgs: readonly SessionMessage[]) => msgs.map(m => m.handle)

function expectWellFormed(out: readonly SessionMessage[]): void {
  expect(out.filter((m, i) => i > 0 && m.role === 'assistant' && out[i - 1]!.role === 'assistant').length).toBe(0)
  const uses = out.flatMap(m => m.toolUses.map(u => u.tool_use_id))
  const results = out.flatMap(m => (m.toolResults ?? []).map(r => r.tool_use_id))
  expect(results).toEqual(uses)
}

/** An older exchange, a request, twenty steps of work with a report among them, and the request's answer still open. */
const working = () => stamp([
  say('user', 'old question'), say('assistant', 'old answer'), say('user', 'do the migration'),
  ...Array.from({ length: 20 }, (_, i) => step(`t${i}`, i === 10 ? 'Report: half is done.' : `line ${i}`)).flat(),
])

describe('behind the boundary', () => {
  test('everything stands verbatim, long tool results included, and nothing of the covered part, when the person typed behind it', async () => {
    const msgs = stamp([...working(), say('user', 'and the orders table too'), ...step('big', 'reading it', 60_000)])
    const typed = msgs.length - 3
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: typed - 4, coveredLine: 10 + 2 * (typed - 5) }, {}, pointer(msgs, [0, 2, typed], { exchanges: five }))

    expect(handlesOf(out)).toEqual([undefined, ...handlesOf(msgs.slice(typed - 4))])
    expect(out[out.length - 1]!.toolResults![0]!.text.length).toBe(60_000)
    for (const gone of ['old question', 'do the migration', 'Report: half', 'omitted', 'question 9']) expect(joined(out).includes(gone)).toBe(false)
    expect(out[0]!.text.includes('already handled')).toBe(false)
    expectWellFormed(out)
  })

  test('the last two exchanges do not come back for being the last', async () => {
    const msgs = stamp(['a', 'b', 'c'].flatMap(q => [say('user', `ask ${q}`), say('assistant', `reply ${q}`)]))
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 4, coveredLine: 16 }, {}, pointer(msgs, [0, 2, 4]))
    expect(out.slice(1).map(m => m.text)).toEqual(['ask c', 'reply c'])
  })

  test('a result that arrived behind the boundary brings its call along, and every call made in parallel', async () => {
    const msgs = stamp([say('user', 'go'), ...step('t0'), { ...call('p1'), toolUses: [...call('p1').toolUses, ...call('p2').toolUses] }, answer('p1'), answer('p2'), say('assistant', 'done')])
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 5, coveredLine: 18 }, {}, pointer(msgs, [0], { exchanges: [{ person: [{ line: 10, text: 'go' }] }] }))
    expect(handlesOf(out).filter(Boolean)).toEqual(handlesOf(msgs.slice(3)))

    const split = stamp([say('user', 'go'), call('p1'), call('p2'), answer('p1'), answer('p2'), say('assistant', 'done')])
    const both = assemble(split, { text: 'S', source: 'prepared', anchor: 4, coveredLine: 16 }, {}, pointer(split, [0]))
    expect(handlesOf(both).filter(Boolean)).toEqual(handlesOf(split.slice(1)))
  })

  test('it never reaches into the summary of an earlier compaction', async () => {
    const msgs = stamp([say('user', 'This session is being continued from a previous conversation that ran out of context. OLD'), say('assistant', 'going on'), say('user', 'new')])
    const out = assemble(msgs, { text: 'S', source: 'immediate', anchor: 0 }, {}, pointer(msgs, [2]))
    expect(handlesOf(out)).toEqual([undefined, ...handlesOf(msgs.slice(1))])
  })

  test('a message of the person whose row is not known stays when it stands behind the last covered one', async () => {
    const newest = say('user', 'the newest request')
    const start = [say('user', 'old'), say('assistant', 'done'), newest]
    for (const [msgs, lines] of [[start, [10, 12, undefined]], [[...start, ...step('t0')], [10, 12, undefined, 16, 18]]] as const) {
      const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: anchorFromCovered(lines, 12), coveredLine: 12 }, {}, pointer(msgs, [0], { lines }))
      expect(out.slice(1)).toEqual(msgs.slice(2))
      const exchanges = [{ person: [{ line: 14, text: newest.text }] }]
      const immediate = assemble(msgs, { text: 'S', source: 'immediate', anchor: 2 }, {}, pointer(msgs, [0], { lines, exchanges }))
      expect(immediate[0]!.text.includes(newest.text)).toBe(false)
      expect(immediate.slice(1)).toEqual(msgs.slice(2))
    }
  })

  test('a live copy of an original stays only in the tail, including its reply', async () => {
    const msgs = stamp([say('user', 'old'), say('assistant', 'done'), say('user', 'live'), say('assistant', 'reply')])
    const exchanges = [exchange(1), { person: [{ line: 3, liveLine: 14, text: 'live' }], answer: { line: 4, liveLine: 16, text: 'reply' } }]
    const aligned = pointer(msgs, [0, 2], { exchanges, boundaryLine: 9 })
    for (const anchor of [2, 3]) {
      const out = assemble(msgs, { text: 'S', source: 'immediate', anchor }, {}, aligned)
      expect(out[0]!.text.includes('[L3] User')).toBe(anchor === 3)
      expect(out[0]!.text.includes('[L4] Assistant')).toBe(false)
      expect(out[0]!.text.includes('no reply yet')).toBe(false)
      expect(out.slice(1)).toEqual(msgs.slice(anchor))
    }
  })

  test('a message sent while the assistant worked, past the summary and before the first verbatim message, is put back: the engine does not', async () => {
    const msgs = working()
    const anchor = msgs.length - 4
    const line = 10 + 2 * anchor
    const queued = [{ line: line - 3, text: 'covered' }, { line: line - 1, text: 'leave the orders table alone' }]
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor, coveredLine: line - 2 }, {}, pointer(msgs, [0, 2], { queued, exchanges: five }))
    expect(out[1]!.text).toBe(`[L${line - 1}] (sent while you worked) leave the orders table alone`)
    expect(out[0]!.text.includes('leave the orders table alone')).toBe(false)
    expect(out[0]!.text.includes('question 9')).toBe(true)
    expect(handlesOf(out)).toEqual([undefined, undefined, ...handlesOf(msgs.slice(anchor))])
  })

  test('a message sent after the first verbatim message is written again by the engine: it counts, and is not built here', async () => {
    const msgs = working()
    const anchor = msgs.length - 4
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor, coveredLine: 9 + 2 * anchor }, {}, pointer(msgs, [0, 2], { queued: [{ line: 13 + 2 * anchor, text: 'late word' }], exchanges: five }))
    expect(handlesOf(out)).toEqual([undefined, ...handlesOf(msgs.slice(anchor))])
  })
})

describe('history inside the summary', () => {
  test('notices, agents and scheduled prompts are not the person: five exchanges are quoted once', async () => {
    const msgs = stamp([...working(), say('user', NOTICE), say('assistant', 'noted'), say('user', AGENT), say('assistant', 'read'), say('user', SCHEDULED), ...step('last', 'looking')])
    const anchor = msgs.length - 7
    const report: Record<string, unknown> = {}
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor, coveredLine: 9 + 2 * anchor }, report, pointer(msgs, [0, 2], { exchanges: five }))

    expect(handlesOf(out.slice(1))).toEqual(handlesOf(msgs.slice(anchor)))
    expect(report.exchanges).toBe(5)
    const note = out[0]!.text
    expect(note.includes('earlier conversation')).toBe(true)
    expect(note.includes('each request’s state')).toBe(true)
    expect(note.indexOf('question 9') < note.indexOf('question 1')).toBe(true)
    for (const x of five) {
      expect(note.split(x.person[0]!.text).length).toBe(2)
      expect(note.split(x.answer!.text).length).toBe(2)
    }
    expectWellFormed(out)
  })

  test('the unanswered request is in progress, each message whole', async () => {
    const msgs = working()
    const anchor = msgs.length - 6
    const open: Exchange = { person: [{ line: 14, text: 'do the migration', timestamp: '2026-03-01T08:09:10' }, { line: 21, text: `and mind this:\n${'x'.repeat(9_000)}` }] }
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor, coveredLine: 9 + 2 * anchor }, {}, pointer(msgs, [0, 2], { exchanges: [exchange(1), open] }))
    expect(out[0]!.text.includes('[L14] User | 2026-03-01 08:09:10\ndo the migration')).toBe(true)
    expect(out[0]!.text.includes('[L21] User (in progress, no reply yet)')).toBe(true)
    expect(out[0]!.text.includes(open.person[1]!.text)).toBe(true)
    expect(out.slice(1)).toEqual(msgs.slice(anchor))
    expectWellFormed(out)
  })

  test('an answer that stands behind the boundary is not repeated, and its question counts as answered', async () => {
    const msgs = stamp([say('user', 'ask'), ...step('t0'), ...step('t1'), say('assistant', 'the answer')])
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 3, coveredLine: 15 }, {}, pointer(msgs, [0], { exchanges: [{ person: [{ line: 10, text: 'ask' }], answer: { line: 20, text: 'the answer' } }] }))
    expect(out[0]!.text.includes('[L10] User')).toBe(true)
    expect(out[0]!.text.includes('no reply yet')).toBe(false)
    expect(out[0]!.text.includes('the answer')).toBe(false)
    expect(assemble(msgs, { text: 'S', source: 'immediate', anchor: 3 }, {})[0]!.text.includes('no reply yet')).toBe(false)
    expect(handlesOf(out.slice(1))).toEqual(handlesOf(msgs.slice(3)))
  })

  test('a short answer is not taken for one behind the boundary because its word stands there too', async () => {
    const msgs = stamp([say('user', 'shall we?'), say('assistant', 'Yes.'), ...step('t0'), say('assistant', 'Yes. The second part is merged as well.')])
    const asked: Exchange = { person: [{ line: 10, text: 'shall we?' }], answer: { line: 12, text: 'Yes.' } }
    const withLines = assemble(msgs, { text: 'S', source: 'prepared', anchor: 2, coveredLine: 13 }, {}, pointer(msgs, [0], { exchanges: [asked] }))
    expect(withLines[0]!.text.includes('[L12] Assistant | time unknown\nYes.')).toBe(true)
    // without lines the whole text decides; a notice ends the response that answered.
    const plain = stamp([...msgs.slice(0, 2), say('user', NOTICE), ...msgs.slice(2)])
    expect(assemble(plain, { text: 'S', source: 'immediate', anchor: 3 }, {})[0]!.text.includes('\nYes.\n')).toBe(true)
  })

  test('keep the covered span or five, whichever is longer, without later messages', async () => {
    const exchanges = Array.from({ length: 10 }, (_, i) => exchange(2 * i + 1))
    for (const [boundaryLine, count] of [[4, 7], [16, 5]] as const) {
      const report: Record<string, unknown> = {}
      const out = assemble([], { text: 'S', source: 'prepared', anchor: 0, coveredLine: 18 }, report, pointer([], [], { exchanges, boundaryLine }))
      expect(out.length).toBe(1)
      expect(report.exchanges).toBe(count)
      expect(out[0]!.text.includes('question 19')).toBe(false)
      expect(out[0]!.text.includes('question 17')).toBe(true)
    }
  })

  test('a small threshold drops whole oldest pairs, with their count and lines', async () => {
    const exchanges = five.map(x => ({ ...x, answer: { ...x.answer!, text: 'b'.repeat(300) } }))
    const report: Record<string, number> = { threshold: 4_000 }
    const head = assemble([], { text: 'S', source: 'prepared', anchor: 0, coveredLine: 10 }, report, pointer([], [], { exchanges }))[0]!.text
    expect(report.historyRoom).toBe(400)
    expect(report.exchangeTokens! <= 400).toBe(true)
    expect(head.includes('4 older exchanges omitted, read L1–L8')).toBe(true)
    expect(head.includes('question 9')).toBe(true)
    expect(estimateTokens(head) < 3_000).toBe(true)
    const full = assemble([], { text: 'x'.repeat(6300), source: 'immediate', anchor: 0 }, report, pointer([], [], { exchanges }))
    expect(report.exchangeTokens).toBe(0)
    expect(full[0]!.text.includes('question 9')).toBe(false)
  })

  test('a live follow-up in the same exchange is never quoted as history', async () => {
    const msgs = stamp([say('user', 'first'), say('user', 'second')])
    const exchanges = [{ person: [{ line: 10, text: 'first' }, { line: 12, text: 'second' }] }]
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 1, coveredLine: 11 }, {}, pointer(msgs, [0, 1], { exchanges }))
    expect(out[0]!.text.includes('[L10] User')).toBe(true)
    expect(out[0]!.text.includes('second')).toBe(false)
    expect(out.slice(1)).toEqual(msgs.slice(1))
  })

  test('without the transcript the exchanges come from the conversation, those an earlier compaction put back included', async () => {
    const msgs = stamp([
      say('user', 'This session is being continued from a previous conversation that ran out of context. OLD'),
      say('user', '[L10] (already handled) first'), say('assistant', '[L12] to first'),
      say('user', 'second'), ...step('s0', 'let me look'), say('assistant', 'to second'),
      say('user', NOTICE), say('assistant', 'a report'),
      say('user', 'third'), say('user', 'and also this'), ...step('s1', 'working'), ...step('s2'),
    ])
    const out = assemble(msgs, { text: 'S', source: 'immediate', anchor: msgs.length - 2 }, {})
    for (const text of ['first', 'to first', 'second', 'to second', 'third', 'and also this']) expect(out[0]!.text.includes('\n' + text + '\n')).toBe(true)
    expect(out.slice(1)).toEqual(msgs.slice(-2))
    expectWellFormed(out)
  })

  test('the newest exchange alone exceeds the room, so shorten long texts and preserve their ends', async () => {
    const long = (line: number) => ({ line, text: 'start' + '😀'.repeat(5000) + 'end' })
    const exchanges = [exchange(1), { person: [long(3), { line: 4, text: 'short' }, long(5)], answer: long(6) }]
    const report: Record<string, number> = { threshold: 10_000 }
    const head = assemble([], { text: 'S', source: 'prepared', anchor: 0, coveredLine: 6 }, report, pointer([], [], { exchanges }))[0]!.text
    expect(report.exchangeTokens! <= 1000).toBe(true)
    expect(head.includes('1 older exchange omitted, read L1–L2')).toBe(true)
    expect(head.includes('\nshort\n')).toBe(true)
    for (const n of [3, 5, 6]) expect(head.includes(`[cut, read L${n}]`)).toBe(true)
    expect(head.match(/start😀+…\[cut, read L\d\]…😀+end/gu)?.length).toBe(3)
  })

  test('the normal length guard preserves surrogate pairs and the history budget still applies', async () => {
    const msgs = working()
    const anchor = msgs.length - 2
    const of = (text: string) => assemble(msgs, { text: 'S', source: 'prepared', anchor, coveredLine: 9 + 2 * anchor }, {}, pointer(msgs, [], { exchanges: [{ person: [{ line: 1, text }] }] }))[0]!.text
    expect(of('a'.repeat(15_900)).includes('a'.repeat(15_900))).toBe(true)
    expect(of('a'.repeat(40_000)).includes('a'.repeat(11_000) + '..[25000 chars omitted]..' + 'a'.repeat(4_000))).toBe(true)
    const guarded = of('x'.repeat(10_999) + '😀' + 'y'.repeat(20_000))
    expect(guarded.includes('chars omitted')).toBe(true)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(guarded)).toBe(false)
    expect(of('가'.repeat(15_900)).includes('[cut, read L1]')).toBe(true)
  })
})

test('three compactions in a row: the size does not grow, and no mark stands twice', async () => {
  let live: SessionMessage[] = []
  const sizes: number[] = []
  for (let round = 0; round < 3; round++) {
    live = stamp([...live, say('user', `request ${round}`), ...Array.from({ length: 60 }, (_, i) => step(`r${round}-${i}`, `line ${i}`)).flat()])
    const out = assemble(live, { text: `SUMMARY ${round}`, source: 'immediate', anchor: live.length - 10 }, {})
    expect(out[0]!.text.includes(`request ${round}`)).toBe(true)
    expect(joined(out).includes('request ')).toBe(false)
    expect(/\(already handled\) \(already/.test(joined(out))).toBe(false)
    expectWellFormed(out)
    sizes.push(out.length)
    live = [...out]
  }
  expect(sizes[2]! - sizes[0]!).toBeLessThanOrEqual(2)
})

test('withQueued puts the messages sent while the assistant worked in their places, up to the boundary', async () => {
  const msgs = working().slice(0, 7)
  const queued = [{ line: 15, text: 'one' }, { line: 19, text: 'two' }, { line: 21, text: 'behind' }]
  const out = withQueued(msgs, 5, pointer(msgs, [0, 2], { queued }))
  expect(out.map(m => m.text)).toEqual(['old question', 'old answer', 'do the migration', '[L15] (sent while you worked) one', 'line 0', '', '[L19] (sent while you worked) two'])
  expect(withQueued(msgs, 5, undefined)).toEqual(msgs.slice(0, 5))
})

test('alignLines gives a message without text the line of its tool call or result', async () => {
  const msgs = [say('user', 'go'), ...step('t1'), ...step('t2', 'a word')]
  const rows: TranscriptRow[] = [
    { line: 3, role: 'user', head: 'go' },
    { line: 5, role: 'assistant', head: '', tool: 't1' },
    { line: 6, role: 'user', head: '', tool: 't1' },
    { line: 8, role: 'assistant', head: 'a word' },
    { line: 9, role: 'assistant', head: '', tool: 't2' },
    { line: 10, role: 'user', head: '', tool: 't2' },
  ]
  expect(alignLines(msgs, rows)).toEqual([3, 5, 6, 8, 10])
})

describe('the compaction as the engine calls it', () => {
  const ROWS = 40
  const DATA = '/home/u/.claude/super-token-saver-data/.super-compact'
  const conversation = () => stamp(Array.from({ length: ROWS }, (_, i) => say(i % 2 ? 'assistant' : 'user', `${i % 2 ? 'answer' : 'question'} ${i} ${'x'.repeat(900)}`)))

  /** The engine beneath the module: a ready prepared summary unless `isPrepared` is false, and `transcript` as what transcript-lines.js printed. */
  function engine(on: On, transcript: (msgs: readonly SessionMessage[]) => { stdout: string; isStdoutTruncated: boolean }, msgs: readonly SessionMessage[], { isPrepared = true, threshold = () => THRESHOLD } = {}) {
    const prompts: string[] = []
    const limits: (number | undefined)[] = []
    const written = new Map<string, string>()
    on('session.id', () => ({ value: 'sid' }))
    on('session.cwd', () => ({ value: '/p' }))
    on('session.model', () => ({ value: 'some-model' }))
    on('session.usage', () => ({ value: { context: { breakdown: { autoCompactThreshold: threshold() } } } }) as never)
    on('clock.now', () => ({ value: 0 }))
    on('env.get', () => ({ value: '/home/u' }))
    on('ui.log', () => ({ value: undefined }))
    on('fs.exists', () => ({ value: isPrepared }))
    on('fs.read', () => ({ value: 'INSTRUCTION' }))
    on('fs.write', (_$, e) => {
      written.set(e.path, e.text)
      return { value: undefined }
    })
    on('process.run', (_$, e) => {
      const result = { exitCode: 0, stderr: '', isStderrTruncated: false, isStdoutTruncated: false }
      if (!JSON.stringify(e).includes('--claim')) return { value: { ...result, ...transcript(msgs) } }
      const file = `${DATA}/sid.prepared.json`
      const stdout = written.get(file) ?? JSON.stringify({ status: 'ready', summary: 'PREPARED', coveredLine: 10 + 2 * (ROWS - 4) })
      written.set(file, JSON.stringify({ status: 'consumed' }))
      return { value: { ...result, stdout } }
    })
    on('model.complete', (_$, e) => {
      prompts.push(String(e.prompt))
      limits.push(e.maxTokens)
      return { value: { isAnswered: true, text: 'IMMEDIATE', usage: {} } } as never
    })
    const report = () => JSON.parse(written.get(`${DATA}/sid.json`)!) as Record<string, unknown>
    return Object.assign(report, { written, prompts, limits })
  }
  const rowsOf = (msgs: readonly SessionMessage[]) =>
    JSON.stringify({ path: '/p/sid.jsonl', lineCount: 10 + 2 * msgs.length, rows: msgs.map((m, i) => ({ line: 10 + 2 * i, role: m.role, head: m.text.slice(0, 120), ...(m.role === 'user' ? { typed: true } : {}) })), queued: [{ line: 13, text: 'sent in between' }], exchanges: [] })

  test('with the list of lines, the prepared summary is used and everything past its last line stands behind it', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('PREPARED')).toBe(true)
    expect(messages.slice(1).map(m => m.handle)).toEqual(msgs.slice(ROWS - 3).map(m => m.handle))
    expect(report().linePointersUnavailable).toBe(undefined)
  })

  test('with a list over 4 MiB, which the engine cuts, the summary is written now and the last exchanges come from the conversation; the report says why', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m).slice(0, 500), isStdoutTruncated: true }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(messages.slice(1).map(m => m.text)).toEqual([msgs[ROWS - 1]!.text])
    expect(messages[0]!.text.includes(msgs[ROWS - 2]!.text)).toBe(true)
    expect(messages[0]!.text.includes(msgs[ROWS - 1]!.text)).toBe(false)
    expect(report().linePointersUnavailable).toBe('transcript-lines output over 4 MiB')
    expect(report().preparedFallback).toBe('transcript-unavailable')
  })

  test('a ready summary older than the last boundary is consumed and rewritten', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), boundaryLine: 83 }), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('before-last-boundary')
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(messages[0]!.text.includes('PREPARED')).toBe(false)
    expect(JSON.parse(report.written.get(`${DATA}/sid.prepared.json`)!).status).toBe('consumed')
  })

  test('a claim from a longer transcript cannot swallow the current live tail', async ($, on) => {
    const msgs = conversation().slice(0, ROWS - 10)
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('past-transcript-end')
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(messages[messages.length - 1]!.handle).toBe(msgs[msgs.length - 1]!.handle)
  })

  test('an error reading the transcript after a claim cannot leave the summary for a second compaction', async ($, on) => {
    const msgs = conversation()
    let first = true
    const report = engine(on, m => {
      const stdout = first ? '{' : rowsOf(m)
      first = false
      return { stdout, isStdoutTruncated: false }
    }, msgs)
    await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('transcript-unavailable')
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedStatus).toBe('consumed')
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
  })

  test('a summary written now reads the messages the person sent while the assistant worked', async ($, on) => {
    const msgs = conversation()
    const { prompts, limits } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs, { isPrepared: false })
    await $.session.compact({ trigger: 'manual', messages: msgs })
    // Reserve room for the final work-in-flight section.
    expect(limits).toEqual([32_000])
    const prompt = prompts[0]!
    expect(prompt.includes('[L13] (sent while you worked) sent in between')).toBe(true)
    expect(prompt.indexOf('answer 1 ') < prompt.indexOf('sent in between') && prompt.indexOf('sent in between') < prompt.indexOf('question 2 ')).toBe(true)
  })

  test('a precompute is declined and leaves nothing behind; the compaction after it installs the prepared summary with its handled marker', async ($, on) => {
    const msgs = conversation()
    const { written } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const early = await $.session.compact({ trigger: 'precompute', messages: msgs })
    expect(typeof early.skip).toBe('string')
    expect(early.messages).toBe(undefined)
    expect([...written.keys()]).toEqual([])
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('PREPARED')).toBe(true)
    expect(written.has(`${DATA}/sid.json`)).toBe(true)
    expect(JSON.parse(written.get(`${DATA}/sid.prepared.json`)!).status).toBe('consumed')
  })

  test('the start of a turn writes the threshold of the engine for the watcher', async ($, on) => {
    const { written } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), [])
    on('turn.start', (_$, e) => ({ turnId: e.turnId }) as never)
    await $.turn.start({ turnId: 't1' } as never)
    expect(JSON.parse(written.get(`${DATA}/sid.engine.json`)!)).toEqual({ threshold: THRESHOLD })
  })

  test('a window changed within the session (/autocompact, or raised by the engine) reaches the watcher at the next turn', async ($, on) => {
    let threshold = 367_000
    const { written } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), [], { threshold: () => threshold })
    on('turn.start', (_$, e) => ({ turnId: e.turnId }) as never)
    await $.turn.start({ turnId: 't1' } as never)
    threshold = 967_000
    await $.turn.start({ turnId: 't2' } as never)
    expect(JSON.parse(written.get(`${DATA}/sid.engine.json`)!)).toEqual({ threshold: 967_000 })
  })
})
