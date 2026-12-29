import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

type ParseReceipts = (text: string) => unknown;

const modulePath = '../../../features/usage/cross/receipts.ts';
const parserModule = existsSync(new URL(modulePath, import.meta.url))
  ? await vi.importActual<{ parseReceipts?: ParseReceipts }>(modulePath)
  : undefined;
const namedParser = parserModule?.parseReceipts;
const parseReceipts: ParseReceipts = namedParser ?? (() => undefined);

const receipt = {
  callId: 'call.synthetic:1',
  taskId: 'task_synthetic-1',
  source: 'Codex',
  executor: 'Orca',
  model: 'model.synthetic',
  input: 12,
  cached: 3,
  output: 5,
  costMicros: 100,
  currency: 'CNY',
  durationMs: 500,
  stage: 'dev',
  outcome: 'accepted',
} as const;

const batch = (changes: Record<string, unknown> = {}) =>
  JSON.stringify([{ ...receipt, ...changes }]);

describe('原版也应通过的合成数据对照', () => {
  it('控制样本是合法 JSON，并能区分已知零和未知值', () => {
    expect(JSON.parse(batch({ input: 0, cached: null }))).toStrictEqual([
      { ...receipt, input: 0, cached: null },
    ]);
  });

  it('合成原始日志不是 JSON 数组', () => {
    expect(() => JSON.parse('synthetic log: input=12')).toThrow(SyntaxError);
    expect(Array.isArray(JSON.parse(JSON.stringify(receipt)))).toBe(false);
  });
});

describe('跨工具回执导入', () => {
  it('提供具名解析入口', () => {
    expect(namedParser).toBeTypeOf('function');
  });

  it('按原顺序返回字段完整的回执，保留未知值、零和全部枚举选项', () => {
    const unknown = {
      ...receipt,
      callId: '2',
      source: 'Orca',
      executor: 'AIG',
      model: null,
      input: null,
      cached: null,
      output: null,
      costMicros: null,
      currency: null,
      durationMs: null,
      stage: 'review',
      outcome: 'failed',
    };
    const zero = {
      ...receipt,
      callId: '3',
      source: 'AIG',
      executor: 'Codex',
      input: 0,
      cached: 0,
      output: 0,
      costMicros: 0,
      currency: 'USD',
      durationMs: 0,
      stage: 'rework',
      outcome: 'pending',
    };
    const expected = [receipt, unknown, zero];
    expect(parseReceipts(JSON.stringify(expected))).toStrictEqual(expected);
  });

  it('接受文本与批量的精确上限，也接受单条以及外围 JSON 空白', () => {
    const single = batch();
    expect(parseReceipts(single.padEnd(1_000_000))).toStrictEqual([receipt]);
    const fullBatch = Array.from({ length: 500 }, (_, index) => ({
      ...receipt,
      callId: `synthetic-${index}`,
    }));
    expect(parseReceipts(JSON.stringify(fullBatch))).toStrictEqual(fullBatch);
    expect(parseReceipts(` \n\t${single}\r `)).toStrictEqual([receipt]);
  });

  it('接受标识边界及大小写、允许的标点和首位数字', () => {
    const values = {
      callId: 'A',
      taskId: `9${'a'.repeat(95)}`,
      model: 'M1.a_b:c-d',
    };
    expect(parseReceipts(batch(values))).toStrictEqual([{ ...receipt, ...values }]);
  });

  it('以 JSON 解码后的键与标识值校验合法转义', () => {
    const text = batch().replace('callId', 'call\\u0049d').replace('synthetic:1', 'synthetic\\u003a1');
    expect(parseReceipts(text)).toStrictEqual([receipt]);
  });

  it('接受最大安全整数、相等的缓存量及等价的 JSON 数字写法', () => {
    const maximum = Number.MAX_SAFE_INTEGER;
    const values = {
      ...receipt,
      input: maximum,
      cached: maximum,
      output: maximum,
      costMicros: maximum,
      durationMs: maximum,
    };
    expect(parseReceipts(JSON.stringify([values]))).toStrictEqual([values]);
    const powers = batch()
      .replace('"input":12', '"input":1.20e1')
      .replace('"cached":3', '"cached":30e-1');
    expect(parseReceipts(powers)).toStrictEqual([receipt]);
  });

  it.each([
    ['原始日志', 'synthetic log: input=12'],
    ['坏 JSON', '[{"callId":"synthetic-private"'],
    ['对象顶层', JSON.stringify(receipt)],
    ['null 顶层', 'null'],
    ['空数组', '[]'],
    ['超批量', JSON.stringify(Array.from({ length: 501 }, () => receipt))],
    ['超字符数', batch().padEnd(1_000_001)],
    ['null 元素', '[null]'],
    ['数组元素', '[[]]'],
    ['数字元素', '[1]'],
  ])('拒绝%s', (_label, text) => {
    expect(() => parseReceipts(text)).toThrow(Error);
  });

  it('不会把非字符串隐式转换为输入文本', () => {
    let converted = false;
    const value = {
      toString() {
        converted = true;
        return batch();
      },
    };
    expect(() => parseReceipts(value as unknown as string)).toThrow(Error);
    expect(converted).toBe(false);
  });

  it.each(Object.keys(receipt))('缺少必需键 %s 时拒绝', (field) => {
    const incomplete: Record<string, unknown> = { ...receipt };
    delete incomplete[field];
    expect(() => parseReceipts(JSON.stringify([incomplete]))).toThrow(Error);
  });

  it.each([
    ['未知键', batch({ synthetic_private_key: 1 })],
    ['原型名称键', batch().replace(/}\]$/, ',"__proto__":{}}]')],
    ['重复键', batch().replace('"input":12', '"input":99,"input":12')],
    ['转义后重复键', batch().replace('"input":12', '"in\\u0070ut":99,"input":12')],
    ['覆盖结构值的重复键', batch().replace('"input":12', '"input":{"synthetic":99},"input":12')],
  ])('拒绝%s', (_label, text) => {
    expect(() => parseReceipts(text)).toThrow(Error);
  });

  it.each(['callId', 'taskId', 'model'])('%s 严格校验字符与长度', (field) => {
    for (const value of ['', '.start', 'a/b', 'a b', 'a\n', 'a\r', 'a\0', 'a中', 'Ａ', 'a'.repeat(97), 1, false]) {
      expect(() => parseReceipts(batch({ [field]: value }))).toThrow(Error);
    }
    if (field !== 'model') {
      expect(() => parseReceipts(batch({ [field]: null }))).toThrow(Error);
    }
  });

  it.each([
    ['source', 'codex'],
    ['executor', 'Orca '],
    ['executor', null],
    ['currency', 'EUR'],
    ['currency', 'usd'],
    ['stage', 'DEV'],
    ['outcome', 'success'],
  ])('拒绝 %s 的枚举外取值 %s', (field, value) => {
    expect(() => parseReceipts(batch({ [field]: value }))).toThrow(Error);
  });

  it.each(['input', 'cached', 'output', 'costMicros', 'durationMs'])('%s 拒绝异常数字或其他类型', (field) => {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', true, [], {}]) {
      expect(() => parseReceipts(batch({ [field]: value }))).toThrow(Error);
    }
  });

  it.each(['1.0000000000000001', '9007199254740991.1', '1e400', '-1e-400', '1e-400'])(
    '拒绝无法表示为安全整数的原文数字 %s',
    (literal) => {
      const text = batch().replace('"output":5', `"output":${literal}`);
      expect(() => parseReceipts(text)).toThrow(Error);
    },
  );

  it.each([
    { input: null, cached: 0 },
    { input: 1, cached: 2 },
    { costMicros: 0, currency: null },
    { costMicros: null, currency: 'CNY' },
  ])('拒绝字段关系错误 %#', (values) => {
    expect(() => parseReceipts(batch(values))).toThrow(Error);
  });

  it('批次第二条失败时只给出位置和固定字段，随后仍可独立解析有效批次', () => {
    const invalid = { ...receipt, callId: 'synthetic-id', model: 'synthetic/value' };
    const parseInvalid = () => parseReceipts(JSON.stringify([receipt, invalid]));
    expect(parseInvalid).toThrow(Error);
    expect(parseInvalid).toThrow(/第\s*2\s*条.*model/);
    expect(parseInvalid).toThrow(/^[\p{Script=Han}\d\s：:，、。()（）]*model[\p{Script=Han}\d\s：:，、。()（）]*$/u);
    expect(parseReceipts(batch())).toStrictEqual([receipt]);
  });

  it.each([
    '[synthetic-private]',
    'synthetic-private',
    batch({ synthetic_private_key: 'synthetic-private' }),
    batch({ callId: 'synthetic/private' }),
  ])('错误不带入输入文字或原生 JSON 异常详情 %#', (text) => {
    const parseInvalid = () => parseReceipts(text);
    expect(parseInvalid).toThrow(Error);
    expect(parseInvalid).not.toThrow(/synthetic|JSON\.parse|Unexpected|SyntaxError/);
  });
});
