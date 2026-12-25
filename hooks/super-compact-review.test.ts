import { expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'
import { anchorFromCovered as anchorOf, assemble, type Exchange, type TranscriptPointer } from './super-compact'

/** Inputs of the review of the smaller start: each fails until the fault it names is mended. */

let handles = 0
const say = (role: 'user' | 'assistant', text: string): SessionMessage => ({ role, text, toolUses: [], handle: `h${handles++}` })
const step = (id: string): SessionMessage[] => [
  { role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: {} } as SessionMessage['toolUses'][number]], handle: `h${handles++}` },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: 'out', isError: false }], handle: `h${handles++}` },
]
const pointer = (lines: (number | undefined)[], typed: number[], exchanges: Exchange[] = []): TranscriptPointer => ({
  path: '/p/s.jsonl', lines, typed: lines.map((_l, i) => typed.includes(i)), queued: [], exchanges,
})

test('a request that got a first reply and is still worked on is not called history', async () => {
  // "started, I report when it is done" closes the turn; the work goes on for hours behind it.
  const msgs = [say('user', 'migrate all twelve tables'), say('assistant', 'Started. I report when all twelve are done.'), ...step('t0'), ...step('t1')]
  const open: Exchange = { person: [{ line: 10, text: msgs[0]!.text }], answer: { line: 12, text: msgs[1]!.text } }
  const out = assemble(msgs, { text: '## B\n- open requests: "migrate all twelve tables": 3 of 12 done', source: 'prepared', anchor: 4, coveredLine: 17 }, {}, pointer([10, 12, 14, 16, 18, 20], [0], [open]))
  const note = out[0]!.text.slice(out[0]!.text.indexOf('The messages right below'))
  expect(/open request/i.test(note)).toBe(true)
})

test('a message of the person whose row is not known stays when it stands behind the last covered one', async () => {
  const msgs = [say('user', 'old'), say('assistant', 'done'), say('user', 'the newest request')]
  const last = assemble(msgs, { text: 'S', source: 'prepared', anchor: anchorOf([10, 12, undefined], 12), coveredLine: 12 }, {}, pointer([10, 12, undefined], [0]))
  expect(last.some(m => m.text === 'the newest request')).toBe(true)

  const more = [...msgs, ...step('t0')]
  const lines = [10, 12, undefined, 16, 18]
  const between = assemble(more, { text: 'S', source: 'prepared', anchor: anchorOf(lines, 12), coveredLine: 12 }, {}, pointer(lines, [0]))
  expect(between.some(m => m.text === 'the newest request')).toBe(true)
})

test('a short answer is not taken for one behind the boundary because its word stands there too', async () => {
  const msgs = [say('user', 'shall we?'), say('assistant', 'Yes.'), ...step('t0'), say('assistant', 'Yes. The second part is merged as well.')]
  const asked: Exchange = { person: [{ line: 10, text: 'shall we?' }], answer: { line: 12, text: 'Yes.' } }
  const out = assemble(msgs, { text: 'S', source: 'prepared', anchor: 2, coveredLine: 13 }, {}, pointer([10, 12, 14, 16, 18], [0], [asked]))
  expect(out[2]!.text).toBe('[L12] Yes.')
})
