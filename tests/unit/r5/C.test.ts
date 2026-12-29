import { existsSync } from 'node:fs';
import { expect, expectTypeOf, it } from 'vitest';

type Tool = 'Codex' | 'Orca' | 'AIG';

type Run = {
  callId: string;
  taskId: string;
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
  sources: Tool[];
};

type Metric = { sum: string | null; unknown: number };
type Stats = {
  count: number;
  input: Metric;
  cached: Metric;
  output: Metric;
  total: Metric;
  uncached: Metric;
  durationMs: Metric;
  costMicros: { USD: string | null; CNY: string | null; unknown: number };
};

type Totals = typeof import('../../../features/usage/cross/totals').totals;

const modulePath = '../../../features/usage/cross/totals.ts';
const totalsModule: { totals?: Totals } | undefined = existsSync(new URL(modulePath, import.meta.url))
  ? await import(/* @vite-ignore */ modulePath)
  : undefined;
const totals = totalsModule?.totals;

function run(callId: string, fields: Partial<Run> = {}): Run {
  return {
    callId,
    taskId: 'synthetic-task',
    executor: 'Codex',
    model: null,
    input: null,
    cached: null,
    output: null,
    costMicros: null,
    currency: null,
    durationMs: null,
    stage: 'dev',
    outcome: 'accepted',
    sources: ['Codex'],
    ...fields,
  };
}

it('exports totals with the exact ledger contract', () => {
  expect(totals).toBeTypeOf('function');
  expectTypeOf<Totals>().branded.toEqualTypeOf<(runs: Run[]) => Stats>();
});

it.each([0, 2])('returns null sums with the correct unknown counts for %i empty receipts', (count) => {
  const runs = Array.from({ length: count }, (_, index) => run(String(index)));
  const noKnown = { sum: null, unknown: count };
  expect(totals?.(runs)).toStrictEqual({
    count,
    input: noKnown,
    cached: noKnown,
    output: noKnown,
    total: noKnown,
    uncached: noKnown,
    durationMs: noKnown,
    costMicros: { USD: null, CNY: null, unknown: count },
  });
});

it('aggregates each metric per call and keeps USD and CNY separate', () => {
  const runs = [
    run('mixed-1', {
      input: 20, cached: 7, output: 5, durationMs: 10, costMicros: 4, currency: 'USD',
      sources: ['Codex', 'Orca'],
    }),
    run('mixed-2', { input: 11, costMicros: 2, currency: 'CNY', outcome: 'failed' }),
    run('mixed-3', { cached: 2, output: 9, durationMs: 11, currency: 'CNY', outcome: 'pending' }),
    run('mixed-4', { input: 3, cached: 3, costMicros: 6, currency: 'USD' }),
    run('mixed-5', { output: 4, durationMs: 4, costMicros: 5, currency: 'CNY' }),
  ];
  expect(totals?.(runs)).toStrictEqual({
    count: 5,
    input: { sum: '34', unknown: 2 },
    cached: { sum: '12', unknown: 2 },
    output: { sum: '18', unknown: 2 },
    total: { sum: '25', unknown: 4 },
    uncached: { sum: '13', unknown: 3 },
    durationMs: { sum: '25', unknown: 2 },
    costMicros: { USD: '10', CNY: '7', unknown: 1 },
  });
});

it('does not combine operands observed on different calls', () => {
  const runs = [run('input-only', { input: 8 }), run('output-and-cache', { output: 4, cached: 1 })];
  expect(totals?.(runs)).toMatchObject({
    input: { sum: '8', unknown: 1 },
    cached: { sum: '1', unknown: 1 },
    output: { sum: '4', unknown: 1 },
    total: { sum: null, unknown: 2 },
    uncached: { sum: null, unknown: 2 },
  });
});

it('preserves known zero usage, duration and cost', () => {
  const runs = [run('zero', { input: 0, cached: 0, output: 0, durationMs: 0, costMicros: 0, currency: 'USD' })];
  const knownZero = { sum: '0', unknown: 0 };
  expect(totals?.(runs)).toStrictEqual({
    count: 1,
    input: knownZero,
    cached: knownZero,
    output: knownZero,
    total: knownZero,
    uncached: knownZero,
    durationMs: knownZero,
    costMicros: { USD: '0', CNY: null, unknown: 0 },
  });
});

it('counts each unpriced call once when an amount or denomination is missing', () => {
  const runs = [run('no-amount', { currency: 'USD' }), run('no-currency', { costMicros: 8 }), run('neither')];
  expect(totals?.(runs)?.costMicros).toStrictEqual({ USD: null, CNY: null, unknown: 3 });
});

it('keeps derived and accumulated integers exact above Number.MAX_SAFE_INTEGER', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const runs = [
    run('large-1', { input: max, cached: 0, output: 2, durationMs: max, costMicros: max, currency: 'USD' }),
    run('large-2', { input: max, cached: max - 1, output: max, durationMs: 2, costMicros: 2, currency: 'USD' }),
    run('large-3', { input: max, cached: max, costMicros: 0, currency: 'CNY' }),
    run('large-4', { input: 5, cached: 2 }),
  ];
  expect(totals?.(runs)).toStrictEqual({
    count: 4,
    input: { sum: '27021597764222978', unknown: 0 },
    cached: { sum: '18014398509481983', unknown: 0 },
    output: { sum: '9007199254740993', unknown: 2 },
    total: { sum: '27021597764222975', unknown: 2 },
    uncached: { sum: '9007199254740995', unknown: 0 },
    durationMs: { sum: '9007199254740993', unknown: 2 },
    costMicros: { USD: '9007199254740993', CNY: '0', unknown: 1 },
  });
});
