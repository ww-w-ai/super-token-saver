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

  test('a pasted continuation cannot move the live cut past a tool pair', async () => {
    const pasted = 'This session is being continued from a previous conversation that ran out of context. OLD'
    const msgs = stamp([say('user', pasted), ...step('t1'), say('assistant', 'going on')])
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 0, coveredLine: 9 }, {}, pointer(msgs, [0]))
    expect(out.slice(1)).toEqual(msgs)
    expectWellFormed(out)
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
    expect(note.includes('each request’s state')).toBe(false)
    expect(note.includes('earlier switch may have left requests only in the original')).toBe(true)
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

  test('earlier spans only fill missing requests through coverage', async () => {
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
  function engine(on: On, transcript: (msgs: readonly SessionMessage[], files: Map<string, string>) => { stdout: string; isStdoutTruncated: boolean }, msgs: readonly SessionMessage[], { isPrepared = true, threshold = () => THRESHOLD, clock = (): number => 0, usage = {}, retry = false, answer = 'IMMEDIATE\nLAST SEEN: done' } = {}) {
    const prompts: string[] = []
    const limits: (number | undefined)[] = []
    const written = new Map<string, string>()
    on('session.id', () => ({ value: 'sid' }))
    on('session.cwd', () => ({ value: '/p' }))
    on('session.model', () => ({ value: 'some-model' }))
    on('session.usage', () => ({ value: { context: { window: 1_000_000, breakdown: { autoCompactThreshold: threshold(), ...usage } } } }) as never)
    on('clock.now', () => ({ value: clock() }))
    on('env.get', () => ({ value: '/home/u' }))
    on('ui.log', () => ({ value: undefined }))
    on('fs.exists', (_$, e) => ({ value: (isPrepared && e.path.endsWith('.prepared.json')) || written.has(e.path) }))
    on('fs.read', (_$, e) => ({ value: written.get(e.path) ?? 'INSTRUCTION' }))
    const actions: string[] = []
    on('fs.write', (_$, e) => {
      written.set(e.path, e.text)
      return { value: undefined }
    })
    on('process.run', (_$, e) => {
      const result = { exitCode: 0, stderr: '', isStderrTruncated: false, isStdoutTruncated: false }
      const command = JSON.stringify(e)
      if (command.includes('transcript-lines.js')) return { value: { ...result, ...transcript(msgs, written) } }
      actions.push(command)
      if (command.includes('--retry')) return { value: { ...result, stdout: JSON.stringify({ status: retry ? 'running' : 'not-restarted', generation: 'two' }) } }
      if (command.includes('--retire')) return { value: { ...result, stdout: '{"status":"retired"}' } }
      const file = `${DATA}/sid.prepared.json`
      const stdout = written.get(file) ?? JSON.stringify({ status: 'ready', summary: 'PREPARED', coveredLine: 10 + 2 * (ROWS - 4) })
      if (JSON.parse(stdout).status === 'ready') written.set(file, JSON.stringify({ status: 'consumed' }))
      return { value: { ...result, stdout } }
    })
    on('model.complete', (_$, e) => {
      prompts.push(String(e.prompt))
      limits.push(e.maxTokens)
      return { value: { isAnswered: true, text: answer, usage: {} } } as never
    })
    const report = () => JSON.parse(written.get(`${DATA}/sid.json`)!) as Record<string, unknown>
    return Object.assign(report, { written, prompts, limits, actions })
  }
  const rowsOf = (msgs: readonly SessionMessage[]) =>
    JSON.stringify({
      path: '/p/sid.jsonl', boundaryLine: 0, lastActivityAt: 1000, lineCount: 10 + 2 * msgs.length,
      rows: msgs.map((m, i) => ({
        line: 10 + 2 * i, role: m.role, head: m.text.slice(0, 120),
        tool: m.toolUses[0]?.tool_use_id ?? m.toolResults?.[0]?.tool_use_id,
        typed: m.role === 'user' && !m.toolResults?.length,
      })),
      queued: [{ line: 13, text: 'sent in between' }], exchanges: [],
    })

  for (const trigger of ['auto', 'manual'] as const) {
    test('R5 ' + trigger + ' returns the original event to core when the replacement cannot shrink', async ($, on) => {
      const msgs = trigger === 'auto' ? stamp(step('first')) : conversation()
      const report = engine(on, m => ({ stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), source: { dev: 1, ino: 2 }, queued: [] }),
        isStdoutTruncated: false }), msgs, { isPrepared: trigger === 'auto', answer: 'x'.repeat(50_000) + '\nLAST SEEN: done' })
      report.written.set(file, JSON.stringify({ status: 'ready', coveredLine: 10, summary: 'PREPARED' }))
      const events: (readonly SessionMessage[])[] = []
      on('session.compact', (_$, e) => {
        events.push(e.messages)
        return { skip: 'core' }
      })
      const result = await $.session.compact({ trigger, messages: msgs, instructions: trigger === 'manual' ? 'focus' : undefined })
      expect(result.skip).toBe('core')
      expect(events).toEqual([msgs])
      expect(report.prompts.length).toBe(trigger === 'manual' ? 1 : 0)
      expect(report.written.has(DATA + '/sid.json')).toBe(false)
      expect(report.written.has(file + '.last.json')).toBe(false)
      expect([...report.written.keys()].some(k => k.endsWith('.md'))).toBe(false)
      expect(JSON.parse(report.written.get(file + '.mod-timings')!)[0].decision).toBe('cannot-shrink')
    })
  }

  test('R5 a smaller replacement still goes to core when it would exceed the threshold', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, rows, msgs, { threshold: () => 100 })
    on('session.compact', () => ({ skip: 'core' }))
    expect((await $.session.compact({ trigger: 'auto', messages: msgs })).skip).toBe('core')
    expect(report.written.has(DATA + '/sid.json')).toBe(false)
    expect(report.written.has(file + '.last.json')).toBe(false)
  })

  test('R5 history gives way before a complete prepared summary on an early switch', async ($, on) => {
    const msgs = conversation()
    const summary = 'start' + 's'.repeat(24_000) + 'end'
    const exchanges = five.map(x => ({ ...x, answer: { ...x.answer!, text: 'h'.repeat(10_000) } }))
    const report = engine(on, m => ({ stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), exchanges }),
      isStdoutTruncated: false }), msgs)
    report.written.set(file, JSON.stringify({ status: 'ready', coveredLine: 82, summary }))
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes(summary)).toBe(true)
    expect(report().omittedMessages).toBeGreaterThan(0)
    expect(messages.slice(1).map(m => m.handle)).toEqual(msgs.slice(ROWS - 3).map(m => m.handle))
  })

  test('B1 manual compaction carries an unnumbered queued prompt from an unfinished JSONL tail once', async ($, on) => {
    const msgs = conversation()
    const phrase = 'use the alternate invoice for this request'
    const report = engine(on, () => ({ stdout: JSON.stringify({ path: '/p/sid.jsonl', partial: true, rows: [],
      queued: [{ text: phrase }], exchanges: [] }), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'manual', messages: msgs, instructions: 'focus here' })
    expect(joined(messages).split(phrase).length).toBe(2)
    expect(report.prompts[0]!.includes(phrase)).toBe(false)
    expect(messages[0]!.text.includes('No summary for')).toBe(true)
  })

  test('B3 a cut manual answer cannot replace the previous complete summary', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), boundaryLine: 6, source: { dev: 1, ino: 2 }, previous: { summary: 'PREVIOUS' } }),
      isStdoutTruncated: false }), msgs, { answer: 'CUT_ANSWER' })
    const { messages = [] } = await $.session.compact({ trigger: 'manual', messages: msgs, instructions: 'focus here' })
    expect(messages[0]!.text.includes('CUT_ANSWER')).toBe(false)
    expect(messages[0]!.text.includes('No summary for')).toBe(true)
    expect(messages[0]!.text.includes('PREVIOUS')).toBe(true)
    expect(report.written.has(file + '.last.json')).toBe(false)
    expect([...report.written.keys()].some(k => k.endsWith('.md'))).toBe(false)
    expect(report().immediateCut).toBe(true)
  })

  test('B5 the saved prepared summary carries a standalone guide and no text leaks into the report', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    report.written.set(DATA + '/sid.prepared.json', JSON.stringify({ status: 'ready', coveredLine: 82, summary: 'PREPARED', lastSeen: 'SECRET EXCERPT' }))
    await $.session.compact({ trigger: 'auto', messages: msgs })
    const saved = report.written.get(report().summaryFile as string)!
    expect(saved.split('original transcript').length).toBe(2)
    expect(saved.includes('PREPARED')).toBe(true)
    expect(saved.includes('/p/sid.jsonl')).toBe(true)
    expect(JSON.stringify(report()).includes('SECRET EXCERPT')).toBe(false)
  })

  test('a provider-specific model with both reported windows can defer', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs,
      { usage: { model: 'vendor/model', totalTokens: THRESHOLD, rawMaxTokens: 400_000 }, clock: () => 1000 })
    report.written.set(DATA + '/sid.prepared.json', JSON.stringify({ status: 'running', generation: 'one', transcript: '/p/sid.jsonl' }))
    expect(typeof (await $.session.compact({ trigger: 'auto', messages: msgs })).skip).toBe('string')
  })

  test('with the list of lines, the prepared summary is used and everything past its last line stands behind it', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('PREPARED')).toBe(true)
    expect(messages.slice(1).map(m => m.handle)).toEqual(msgs.slice(ROWS - 3).map(m => m.handle))
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(messages[0]!.text.includes('/p/sid.jsonl')).toBe(true)
    expect(messages[0]!.text.includes('through L90')).toBe(true)
    expect(report.written.has(file + '.last.json')).toBe(false)
    expect(report().linePointersUnavailable).toBe(undefined)
  })

  test('with a list over 4 MiB, which the engine cuts, the switch uses no model and the last exchanges come from the conversation; the report says why', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m).slice(0, 500), isStdoutTruncated: true }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('No summary')).toBe(true)
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(report.prompts).toEqual([])
    expect(messages.slice(1).map(m => m.text)).toEqual([msgs[ROWS - 1]!.text])
    expect(messages[0]!.text.includes(msgs[ROWS - 2]!.text)).toBe(true)
    expect(messages[0]!.text.includes(msgs[ROWS - 1]!.text)).toBe(false)
    expect(report().linePointersUnavailable).toBe('transcript-lines output over 4 MiB')
    expect(report().preparedFallback).toBe('transcript-unavailable')
  })

  test('a ready summary older than the last boundary is consumed and refused', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), boundaryLine: 83 }), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('before-last-boundary')
    expect(messages[0]!.text.includes('No summary')).toBe(true)
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(report.prompts).toEqual([])
    expect(messages[0]!.text.includes('PREPARED')).toBe(false)
    expect(JSON.parse(report.written.get(`${DATA}/sid.prepared.json`)!).status).toBe('consumed')
  })

  test('a claim from a longer transcript cannot swallow the current live tail', async ($, on) => {
    const msgs = conversation().slice(0, ROWS - 10)
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('past-transcript-end')
    expect(messages[0]!.text.includes('No summary')).toBe(true)
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(report.prompts).toEqual([])
    expect(messages[messages.length - 1]!.handle).toBe(msgs[msgs.length - 1]!.handle)
  })

  test('an error reading the transcript after a claim cannot leave the summary for a second compaction', async ($, on) => {
    const msgs = conversation()
    let first = true
    const report = engine(on, m => {
      const stdout = first ? 'SECRET_EXCERPT{' : rowsOf(m)
      first = false
      return { stdout, isStdoutTruncated: false }
    }, msgs)
    await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedFallback).toBe('transcript-unavailable')
    expect(JSON.stringify(report()).includes('SECRET')).toBe(false)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(report().preparedStatus).toBe('consumed')
    expect(messages[0]!.text.includes('No summary')).toBe(true)
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(report.prompts).toEqual([])
  })

  test('a summary written now reads the messages the person sent while the assistant worked', async ($, on) => {
    const msgs = conversation()
    const { prompts, limits } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs, { isPrepared: false })
    const { messages = [] } = await $.session.compact({ trigger: 'manual', messages: msgs, instructions: 'focus here' })
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(messages[0]!.text.split('original transcript').length).toBe(2)
    expect(prompts[0]!.includes('focus here')).toBe(true)
    // Reserve room for the final work-in-flight section.
    expect(limits).toEqual([32_000])
    const prompt = prompts[0]!
    expect(prompt.includes('[L13] (sent while you worked) sent in between')).toBe(true)
    expect(prompt.indexOf('answer 1 ') < prompt.indexOf('sent in between') && prompt.indexOf('sent in between') < prompt.indexOf('question 2 ')).toBe(true)
  })

  const usage = { model: 'claude-opus-5-6', totalTokens: THRESHOLD, rawMaxTokens: 400_000 }
  const file = DATA + '/sid.prepared.json'
  const live = { status: 'running', generation: 'one', sid: 'sid', transcript: '/p/sid.jsonl', attempts: 1 }
  const rows = (m: readonly SessionMessage[]) => ({ stdout: rowsOf(m), isStdoutTruncated: false })

  for (const status of ['absent', 'running', 'failed', 'dead', 'other-version', 'stale', 'ready', 'partial', 'read-error']) {
    test('auto keeps four requests and answers without waiting: ' + status, async ($, on) => {
      const msgs = stamp([say('user', 'REQUEST_0'), ...[0, 1, 2, 3].map(i => say('assistant', 'REPLY_' + i)),
        ...Array.from({ length: 20 }, (_, i) => step('big' + i, '', 12_000)).flat()])
      const exchanges = [0, 1, 2, 3].map(i => ({
        person: [{ line: 9 + 2 * i, text: 'REQUEST_' + i }], answer: { line: 10 + 2 * i, text: 'REPLY_' + i },
      }))
      const queued = exchanges.slice(1).map(x => x.person[0]!)
      const view = { ...JSON.parse(rowsOf(msgs)), path: '/p/sid.jsonl', boundaryLine: 8, queued, exchanges }
      const report = engine(on, () => ({
        stdout: status === 'read-error' ? '' : JSON.stringify(status === 'partial' ?
          { ...view, partial: true, rows: [], queued: [{ text: 'REQUEST_3' }], exchanges: [] } : view),
        isStdoutTruncated: false,
      }), msgs, { isPrepared: !['absent', 'partial', 'read-error'].includes(status) })
      report.written.set(DATA + '/sid.dialogue.json', JSON.stringify({ sid: 'sid', cwd: '/p', path: view.path,
        boundaryLine: 8, queued, exchanges }))
      if (!['absent', 'partial', 'read-error'].includes(status)) report.written.set(file, JSON.stringify({
        ...live, status: status === 'stale' ? 'ready' : status, summary: 'PREPARED', coveredLine: status === 'stale' ? 8 : 86,
      }))
      on('session.compact', () => ({ skip: 'unexpected core' }))
      const result = await $.session.compact({ trigger: 'auto', messages: msgs })
      expect(report.prompts).toEqual([])
      expect(result.skip).toBe(undefined)
      expect(report.actions.every(a => a.includes('--claim') || a.includes('--retire'))).toBe(true)
      const text = result.messages!.map(m => m.text).join('\n')
      expect(text.includes('PREPARED')).toBe(status === 'ready')
      for (const i of [0, 1, 2, 3]) {
        expect(text.split('REQUEST_' + i).length).toBe(2)
        expect(text.split('REPLY_' + i).length).toBe(2)
      }
    })
  }

  test('a failed read preserves repeated requests on both sides of a compaction', async ($, on) => {
    const msgs = stamp([say('user', 'again'), ...step('big', '', 180000)])
    const report = engine(on, () => ({ stdout: '', isStdoutTruncated: true }), msgs, { isPrepared: false })
    report.written.set(DATA + '/sid.dialogue.json', JSON.stringify({ sid: 'sid', cwd: '/p', path: '/p/sid.jsonl',
      boundaryLine: 4, boundaries: [4], exchanges: [
        { person: [{ line: 1, text: 'again' }], answer: { line: 2, text: 'earlier' } },
        { person: [{ line: 5, text: 'again' }, { line: 6, text: 'again' }] },
      ] }))
    const result = await $.session.compact({ trigger: 'auto', messages: msgs })
    const text = result.messages![0]!.text
    expect(text.split('\nagain\n').length).toBe(4)
    expect(text.indexOf('Compaction at L4') > text.indexOf('[L5]')).toBe(true)
    expect(text.indexOf('[L1]') > text.indexOf('Compaction at L4')).toBe(true)
    expect(report.prompts).toEqual([])
  })

  test('two automatic switches eleven minutes apart never reuse a claim or ask the model', async ($, on) => {
    let now = 1000
    const msgs = conversation()
    const report = engine(on, rows, msgs, { clock: () => now })
    const first = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(first.messages![0]!.text.includes('PREPARED')).toBe(true)
    now += 11 * 60_000
    const second = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(second.messages![0]!.text.includes('No summary for')).toBe(true)
    expect(report.prompts).toEqual([])
  })

  test('automatic history keeps requests whole before answers and identifies omitted lines', async () => {
    const msgs = stamp(step('large', '', 150_000))
    const exchanges = [1, 3, 5, 7].map(n => ({ ...exchange(n), answer: { line: n + 1, text: 'a'.repeat(35_000) } }))
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 2, coveredLine: 15 },
      { trigger: 'auto', threshold: 20_000 }, pointer(msgs, [], { exchanges }))
    for (const n of [1, 3, 5, 7]) expect(out[0]!.text.includes('question ' + n)).toBe(true)
    expect(out[0]!.text.includes('omitted')).toBe(true)
    expect(out[0]!.text.includes('L2')).toBe(true)
    expect(out[0]!.text.includes('L8')).toBe(true)
  })

  test('work continues for a live writer past 225 seconds, then the result is used once', async ($, on) => {
    let now = 1000
    const msgs = conversation()
    const report = engine(on, rows, msgs, { usage, clock: () => now })
    report.written.set(file, JSON.stringify(live))
    for (let i = 5; i > 0; i--) {
      now += 50_000
      const result = await $.session.compact({ trigger: 'auto', messages: msgs.slice(0, -i) })
      expect(result.skip).toBe('Work continues while the summary finishes.')
      expect(report.written.has(DATA + '/sid.json')).toBe(false)
      expect(report.written.get(file)).toBe(JSON.stringify(live))
    }
    report.written.set(file, JSON.stringify({ ...live, status: 'ready', coveredLine: 80, summary: 'done' }))
    const result = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(result.messages![0]!.text.includes('done')).toBe(true)
    expect(report().refusals).toBe(5)
    expect(report.prompts).toEqual([])
  })

  for (const status of ['failed', 'dead', 'expired', 'ready']) {
    test(status + ' or rejected result gets one replacement, then keeps the gap', async ($, on) => {
      const msgs = conversation()
      const report = engine(on, rows, msgs, { usage, clock: () => 1000, retry: true })
      report.written.set(file, JSON.stringify({ ...live, status, summary: 'bad', coveredLine: 200 }))
      expect(typeof (await $.session.compact({ trigger: 'auto', messages: msgs.slice(0, -1) })).skip).toBe('string')
      report.written.set(file, JSON.stringify({ ...live, status: 'failed', attempts: 2, generation: 'two' }))
      const result = await $.session.compact({ trigger: 'auto', messages: msgs })
      expect(report.actions.filter(a => a.includes('--retry')).length).toBe(1)
      expect(result.messages![0]!.text.includes('No summary for')).toBe(true)
      expect(report.written.has(file + '.gap')).toBe(false)
      expect(report.prompts).toEqual([])
    })
  }
  test('no second refusal for the same message on a reactive retry', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, rows, msgs, { usage, clock: () => 1000 })
    report.written.set(file, JSON.stringify(live))
    expect(typeof (await $.session.compact({ trigger: 'auto', messages: msgs })).skip).toBe('string')
    const result = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(result.messages![0]!.text.includes('No summary')).toBe(true)
    expect(report.actions.some(a => a.includes('--retire'))).toBe(true)
    expect(report.prompts).toEqual([])
  })
  for (const [name, change] of Object.entries({ low: { totalTokens: THRESHOLD - 1 }, full: { totalTokens: 400_000 },
    hard: { rawMaxTokens: 1_000_000, totalTokens: 808_000 }, unknown: { rawMaxTokens: undefined }, idle: {} })) {
    test(name + ' cannot defer or wait', async ($, on) => {
      const msgs = conversation()
      const report = engine(on, rows, msgs, { usage: { ...usage, ...change }, clock: () => name === 'idle' ? 3_000_000 : 1000 })
      report.written.set(file, JSON.stringify(live))
      const result = await $.session.compact({ trigger: 'auto', messages: msgs })
      expect(result.messages![0]!.text.includes('No summary')).toBe(true)
      expect(report.prompts).toEqual([])
      expect(report.actions.every(a => a.includes('--claim') || a.includes('--retire'))).toBe(true)
    })
  }
  test('a fallback keeps the last complete summary for the third manual prompt', async ($, on) => {
    const msgs = conversation()
    const source = { dev: 1, ino: 2 }
    const prior = 'FIRST\n' + 'x'.repeat(10_000) + '\nLAST'
    const last = file + '.last.json'
    const report = engine(on, (m, files) => {
      const saved = files.get(last)
      return { ...rows(m), stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), source,
        boundaryLine: saved ? 7 : 0, previous: saved ? JSON.parse(saved) : undefined }) }
    }, msgs)
    report.written.set(file, JSON.stringify({ status: 'ready', coveredLine: 82, summary: prior }))
    report.written.set(file + '.gap', '{broken')
    await $.session.compact({ trigger: 'auto', messages: msgs })
    const first = report.written.get(last)!
    expect(JSON.parse(first)).toEqual({ host: 'claude', sid: 'sid', transcript: '/p/sid.jsonl', source, summary: prior })
    const fallback = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(fallback.messages![0]!.text.includes(prior)).toBe(true)
    expect(fallback.messages![0]!.text.includes('No summary for')).toBe(true)
    expect(report.written.get(last)).toBe(first)
    expect(report.prompts).toEqual([])
    const result = await $.session.compact({ trigger: 'manual', messages: msgs, instructions: 'keep more' })
    expect(result.messages![0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(report.prompts[0]!.includes(prior)).toBe(true)
    expect(report.prompts[0]!.includes('/p/sid.jsonl')).toBe(true)
    expect(report.prompts[0]!.includes('keep more')).toBe(true)
    expect(report.written.get(file + '.gap')).toBe('{broken')
    expect(JSON.parse(report.written.get(last)!).summary).toBe('IMMEDIATE')
    expect(report.written.has('/home/u/.claude/super-token-saver-data/p/sid/super-compact/1.md')).toBe(true)
    expect((report().summaryFile as string).endsWith('/2.md')).toBe(true)
    expect(report.written.get(report().summaryFile as string)!.split('original transcript').length).toBe(2)
  })

  test('a writer older than the boundary cannot delay auto, and diagnostics keep only the reason', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ ...rows(m), stdout: JSON.stringify({ ...JSON.parse(rowsOf(m)), boundaryAt: 950 }) }), msgs, { usage, clock: () => 1000 })
    report.written.set(file, JSON.stringify({ ...live, armedAt: 900, reason: 'PRIVATE' }))
    const result = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(result.messages![0]!.text.includes('No summary')).toBe(true)
    const log = report.written.get(file + '.mod-timings')!
    expect(log.includes('PRIVATE')).toBe(false)
    expect(JSON.parse(log)[0].reason).toBe('before-last-boundary')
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
