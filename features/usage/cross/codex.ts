type Tool = 'Codex' | 'Orca' | 'AIG'

type Receipt = {
  callId: string
  taskId: string
  source: Tool
  executor: Tool
  model: string | null
  input: number | null
  cached: number | null
  output: number | null
  costMicros: number | null
  currency: 'CNY' | 'USD' | null
  durationMs: number | null
  stage: 'dev' | 'review' | 'rework'
  outcome: 'accepted' | 'failed' | 'pending'
}

const snapshotKeys = ['callId', 'taskId', 'model', 'stage', 'outcome', 'before', 'after'] as const
const counterKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens'] as const

type Counters = Record<(typeof counterKeys)[number], number>

function hasExactKeys<Key extends string>(
  value: unknown,
  keys: readonly Key[],
): value is Record<Key, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
  )
}

function isNonNegativeIntegerLiteral(whole: string, fraction: string, exponent: string): boolean {
  const digits = whole + fraction
  const lastNonZero = digits.search(/[1-9]0*$/)
  if (lastNonZero === -1) return true

  const trailingZeros = digits.length - lastNonZero - 1
  return !whole.startsWith('-') && Number(exponent) >= fraction.length - trailingZeros
}

function hasValidKeyAndNumberTokens(text: string): boolean {
  // 仅扫描已解析的 JSON。统计键可识别 JSON.parse 覆盖的重复键，
  // 检查数字原文可识别被舍入或下溢掩盖的小数。
  const expected = snapshotKeys.length + 2 * counterKeys.length
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"([ \t\r\n]*:)?|(-?\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/g
  let count = 0
  for (const [, colon, whole, fraction = '', exponent = '0'] of text.matchAll(tokens)) {
    if (colon !== undefined) {
      count += 1
      if (count > expected) return false
    }
    if (whole !== undefined && !isNonNegativeIntegerLiteral(whole, fraction, exponent)) {
      return false
    }
  }
  return count === expected
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value)
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isCounters(value: unknown): value is Counters {
  if (!hasExactKeys(value, counterKeys)) return false

  const { input_tokens, cached_input_tokens, output_tokens } = value
  return (
    isCounter(input_tokens) &&
    isCounter(cached_input_tokens) &&
    isCounter(output_tokens) &&
    cached_input_tokens <= input_tokens
  )
}

export function fromCodex(text: string): Receipt {
  if (typeof text !== 'string') throw new Error('用量快照必须是 JSON 文本')

  let snapshot: unknown
  try {
    snapshot = JSON.parse(text)
  } catch {
    throw new Error('用量快照不是有效的 JSON')
  }

  if (!hasExactKeys(snapshot, snapshotKeys)) throw new Error('用量快照字段不符合约定')

  const { callId, taskId, model, stage, outcome, before, after } = snapshot
  if (
    !isIdentifier(callId) ||
    !isIdentifier(taskId) ||
    (model !== null && !isIdentifier(model)) ||
    (stage !== 'dev' && stage !== 'review' && stage !== 'rework') ||
    (outcome !== 'accepted' && outcome !== 'failed' && outcome !== 'pending') ||
    !isCounters(before) ||
    !isCounters(after) ||
    !hasValidKeyAndNumberTokens(text)
  ) {
    throw new Error('用量快照字段不符合约定')
  }

  const input = after.input_tokens - before.input_tokens
  const cached = after.cached_input_tokens - before.cached_input_tokens
  const output = after.output_tokens - before.output_tokens
  if (input < 0 || cached < 0 || output < 0 || cached > input) {
    throw new Error('用量计数回退或缓存增量超过输入增量')
  }

  return {
    callId,
    taskId,
    source: 'Codex',
    executor: 'Codex',
    model,
    input,
    cached,
    output,
    costMicros: null,
    currency: null,
    durationMs: null,
    stage,
    outcome,
  }
}
