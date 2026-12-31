import { expect, test } from 'claude-code/testing'
import type { ModelCompleteResult, SessionMessage } from 'claude-code'
import {
  alignLines,
  anchorFromCovered,
  estimateTokens,
  immediateAnchor,
  summarizeMessages,
  summaryRequest,
  type Complete,
} from './super-compact'

const HEAD = 'This session is being continued from a previous conversation that ran out of context.'

const user = (text: string, handle: string): SessionMessage => ({ role: 'user', text, toolUses: [], handle })
const reply = (text: string, handle: string, toolId?: string, input: Record<string, unknown> = { command: 'ls' }): SessionMessage => ({
  role: 'assistant',
  text,
  toolUses: toolId ? [{ tool_use_id: toolId, tool: 'Bash', input } as SessionMessage['toolUses'][number]] : [],
  handle,
})
const result = (toolId: string, text: string, handle: string): SessionMessage => ({
  role: 'user',
  text: '',
  toolUses: [],
  toolResults: [{ tool_use_id: toolId, text, isError: false }],
  handle,
})

/** `n` plain user/reply exchanges, oldest first: handles u0,a0,u1,a1,… */
function exchanges(n: number): SessionMessage[] {
  const msgs: SessionMessage[] = []
  for (let i = 0; i < n; i++) {
    msgs.push(user(`question ${i} ` + 'x'.repeat(600), `u${i}`))
    msgs.push(reply(`answer ${i} ` + 'y'.repeat(300), `a${i}`))
  }
  return msgs
}

/** One human turn: the question, `steps` tool calls with big results (`quiet`: without a word before them), and a final answer. */
function longTurn(steps: number, resultChars: number, quiet = false): SessionMessage[] {
  const msgs: SessionMessage[] = [user('run everything', 'h0')]
  for (let i = 0; i < steps; i++) {
    msgs.push(reply(quiet ? '' : `step ${i} ` + 'w'.repeat(300), `a${i}`, `t${i}`, { command: 'c'.repeat(900) }))
    msgs.push(result(`t${i}`, 'z'.repeat(resultChars), `r${i}`))
  }
  msgs.push(reply('FINAL ANSWER', 'hz'))
  return msgs
}

test('anchorFromCovered is behind the last message known to be covered: one without a line is not dropped', async () => {
  // was 3: the third message is neither in the summary nor behind it, and nothing else would bring it back.
  expect(anchorFromCovered([10, 12, undefined, 16], 12)).toBe(2)
  expect(anchorFromCovered([10, 12, undefined], 12)).toBe(2)
  expect(anchorFromCovered([10, undefined, 12, 16], 12)).toBe(3)
  expect(anchorFromCovered([10, 12, 14], 20)).toBe(3)
  expect(anchorFromCovered([undefined, 50], 10)).toBe(0)
  // a tool row out of order: the message on line 30 is past the summary, whatever stands behind it.
  expect(anchorFromCovered([10, 26, 30, 28, 32], 28)).toBe(2)
  expect(anchorFromCovered([], 10)).toBe(0)
})

test('alignLines takes the next unused row of the same role whose head starts with the text', async () => {
  const msgs = [
    user('again', 'h0'),
    reply('the reply  spans\nseveral blocks', 'h1'),
    user('again', 'h2'),
    user('never written', 'h3'),
    result('t1', 'r', 'h4'),
  ]
  const rows = [
    { line: 3, role: 'user' as const, head: 'again' },
    { line: 4, role: 'assistant' as const, head: 'the reply spans' },
    { line: 5, role: 'assistant' as const, head: 'several blocks' },
    { line: 6, role: 'assistant' as const, head: 'again' },
    { line: 9, role: 'user' as const, head: 'again' },
  ]
  expect(alignLines(msgs, rows)).toEqual([3, undefined, 9, undefined, undefined])
  const joined = [reply('the reply spans several blocks', 'h1')]
  expect(alignLines(joined, [{ line: 4, role: 'assistant', head: 'the reply spans several blocks and more' }])).toEqual([4])
})

test('estimateTokens follows the measured ratios: ~2.1 ASCII chars per token, ~1.35 tokens per other char', async () => {
  expect(estimateTokens('a'.repeat(2100))).toBeGreaterThanOrEqual(990)
  expect(estimateTokens('a'.repeat(2100))).toBeLessThanOrEqual(1010)
  expect(estimateTokens('가'.repeat(100))).toBeGreaterThanOrEqual(130)
  expect(estimateTokens('가'.repeat(100))).toBeLessThanOrEqual(140)
})

// ───────────────────────────── immediate summary ─────────────────────────────

const answered = (text: string) => ({ isAnswered: true, text, usage: {} }) as unknown as ModelCompleteResult
const refused = (status: number) => ({ isAnswered: false, reason: 'api-error', status, usage: {} }) as unknown as ModelCompleteResult

test('the immediate tail is the last 5% of the conversation and starts on a step boundary', async () => {
  const msgs = longTurn(60, 2_000)
  const anchor = immediateAnchor(msgs)

  expect(anchor).toBeGreaterThan(msgs.length * 0.9)
  expect(anchor < msgs.length).toBe(true)
  // never on a tool result: its call would be summarized and the result kept verbatim alone.
  expect(msgs[anchor]!.role).toBe('assistant')
})

test('the immediate summary drops the LAST SEEN line the instruction asks for', async () => {
  const report: Record<string, unknown> = {}
  const complete: Complete = async () => answered('## A\nold\n## B\nnew\nLAST SEEN: the last line')

  expect(await summarizeMessages(exchanges(3), 'INSTRUCTION', complete, report)).toBe('## A\nold\n## B\nnew')
  expect(report.immediateRequests).toBe(1)
  expect(report.immediateCut).toBe(undefined)
})

test('a summary without its closing line was cut, and the report says so', async () => {
  const report: Record<string, unknown> = {}
  const complete: Complete = async () => answered('## A\nold\n## B\n- work in fli')

  expect(await summarizeMessages(exchanges(3), 'INSTRUCTION', complete, report)).toBe(undefined)
  expect(report.immediateCut).toBe(true)
})

test('B3 an incomplete split stops before the newer half can acknowledge it', async () => {
  const report: Record<string, unknown> = {}
  let calls = 0
  const complete: Complete = async () => ++calls === 1 ? refused(400) : answered(calls === 2 ? 'cut' : 'SUMMARY\nLAST SEEN: x')
  expect(await summarizeMessages(exchanges(8), 'INSTRUCTION', complete, report)).toBe(undefined)
  expect(calls).toBe(2)
  expect(report.immediateCut).toBe(true)
})

test('a request refused as too long is split, the older half carried as a continuation summary', async () => {
  const msgs = exchanges(8)
  const prompts: string[] = []
  const limit = summaryRequest(msgs, 'INSTRUCTION').length * 0.7
  const complete: Complete = async prompt => {
    prompts.push(prompt)
    return prompt.length > limit ? refused(400) : answered(`SUMMARY ${prompts.length}\nLAST SEEN: x`)
  }
  const report: Record<string, unknown> = {}

  const text = await summarizeMessages(msgs, 'INSTRUCTION', complete, report)

  expect(text).toBe('SUMMARY 3')
  expect(prompts.length).toBe(3)
  // the newer half's request opens with the older half's summary as a continuation message.
  expect(prompts[2]!.includes(`${HEAD}\n\nSUMMARY 2`)).toBe(true)
  expect(prompts[2]!.includes('question 0 ')).toBe(false)
  expect(prompts[2]!.includes('question 7 ')).toBe(true)
})

test('any other refusal gives no summary and no split', async () => {
  const report: Record<string, unknown> = {}
  let calls = 0
  const complete: Complete = async () => (calls++, refused(529))

  expect(await summarizeMessages(exchanges(8), 'INSTRUCTION', complete, report)).toBe(undefined)
  expect(calls).toBe(1)
  expect(report.immediateFailure).toBe('api-error 529')
})

