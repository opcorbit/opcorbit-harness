import { describe, expect, it, vi } from 'vitest'

type Converter = (text: string) => unknown

const modulePath = '../../../features/usage/cross/codex.ts'

async function loadFromCodex(): Promise<Converter | undefined> {
  try {
    const module = await vi.importActual<{ fromCodex?: Converter }>(modulePath)
    return module.fromCodex
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Cannot find module '" + modulePath + "'")
    ) {
      return undefined
    }
    throw error
  }
}

const fromCodex = await loadFromCodex()

function converter(): Converter {
  expect(typeof fromCodex, 'Codex 用量模块应提供具名导出 fromCodex').toBe('function')
  return fromCodex!
}

function counts(input_tokens: number, cached_input_tokens: number, output_tokens: number) {
  return { input_tokens, cached_input_tokens, output_tokens }
}

const sample = {
  callId: 'C1._:-',
  taskId: '7-task.2',
  model: 'Synthetic:v1',
  stage: 'dev',
  outcome: 'accepted',
  before: counts(40, 10, 8),
  after: counts(95, 25, 20),
}

const valid = JSON.stringify(sample)
const marker = 'private-marker-synthetic'
const longId = 'A' + 'b'.repeat(95)

const receipt = {
  callId: sample.callId,
  taskId: sample.taskId,
  source: 'Codex',
  executor: 'Codex',
  model: sample.model,
  input: 55,
  cached: 15,
  output: 12,
  costMicros: null,
  currency: null,
  durationMs: null,
  stage: sample.stage,
  outcome: sample.outcome,
}

function withFields(fields: Record<string, unknown>): string {
  return JSON.stringify({ ...sample, ...fields })
}

function expectRejection(input: unknown): void {
  const convert = converter()

  try {
    convert(input as string)
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    expect(error).toHaveProperty('message', expect.stringMatching(/[\u3400-\u9fff]/u))
    expect((error as Error).message).not.toContain(marker)
    expect((error as Error).cause).toBeUndefined()
    return
  }

  expect.unreachable('非法快照应抛出中文 Error')
}

it('正常对照：原版运行器可无损解析合成快照', () => {
  expect(JSON.parse(valid)).toStrictEqual(sample)
})

describe('R5D Codex 用量快照', () => {
  it('具名转换：完整 Receipt 使用三个计数差值', () => {
    expect(converter()(valid)).toStrictEqual(receipt)
  })

  it('保留 null model、有效枚举和零差值', () => {
    const convert = converter()

    expect(
      convert(withFields({ model: null, stage: 'review', outcome: 'failed', after: sample.before })),
    ).toStrictEqual({
      ...receipt,
      model: null,
      stage: 'review',
      outcome: 'failed',
      input: 0,
      cached: 0,
      output: 0,
    })
  })

  it('接收 1 和 96 字符、最大安全整数以及缓存等于输入的差值', () => {
    const max = Number.MAX_SAFE_INTEGER
    const text = withFields({
      callId: '0',
      taskId: longId,
      model: longId,
      stage: 'rework',
      outcome: 'pending',
      before: counts(0, 0, 0),
      after: counts(max, max, max),
    })

    expect(converter()(text)).toStrictEqual({
      ...receipt,
      callId: '0',
      taskId: longId,
      model: longId,
      stage: 'rework',
      outcome: 'pending',
      input: max,
      cached: max,
      output: max,
    })
  })

  it('接受合法 JSON 空白、转义键和不同键顺序', () => {
    const reordered = {
      after: { output_tokens: 20, cached_input_tokens: 25, input_tokens: 95 },
      before: sample.before,
      outcome: sample.outcome,
      stage: sample.stage,
      model: sample.model,
      taskId: sample.taskId,
      callId: sample.callId,
    }
    const text = JSON.stringify(reordered, null, 2)
      .replace('"callId"', '"call\\u0049d"')
      .replace('Synthetic:v1', 'Synthetic\\u003av1')

    expect(converter()(' \n' + text + '\t')).toStrictEqual(receipt)
  })

  it('接受数学值为整数的 JSON 小数和指数写法', () => {
    const text = valid
      .replace('"input_tokens":95', '"input_tokens":9.50e1')
      .replace('"cached_input_tokens":25', '"cached_input_tokens":25.000')
      .replace('"output_tokens":20', '"output_tokens":2000e-2')

    expect(converter()(text)).toStrictEqual(receipt)
  })

  it.each<[string, unknown]>([
    ['非法 JSON 不泄漏原文', marker + ' is not JSON'],
    ['截断 JSON', valid.slice(0, -1)],
    ['两个 JSON 值', valid + '\n' + valid],
    ['整个会话对象', JSON.stringify({ sessionId: marker, messages: [sample] })],
    ['JSONL 会话', JSON.stringify({ type: 'session', id: marker }) + '\n' + valid],
    ['包裹快照的数组', JSON.stringify([sample])],
    ['JSON 字符串', JSON.stringify(valid)],
    ['JSON null', 'null'],
    ['原生数字参数', 1],
    ['原生 null 参数', null],
    ['原生对象参数', sample],
    ['经隐式转换的对象', { toString: () => valid }],
    ['缺少 model 键', withFields({ model: undefined })],
    ['缺少 after 键', withFields({ after: undefined })],
    ['顶层额外键', withFields({ transcript: marker })],
    ['并发的缺键和额外键', withFields({ model: undefined, transcript: marker })],
    ['顶层 __proto__ 键', valid.replace(/}$/, ',"__proto__":{}}')],
    ['顶层重复键遮盖内容', valid.replace('"model":', '"model":"' + marker + '","model":')],
    ['计数对象转义重复键', valid.replace('"input_tokens":', '"input_t\\u006fkens":0,"input_tokens":')],
    ['before 额外键', withFields({ before: { ...sample.before, prompt: marker } })],
    ['after 额外键', withFields({ after: { ...sample.after, reasoning_tokens: 1 } })],
    ['缺少计数键', withFields({ before: { input_tokens: 40, output_tokens: 8 } })],
    ['before 非对象', withFields({ before: null })],
    ['after 数组', withFields({ after: [95, 25, 20] })],
    ['stage 越界', withFields({ stage: marker })],
    ['stage 非字符串', withFields({ stage: false })],
    ['outcome 越界', withFields({ outcome: 'ACCEPTED' })],
    ['outcome 非字符串', withFields({ outcome: 1 })],
    ['callId 非字符串', withFields({ callId: 1 })],
    ['taskId 为 null', withFields({ taskId: null })],
    ['model 非字符串', withFields({ model: {} })],
    ['callId 为空', withFields({ callId: '' })],
    ['taskId 为空', withFields({ taskId: '' })],
    ['model 为空字符串', withFields({ model: '' })],
    ['callId 非法开头', withFields({ callId: '-C' })],
    ['taskId 非 ASCII', withFields({ taskId: 'T汉' })],
    ['model 含斜杠', withFields({ model: 'A/' + marker })],
    ['callId 含结尾换行', withFields({ callId: 'C\n' })],
    ['taskId 超长', withFields({ taskId: longId + 'a' })],
    ['计数为字符串', withFields({ before: { ...sample.before, input_tokens: '40' } })],
    ['计数为布尔', withFields({ after: { ...sample.after, output_tokens: true } })],
    ['计数为 null', withFields({ after: { ...sample.after, output_tokens: null } })],
    ['计数为小数', withFields({ after: counts(95, 25, 20.5) })],
    ['高精度小数不可舍入为合法计数', valid.replace('"output_tokens":20', '"output_tokens":20.00000000000000001')],
    ['正小数不可下溢为合法零值', valid.replace('"output_tokens":8', '"output_tokens":1e-400')],
    ['负小数不可下溢为合法零值', valid.replace('"output_tokens":8', '"output_tokens":-1e-400')],
    ['计数为负数', withFields({ before: counts(40, 10, -1) })],
    ['计数超过安全整数', withFields({ after: counts(Number.MAX_SAFE_INTEGER + 1, 25, 20) })],
    ['计数指数溢出', valid.replace('"output_tokens":20', '"output_tokens":1e400')],
    ['输入计数回退', withFields({ after: counts(39, 10, 20) })],
    ['缓存计数回退', withFields({ after: counts(95, 9, 20) })],
    ['输出计数回退', withFields({ after: counts(95, 25, 7) })],
    ['before 缓存超过输入', withFields({ before: counts(10, 11, 8) })],
    ['after 缓存超过输入', withFields({ after: counts(95, 96, 20) })],
    ['差值缓存超过输入但两端均合法', withFields({ after: counts(41, 12, 20) })],
  ])('拒绝%s', (_name, input) => {
    expectRejection(input)
  })
})
