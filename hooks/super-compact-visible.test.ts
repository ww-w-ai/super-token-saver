import { describe, expect, test } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { alignLines, assemble, immediateAnchor, type TranscriptPointer, type TranscriptRow } from './super-compact'

/**
 * What the person saw in the conversation comes back whole: their own messages and every text the
 * assistant wrote to them, also between two tool calls of a long turn, also after later compactions.
 */

const THRESHOLD = 370_000
const STEPS = 120
const REPORTS = 9

const LANG = {
  english: {
    ask: 'Please run the whole migration and tell me every ten minutes how it goes.',
    report: (n: number) =>
      `Report ${n}: ${'the import is running and the counts still match. '.repeat(12)}\n\n| table | rows |\n|---|---|\n| users | ${n}00 |\n| orders | ${n}50 |\n\nNext: part ${n + 1}.`,
    narration: (n: number) => `Now I look at part ${n}.`,
  },
  korean: {
    ask: '이전 작업을 끝까지 돌리고 10분마다 어떻게 되어 가는지 알려 줘.',
    report: (n: number) =>
      `${n}번째 보고: ${'자료를 옮기는 중이고 건수는 지금까지 모두 맞습니다. '.repeat(20)}\n\n| 표 | 건수 |\n|---|---|\n| 사용자 | ${n}00 |\n| 주문 | ${n}50 |\n\n다음은 ${n + 1}번째 묶음입니다.`,
    narration: (n: number) => `이제 ${n}번째 묶음을 봅니다.`,
  },
}
type Lang = keyof typeof LANG

/** The engine stamps a handle on every message it hands over, the ones an earlier rebuild made included. */
let handles = 0
const stamp = (msgs: readonly SessionMessage[]): SessionMessage[] => msgs.map(m => ({ ...m, handle: `h${handles++}` }))

const say = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [] })
const step = (id: string, text = ''): SessionMessage[] => [
  { role: 'assistant', text, toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: 'c'.repeat(300) } } as SessionMessage['toolUses'][number]] },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: 'z'.repeat(1_500), isError: false }] },
]

/** One turn of STEPS tool calls: REPORTS reports among them, each in front of a tool call, and a narration line now and then. */
function reportTurn(lang: Lang, round: number, extra: (i: number) => SessionMessage[] = () => []): { msgs: SessionMessage[]; seen: string[] } {
  const L = LANG[lang]
  const msgs = [say('user', `${L.ask} (${round})`)]
  const seen = [msgs[0]!.text]
  const every = Math.floor(STEPS / REPORTS)
  for (let i = 0; i < STEPS; i++) {
    msgs.push(...extra(i))
    const isReport = i % every === every - 1 && i / every < REPORTS
    const text = isReport ? L.report(round * 100 + Math.floor(i / every)) : i % 20 === 5 ? L.narration(round * 1000 + i) : ''
    if (text) seen.push(text)
    msgs.push(...step(`t${round}-${i}`, text))
  }
  return { msgs, seen }
}

/** Every message with its own line, tool traffic included, as readTranscript aligns them. */
const pointer = (msgs: readonly SessionMessage[], from: number): TranscriptPointer => ({ path: '/p/s.jsonl', lines: msgs.map((_m, i) => from + 2 * i) })

const joined = (out: readonly SessionMessage[]) => out.slice(1).map(m => m.text).join('\n\n')
const missing = (out: readonly SessionMessage[], seen: readonly string[]) => seen.filter(t => !joined(out).includes(t))
const times = (hay: string, needle: string) => hay.split(needle).length - 1

function expectWellFormed(out: readonly SessionMessage[]): void {
  expect(out.filter((m, i) => i > 0 && m.role === 'assistant' && out[i - 1]!.role === 'assistant').length).toBe(0)
  const uses = out.flatMap(m => m.toolUses.map(u => u.tool_use_id))
  const results = out.flatMap(m => (m.toolResults ?? []).map(r => r.tool_use_id))
  expect(results).toEqual(uses)
}

/** A user message without a mark must be one the person really wrote as a turn. */
function expectOnlyRealRequests(out: readonly SessionMessage[], asked: readonly string[]): void {
  const plain = out.slice(1).filter(m => m.role === 'user' && !m.toolResults && !/^(\[L\d+\] )?\((already handled|sent while you worked|compaction note)/.test(m.text))
  expect(plain.filter(m => !asked.includes(m.text)).map(m => m.text.slice(0, 80))).toEqual([])
}

for (const lang of ['english', 'korean'] as const) {
  for (const source of ['prepared', 'immediate'] as const) {
    for (const withLines of [true, false]) {
      test(`${lang}, ${source} summary, ${withLines ? 'with' : 'without'} pointers: every text the person saw is whole after 1, 2 and 3 compactions`, async () => {
        let live: SessionMessage[] = []
        const seen: string[] = []
        for (let round = 1; round <= 3; round++) {
          const turn = reportTurn(lang, round)
          seen.push(...turn.seen)
          live = stamp([...live, ...turn.msgs])
          const anchor = source === 'prepared' ? live.length - 21 : immediateAnchor(live)
          const report: Record<string, unknown> = {}
          const out = assemble(live, { text: `SUMMARY ${round}`, source, anchor }, THRESHOLD, report, withLines ? pointer(live, round * 10_000) : undefined)

          expect(missing(out, seen)).toEqual([])
          for (const text of seen) expect(times(joined(out), text)).toBe(1)
          expect(report.longTurnCompressed).toBe(true)
          expectWellFormed(out)
          expectOnlyRealRequests(out, seen)
          live = [...out]
        }
        // one pointer per message, never a chain
        expect(/\[L\d+\] \[L\d+\]|\(already handled\) \(already/.test(joined(live))).toBe(false)
      })
    }
  }
}

test('the same turn compacted twice: its reports stay, the counts of left-out tool steps add up', async () => {
  const turn = reportTurn('english', 1)
  const first = assemble(stamp(turn.msgs), { text: 'S', source: 'prepared', anchor: 201 }, THRESHOLD, {}, pointer(turn.msgs, 10))
  const more = Array.from({ length: 80 }, (_, i) => step(`u${i}`, i === 40 ? 'Report between: half of the second part is done.' : '')).flat()
  const live = stamp([...first, ...more])
  const out = assemble(live, { text: 'S2', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, pointer(live, 5_000))

  expect(missing(out, [...turn.seen, 'Report between: half of the second part is done.'])).toEqual([])
  const omitted = [...joined(out).matchAll(/…\[(\d+) tool steps? omitted\]…/g)].reduce((n, m) => n + Number(m[1]), 0)
  const kept = out.filter(m => m.toolUses.length > 0).length
  expect(omitted + kept).toBe(STEPS + 80)
  expect(/omitted\]…\s*…\[/.test(joined(out))).toBe(false)
  expectWellFormed(out)
  expectOnlyRealRequests(out, turn.seen)
})

test('a scheduled prompt, a task notification and a teammate message inside the turn do not hide the reports around them', async () => {
  const interrupt: Record<number, SessionMessage> = {
    30: say('user', '<task-notification>agent one finished: 12 of 12 tests pass</task-notification>'),
    60: say('user', '10 minutes passed: report how it goes.'),
    90: say('user', '<teammate-message from="b">part two is merged</teammate-message>'),
  }
  const turn = reportTurn('english', 1, i => (interrupt[i] ? [interrupt[i]!] : []))
  const live = stamp(turn.msgs)
  const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, pointer(live, 10))

  expect(missing(out, [...turn.seen, '12 of 12 tests pass', '10 minutes passed: report how it goes.', 'part two is merged'])).toEqual([])
  expectWellFormed(out)
  expectOnlyRealRequests(out, [...turn.seen, '10 minutes passed: report how it goes.'])

  const again = stamp([...out, ...reportTurn('english', 2).msgs])
  const out2 = assemble(again, { text: 'S', source: 'prepared', anchor: again.length - 20 }, THRESHOLD, {}, pointer(again, 900))
  expect(missing(out2, [...turn.seen, '12 of 12 tests pass', '10 minutes passed: report how it goes.'])).toEqual([])
  expectWellFormed(out2)
})

test('a message the person sent while the assistant worked comes back in its place, marked, once', async () => {
  const turn = reportTurn('korean', 1)
  const live = stamp(turn.msgs)
  const lines = pointer(live, 10)
  const text = '참, 주문 표는 건드리지 마.'
  // line 111 lies between message 50 (line 110) and message 51 (line 112), a tool result: the pair stays whole.
  const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, { ...lines, queued: [{ line: 111, text }] })
  expect(joined(out).includes(`[L111] (sent while you worked) ${text}`)).toBe(true)
  expectWellFormed(out)

  // inside the verbatim part the engine keeps its own copy, so none is built.
  const late = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, { ...lines, queued: [{ line: 10 + 2 * (live.length - 5) + 1, text }] })
  expect(joined(late).includes(text)).toBe(false)

  const again = stamp([...out, ...reportTurn('korean', 2).msgs])
  const out2 = assemble(again, { text: 'S', source: 'prepared', anchor: again.length - 20 }, THRESHOLD, {}, pointer(again, 900))
  expect(times(joined(out2), text)).toBe(1)
  expect(joined(out2).includes(`[L111] (already handled) ${text}`)).toBe(true)
})

test('wherever the person sent a message during the turn, it stands once after the compaction: built here before the verbatim part, the engine\'s own copy in it', async () => {
  const live = stamp(reportTurn('korean', 1).msgs)
  const lines = pointer(live, 10)
  const text = '참, 주문 표는 건드리지 마.'
  const wrong: number[] = []
  for (let line = 13; line < 10 + 2 * live.length; line += 2) {
    const report: Record<string, unknown> = {}
    const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, report, { ...lines, queued: [{ line, text }] })
    // Claude Code writes an attachment again when it stands after the first message kept verbatim, and drops it before.
    const engineKeeps = line > lines.lines[Number(report.tailCut)]! ? 1 : 0
    if (times(joined(out), text) + engineKeeps !== 1) wrong.push(line)
  }
  expect(wrong).toEqual([])
})

test('words typed while a tool ran, on the row of its result, come back when the transcript has them', async () => {
  const turn = reportTurn('english', 1)
  const live = stamp(turn.msgs.map((m, i) => (i === 50 ? { ...m, text: 'leave the orders table alone' } : m)))
  const known = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, pointer(live, 10))
  expect(joined(known).includes('[L110] (sent while you worked) leave the orders table alone')).toBe(true)
  expectWellFormed(known)
  const unknown = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {})
  expect(joined(unknown).includes('orders table alone')).toBe(false)
})

test('a user row the person never saw (a skill body) keeps only its start', async () => {
  const body = 'Base directory for this skill: /x\n' + 'instruction '.repeat(400)
  const msgs = stamp([say('user', 'first'), say('user', body), say('assistant', 'ok'), say('user', 'second'), say('assistant', 'yes'), say('user', 'third'), say('assistant', 'done')])
  const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: msgs.length }, THRESHOLD, {}, { ...pointer(msgs, 10), unseen: msgs.map((_m, i) => i === 1) })
  const kept = out.find(m => m.text.includes('Base directory'))!
  expect(kept.text.length).toBeLessThan(700)
})

describe('limits', () => {
  test('an ordinary long report is whole; only a far too long message is cut, with a long start and end, the same for Korean and English', async () => {
    for (const ch of ['x', '가']) {
      const long = ch.repeat(15_900)
      const paste = ch.repeat(40_000)
      const msgs = stamp([say('user', long), say('assistant', long), say('user', paste), say('assistant', 'ok'), say('user', 'a'), say('assistant', 'b'), say('user', 'c'), say('assistant', 'd')])
      const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: msgs.length }, 2_000_000, {}, pointer(msgs, 10))
      expect(out[1]!.text).toBe(`[L10] (already handled) ${long}`)
      expect(out[2]!.text).toBe(`[L12] ${long}`)
      expect(out[3]!.text).toBe(`[L14] (already handled) ${ch.repeat(11_000)}..[25000 chars omitted]..${ch.repeat(4_000)}`)
    }
  })

  test('a cut never splits a surrogate pair', async () => {
    const paste = 'x' + '😀'.repeat(20_000)
    const msgs = stamp([say('user', paste), say('assistant', 'ok'), say('user', 'a'), say('assistant', 'b'), say('user', 'c'), say('assistant', 'd')])
    const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: msgs.length }, 2_000_000, {})
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out[1]!.text)).toBe(false)
  })
})

describe('room', () => {
  /** `n` exchanges whose reply has `chars` characters. */
  const talk = (n: number, chars: number, tag: string) =>
    Array.from({ length: n }, (_, i) => [say('user', `${tag} question ${i}`), say('assistant', `${tag} answer ${i} ${'y'.repeat(chars)}`)]).flat()
  const tokens = (out: readonly SessionMessage[]) => out.reduce((n, m) => n + m.text.length / 2.1, 0)

  test('over the bound the oldest earlier messages give way first, this span stays whole, and the summary says so', async () => {
    const old = stamp(talk(70, 4_000, 'OLD'))
    const first = assemble(old, { text: 'S', source: 'prepared', anchor: old.length }, THRESHOLD, {}, pointer(old, 10))
    const fresh = talk(8, 4_000, 'NEW')
    const live = stamp([...first, ...fresh])
    const report: Record<string, unknown> = {}
    const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length }, THRESHOLD, report, pointer(live, 5_000))

    expect(missing(out, fresh.map(m => m.text))).toEqual([])
    expect(Number(report.messagesCutToStart)).toBeGreaterThan(0)
    expect(Number(report.messagesLeftOut)).toBeGreaterThan(0)
    expect(joined(out).includes('OLD answer 69')).toBe(true)
    expect(joined(out).includes('OLD question 0\n')).toBe(false)
    expect(out[0]!.text.includes(`${report.messagesCutToStart} of the oldest`)).toBe(true)
    expect(out[0]!.text.includes(`${report.messagesLeftOut} older ones`)).toBe(true)
  })

  test('a conversation of visible text alone still gets smaller', async () => {
    const live = stamp(talk(200, 4_000, 'CHAT'))
    const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length }, THRESHOLD, {}, pointer(live, 10))
    expect(tokens(out)).toBeLessThan(THRESHOLD * 0.5)
    expect(tokens(out)).toBeGreaterThan(THRESHOLD * 0.35)
  })

  test('one endless turn of reports alone still gets smaller, its opening message kept', async () => {
    const live = stamp([say('user', 'write the book'), ...Array.from({ length: 300 }, (_, i) => step(`t${i}`, `chapter ${i} ${'y'.repeat(2_400)}`)).flat()])
    const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 10 }, THRESHOLD, {}, pointer(live, 10))
    expect(out.some(m => m.text === 'write the book')).toBe(true)
    expect(joined(out).includes('chapter 290 ')).toBe(true)
    expect(tokens(out)).toBeLessThan(THRESHOLD * 0.5)
    expectWellFormed(out)
  })
})

test('what a rebuild of 3.9.7 left behind is read as such: seam message, step note, abbreviated replies without a pointer', async () => {
  const live = stamp([
    say('user', 'This session is being continued from a previous conversation that ran out of context. OLD'),
    say('user', '(already handled) first question'),
    say('assistant', 'first ans[...truncated...]wer'),
    say('user', '(your replies before the steps below, abbreviated)\n[L40] seam reply'),
    ...step('s1', 'going on'),
    say('user', 'real question'),
    say('user', '…[92 tool steps omitted, read L12–L408]…'),
    ...step('s2', 'visible text'),
    say('user', 'next'),
    say('assistant', 'fine'),
    say('user', 'last'),
    say('assistant', 'good'),
  ])
  const report: Record<string, unknown> = {}
  const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length }, THRESHOLD, report)

  expect(report.spanStart).toBe(4)
  expect(joined(out).includes('[L40] seam reply')).toBe(true)
  expect(out.some(m => m.role === 'user' && m.text.includes('seam reply'))).toBe(false)
  expect(joined(out).includes('92 tool steps')).toBe(false)
  expect(missing(out, ['first question', 'going on', 'real question', 'visible text'])).toEqual([])
  expectWellFormed(out)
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

test('a message of the person that mentions a tag or a notification of an agent is theirs: whole, and once', async () => {
  const pad = 'and here is why it matters to me. '.repeat(40)
  const mentions = [
    `Why did <task-notification> show up in the log? ${pad}`,
    `This came back:\n<teammate-message from="b">done</teammate-message>\n${pad}`,
    `The word idle_notification stands in the output, ${pad}`,
    `Another Claude session sent a message, you said. ${pad}`,
  ]
  const live = stamp([...mentions.flatMap((t, i) => [say('user', t), say('assistant', `answer ${i}`)]), say('user', 'go on'), say('assistant', 'done'), ...reportTurn('english', 1).msgs])
  const out = assemble(live, { text: 'S', source: 'prepared', anchor: live.length - 20 }, THRESHOLD, {}, pointer(live, 10))
  const again = stamp([...out, ...reportTurn('english', 2).msgs])
  const out2 = assemble(again, { text: 'S', source: 'prepared', anchor: again.length - 20 }, THRESHOLD, {}, pointer(again, 900))
  for (const o of [out, out2]) {
    expect(missing(o, mentions.map((t, i) => `[L${10 + 4 * i}] (already handled) ${t.trim()}`))).toEqual([])
    expect(mentions.map(t => times(joined(o), t.trim()))).toEqual([1, 1, 1, 1])
  }
})

describe('the compaction as the engine calls it', () => {
  const ROWS = 40
  const DATA = '/home/u/.claude/super-token-saver-data/.super-compact'
  const conversation = () => stamp(Array.from({ length: ROWS }, (_, i) => say(i % 2 ? 'assistant' : 'user', `${i % 2 ? 'answer' : 'question'} ${i} ${'x'.repeat(900)}`)))

  /** The engine beneath the module: a ready prepared summary, and `transcript` as what transcript-lines.js printed. */
  function engine(on: On, transcript: (msgs: readonly SessionMessage[]) => { stdout: string; isStdoutTruncated: boolean }, msgs: readonly SessionMessage[], threshold = () => THRESHOLD) {
    const written = new Map<string, string>()
    on('session.id', () => ({ value: 'sid' }))
    on('session.cwd', () => ({ value: '/p' }))
    on('session.model', () => ({ value: 'some-model' }))
    on('session.usage', () => ({ value: { context: { breakdown: { autoCompactThreshold: threshold() } } } }) as never)
    on('clock.now', () => ({ value: 0 }))
    on('env.get', () => ({ value: '/home/u' }))
    on('ui.log', () => ({ value: undefined }))
    on('fs.exists', () => ({ value: true }))
    on('fs.read', (_$, e) => ({ value: e.path.endsWith('.prepared.json') ? JSON.stringify({ status: 'ready', summary: 'PREPARED', coveredLine: 10 + 2 * (ROWS - 4) }) : 'INSTRUCTION' }))
    on('fs.write', (_$, e) => {
      written.set(e.path, e.text)
      return { value: undefined }
    })
    on('process.run', () => ({ value: { exitCode: 0, stderr: '', isStderrTruncated: false, ...transcript(msgs) } }))
    on('model.complete', () => ({ value: { isAnswered: true, text: 'IMMEDIATE', usage: {} } }) as never)
    const report = () => JSON.parse(written.get(`${DATA}/sid.json`)!) as Record<string, unknown>
    return Object.assign(report, { written })
  }
  const rowsOf = (msgs: readonly SessionMessage[]) =>
    JSON.stringify({ path: '/p/sid.jsonl', rows: msgs.map((m, i) => ({ line: 10 + 2 * i, role: m.role, head: m.text.slice(0, 120) })), queued: [{ line: 13, text: 'sent in between' }] })

  test('with the list of lines, the prepared summary, the pointers and the messages sent in between are used', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('PREPARED')).toBe(true)
    expect(missing(messages, msgs.map(m => m.text))).toEqual([])
    expect(joined(messages).includes('[L13] (already handled) sent in between')).toBe(true)
    expect(report().linePointersUnavailable).toBe(undefined)
  })

  test('with a list over 4 MiB, which the engine cuts, every message still comes back whole, without pointers, under a summary written now; the report says why', async ($, on) => {
    const msgs = conversation()
    const report = engine(on, m => ({ stdout: rowsOf(m).slice(0, 500), isStdoutTruncated: true }), msgs)
    const { messages = [] } = await $.session.compact({ trigger: 'auto', messages: msgs })
    expect(messages[0]!.text.includes('IMMEDIATE')).toBe(true)
    expect(missing(messages, msgs.map(m => m.text))).toEqual([])
    expect(/\[L\d+\]/.test(joined(messages))).toBe(false)
    expect(report().linePointersUnavailable).toBe('transcript-lines output over 4 MiB')
    expect(report().preparedFallback).toBe('transcript-unavailable')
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
    const { written } = engine(on, m => ({ stdout: rowsOf(m), isStdoutTruncated: false }), [], () => threshold)
    on('turn.start', (_$, e) => ({ turnId: e.turnId }) as never)
    await $.turn.start({ turnId: 't1' } as never)
    threshold = 967_000
    await $.turn.start({ turnId: 't2' } as never)
    expect(JSON.parse(written.get(`${DATA}/sid.engine.json`)!)).toEqual({ threshold: 967_000 })
  })
})
