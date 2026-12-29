import { describe, expect, it } from 'vitest';
import { formatCurrencyMap, formatMicrosMoney } from '@features/usage/model';

describe('R4I US-066/067 usage money display', () => {
  it.each([
    [0, '¥0.00'],
    [-0, '¥0.00'],
    [4_999, '¥0.00'],
    [-4_999, '¥0.00'],
    [5_000, '¥0.01'],
    [-5_000, '¥-0.01'],
    [1_004_999, '¥1.00'],
    [1_005_000, '¥1.01'],
    [1_005_001, '¥1.01'],
    [-1_004_999, '¥-1.00'],
    [-1_005_000, '¥-1.01'],
    [-1_005_001, '¥-1.01'],
    [995_000, '¥1.00'],
    [9_007_199_254_734_999, '¥9007199254.73'],
    [9_007_199_254_735_000, '¥9007199254.74'],
    [Number.MAX_SAFE_INTEGER, '¥9007199254.74'],
    [Number.MIN_SAFE_INTEGER, '¥-9007199254.74'],
  ])('formats %s safe micros as %s', (micros, expected) => {
    expect(formatMicrosMoney(micros)).toBe(expected);
  });

  it.each([1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'displays an unavailable amount for invalid micros %s',
    (micros) => {
      expect(formatMicrosMoney(micros, 'USD')).toBe('$—');
    },
  );

  it('leaves a null single amount as the multi-currency label', () => {
    expect(formatMicrosMoney(null)).toBe('多币种分列');
  });

  const costsByCurrency: Parameters<typeof formatCurrencyMap>[0] = {
    CNY: {
      currency: 'CNY',
      settledCostMicros: 1_005_000,
      heldReservationMicros: -4_999,
      unknownCostUpperBoundMicros: 5_000,
      worstCaseExposureMicros: 1_010_000,
    },
    USD: {
      currency: 'USD',
      settledCostMicros: 2_675_000,
      heldReservationMicros: 1_005_000,
      unknownCostUpperBoundMicros: 0,
      worstCaseExposureMicros: 3_680_000,
    },
  };

  it('rounds settled, held and unknown amounts separately in active currency order', () => {
    expect(formatCurrencyMap(costsByCurrency, 'settledCostMicros', ['CNY', 'USD']))
      .toBe('¥1.01 + $2.68');
    expect(formatCurrencyMap(costsByCurrency, 'heldReservationMicros', ['USD', 'CNY']))
      .toBe('$1.01 + ¥0.00');
    expect(formatCurrencyMap(costsByCurrency, 'unknownCostUpperBoundMicros', ['USD', 'CNY']))
      .toBe('$0.00 + ¥0.01');
  });

  it('keeps the available currency visible when another amount is invalid', () => {
    const invalidCosts: typeof costsByCurrency = {
      ...costsByCurrency,
      USD: { ...costsByCurrency.USD, settledCostMicros: Infinity },
    };
    expect(formatCurrencyMap(invalidCosts, 'settledCostMicros', ['USD', 'CNY']))
      .toBe('$— + ¥1.01');
  });

  it('omits inactive currencies and preserves the distinct empty labels', () => {
    expect(formatCurrencyMap(costsByCurrency, 'unknownCostUpperBoundMicros', ['USD']))
      .toBe('$0.00');
    expect(formatCurrencyMap(costsByCurrency, 'settledCostMicros', [])).toBe('—');
    expect(formatCurrencyMap(costsByCurrency, 'heldReservationMicros', [])).toBe('—');
    expect(formatCurrencyMap(costsByCurrency, 'unknownCostUpperBoundMicros', []))
      .toBe('无未知敞口');
  });
});
