import { existsSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';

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
type Run = Omit<Receipt, 'source'> & { sources: Tool[] };
type Delivery = {
  tasks: number;
  accepted: number;
  failed: number;
  pending: number;
  reworkCalls: number;
  tokensPerAccepted: string | null;
};

type Efficiency = (runs: Run[]) => Delivery;
type ActualEfficiency = typeof import('../../../features/usage/cross/efficiency').efficiency;
expectTypeOf<Parameters<ActualEfficiency>>().toEqualTypeOf<[runs: Run[]]>();
expectTypeOf<ReturnType<ActualEfficiency>>().toEqualTypeOf<Delivery>();

const modulePath = '../../../features/usage/cross/efficiency.ts';
const { efficiency } = existsSync(new URL(modulePath, import.meta.url))
  ? (await import(/* @vite-ignore */ modulePath) as { efficiency?: Efficiency })
  : {};

function run(callId: string, taskId: string, overrides: Partial<Run> = {}): Run {
  return {
    callId,
    taskId,
    sources: ['Codex'],
    executor: 'Codex',
    model: null,
    input: 0,
    cached: null,
    output: 0,
    costMicros: null,
    currency: null,
    durationMs: null,
    stage: 'dev',
    outcome: 'accepted',
    ...overrides,
  };
}

describe('efficiency', () => {
  it('groups special task IDs by outcome precedence and charges every call once in either order', () => {
    const runs = [
      run('a-dev', '__proto__', { outcome: 'failed', input: 5, output: 2, cached: 2 }),
      run('a-review', '__proto__', {
        stage: 'review', input: 11, output: 3, sources: ['Orca', 'AIG'], executor: 'AIG',
      }),
      run('a-rework', '__proto__', { stage: 'rework', input: 17, output: 5 }),
      run('a-pending', '__proto__', { stage: 'review', outcome: 'pending', input: 5, output: 1 }),
      run('b-rework', 'constructor', { stage: 'rework', outcome: 'pending', input: 9, output: 1 }),
      run('b-review', 'constructor', { stage: 'review', outcome: 'failed', input: 7, output: 4 }),
      run('c-dev', 'toString', { outcome: 'failed', input: 6, output: 2 }),
      run('d-dev', '', { input: 7, output: 4 }),
    ];
    const expected: Delivery = {
      tasks: 4, accepted: 2, failed: 1, pending: 1, reworkCalls: 2, tokensPerAccepted: '44.50',
    };

    expect(efficiency?.(runs)).toEqual(expected);
    expect(efficiency?.(runs.toReversed())).toEqual(expected);
    expect(efficiency?.([...runs.slice(3), ...runs.slice(0, 3)])).toEqual(expected);
  });

  it.each([
    { outcome: 'failed', input: null, output: 5 },
    { outcome: 'pending', input: 5, output: null },
  ] as const)('returns null for unknown tokens on a $outcome call even with an accepted task', (call) => {
    const runs = [
      run('accepted', 'accepted', { input: 10, output: 5 }),
      run('other', 'other', { ...call, cached: 0, stage: 'rework' }),
    ];

    expect(efficiency?.(runs)).toEqual({
      tasks: 2,
      accepted: 1,
      failed: Number(call.outcome === 'failed'),
      pending: Number(call.outcome === 'pending'),
      reworkCalls: 1,
      tokensPerAccepted: null,
    });
  });

  it('returns counts and a null ratio when no task was accepted', () => {
    const runs = [
      run('failed', 'failed', { outcome: 'failed', input: 7 }),
      run('pending', 'pending', { outcome: 'pending', output: 2 }),
    ];

    expect(efficiency?.(runs)).toEqual({
      tasks: 2, accepted: 0, failed: 1, pending: 1, reworkCalls: 0, tokensPerAccepted: null,
    });
  });

  it('returns zero counts and a null ratio for an empty batch', () => {
    expect(efficiency?.([])).toEqual({
      tasks: 0, accepted: 0, failed: 0, pending: 0, reworkCalls: 0, tokensPerAccepted: null,
    });
  });

  it('keeps known zero tokens distinct from unknown tokens', () => {
    expect(efficiency?.([run('zero', 'zero')])).toEqual({
      tasks: 1, accepted: 1, failed: 0, pending: 0, reworkCalls: 0, tokensPerAccepted: '0.00',
    });
  });

  it('preserves precision when the sums exceed the safe integer range', () => {
    const runs = [
      run('large-1', 'large-1', { input: Number.MAX_SAFE_INTEGER, output: 2 }),
      run('large-2', 'large-2', { input: Number.MAX_SAFE_INTEGER, output: 1 }),
    ];

    expect(efficiency?.(runs)?.tokensPerAccepted).toBe('9007199254740992.50');
  });

  it.each([
    [1, 7, '0.14'],
    [1, 8, '0.13'],
    [1, 6, '0.17'],
    [199, 200, '1.00'],
  ])('formats %i tokens over %i accepted tasks as %s', (tokens, accepted, expected) => {
    const runs = Array.from({ length: accepted }, (_, index) =>
      run(`call-${index}`, `task-${index}`, { input: index === 0 ? tokens : 0 }),
    );

    expect(efficiency?.(runs)?.tokensPerAccepted).toBe(expected);
  });
});
