type Tool = 'Codex' | 'Orca' | 'AIG';

type Receipt = {
  callId: string;
  taskId: string;
  source: Tool;
  executor: Tool;
  model: string | null;
  input: number | null;
  cached: number | null;
  output: number | null;
  costMicros: number | null;
  currency: 'CNY' | 'USD' | null;
  durationMs: number | null;
  stage: 'dev' | 'review' | 'rework';
  outcome: 'accepted' | 'failed' | 'pending';
};

type Field = keyof Receipt;

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value);
}

function isNullableCount(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function oneOf<const T extends string | null>(...choices: T[]) {
  return (value: unknown): value is T => choices.some((choice) => choice === value);
}

const isTool = oneOf('Codex', 'Orca', 'AIG');

const validators = {
  callId: isIdentifier,
  taskId: isIdentifier,
  source: isTool,
  executor: isTool,
  model: (value: unknown): value is string | null => value === null || isIdentifier(value),
  input: isNullableCount,
  cached: isNullableCount,
  output: isNullableCount,
  costMicros: isNullableCount,
  currency: oneOf('CNY', 'USD', null),
  durationMs: isNullableCount,
  stage: oneOf('dev', 'review', 'rework'),
  outcome: oneOf('accepted', 'failed', 'pending'),
} satisfies { [K in Field]: (value: unknown) => value is Receipt[K] };

const fields = Object.keys(validators) as Field[];

function invalid(index: number, field: Field | '字段' | '数字字段' | '结构'): never {
  throw new Error(`第 ${index + 1} 条回执 ${field} 无效`);
}

function assertReceipt(value: unknown, index: number): asserts value is Receipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(index, '结构');
  }

  const record = value as Record<string, unknown>;
  for (const field of fields) {
    if (!Object.hasOwn(record, field) || !validators[field](record[field])) {
      invalid(index, field);
    }
  }
  if (Object.keys(record).length !== fields.length) {
    invalid(index, '字段');
  }
}

function validateReceipt(value: unknown, index: number): Receipt {
  assertReceipt(value, index);

  const { cached, input, costMicros, currency } = value;
  if (cached !== null && (input === null || cached > input)) {
    invalid(index, 'cached');
  }
  if ((costMicros === null) !== (currency === null)) {
    invalid(index, 'currency');
  }
  return value;
}

function isExactInteger(literal: string): boolean {
  const [coefficient = '', exponent = '0'] = literal.split(/[eE]/);
  const decimalPlaces = coefficient.split('.')[1]?.length ?? 0;
  const fractionLength = decimalPlaces - Number(exponent);
  if (fractionLength <= 0) {
    return true;
  }

  const digits = coefficient.replace(/[-.]/g, '');
  return !/[1-9]/.test(digits.slice(-fractionLength));
}

function checkJsonTokens(text: string): void {
  // The decoded shapes are flat. Inspect the original tokens for overwritten
  // keys and fractional digits erased by JSON.parse number rounding.
  const tokens = /"|[{}:\[]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  let row = 0;
  let fieldCount = 0;

  for (let match = tokens.exec(text); match !== null; match = tokens.exec(text)) {
    switch (match[0]) {
      case '"': {
        let end = tokens.lastIndex;
        while (text[end] !== '"') {
          end += text[end] === '\\' ? 2 : 1;
        }
        tokens.lastIndex = end + 1;
        break;
      }
      case '{':
      case '[':
        if (fieldCount !== 0) {
          invalid(row, '字段');
        }
        break;
      case ':':
        fieldCount++;
        break;
      case '}':
        if (fieldCount !== fields.length) {
          invalid(row, '字段');
        }
        row++;
        fieldCount = 0;
        break;
      default:
        if (!isExactInteger(match[0])) {
          invalid(row, '数字字段');
        }
    }
  }
}

export function parseReceipts(text: string): Receipt[] {
  if (typeof text !== 'string' || text.length > 1_000_000) {
    throw new Error('回执文本无效');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('回执文本格式无效');
  }

  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 500) {
    throw new Error('回执批次无效');
  }

  const receipts = parsed.map(validateReceipt);
  checkJsonTokens(text);
  return receipts;
}
