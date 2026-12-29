import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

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
type Reconcile = (rows: Receipt[]) => { runs: Run[]; conflicts: string[] };

const modulePath = '../../../features/usage/cross/reconcile.ts';
// A baseline without the module still executes the behavior assertions.
const ledger: { reconcile?: Reconcile } | undefined = existsSync(
  new URL(modulePath, import.meta.url),
)
  ? await import(modulePath)
  : undefined;

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    callId: 'call-1',
    taskId: 'task-1',
    executor: 'Codex',
    source: 'Codex',
    model: 'synthetic-model',
    input: 12,
    cached: 4,
    output: 8,
    costMicros: 100,
    currency: 'USD',
    durationMs: 21,
    stage: 'dev',
    outcome: 'accepted',
    ...overrides,
  };
}

function expectedRun({ source, ...fields }: Receipt, sources: Tool[] = [source]): Run {
  return { ...fields, sources };
}

const unknownUsage = {
  model: null,
  input: null,
  cached: null,
  output: null,
  costMicros: null,
  currency: null,
  durationMs: null,
} satisfies Partial<Receipt>;

describe('cross-tool usage reconciliation', () => {
  it('returns empty output for empty input', () => {
    expect(ledger?.reconcile?.([])).toStrictEqual({ runs: [], conflicts: [] });
  });

  it('counts a Codex call once across direct, Orca, and AIG receipts', () => {
    const direct = receipt({ ...unknownUsage, input: 12, cached: 0, output: 8 });
    const relayed = receipt({
      ...unknownUsage,
      source: 'Orca',
      model: 'synthetic-model',
      costMicros: 0,
      currency: 'USD',
    });
    const audit = receipt({ ...unknownUsage, source: 'AIG', durationMs: 21 });
    const rows = [relayed, direct, audit, { ...relayed }, { ...direct }];

    const expected = {
      runs: [expectedRun(receipt({ cached: 0, costMicros: 0 }), ['AIG', 'Codex', 'Orca'])],
      conflicts: [],
    };

    expect(ledger?.reconcile?.(rows)).toStrictEqual(expected);
    expect(ledger?.reconcile?.([...rows].reverse())).toStrictEqual(expected);
  });

  it('keeps all-null fields and separates identical call IDs across executors', () => {
    const orca = receipt({ ...unknownUsage, executor: 'Orca', source: 'Orca' });
    const codex = receipt({ ...unknownUsage, source: 'Orca' });
    const aig = receipt({ ...unknownUsage, executor: 'AIG', source: 'Orca' });

    expect(ledger?.reconcile?.([orca, codex, aig])).toStrictEqual({
      runs: [expectedRun(aig), expectedRun(codex), expectedRun(orca)],
      conflicts: [],
    });
  });

  const disagreements = {
    taskId: { taskId: 'task-2' },
    model: { model: 'other-synthetic-model' },
    input: { input: 0 },
    cached: { cached: 0 },
    output: { output: 0 },
    costMicros: { costMicros: 0 },
    currency: { currency: 'CNY' },
    durationMs: { durationMs: 0 },
    stage: { stage: 'review' },
    outcome: { outcome: 'pending' },
  } satisfies Record<Exclude<keyof Receipt, 'callId' | 'source' | 'executor'>, Partial<Receipt>>;

  it.each(Object.entries(disagreements))('quarantines the whole group on a %s disagreement', (_, change) => {
    const original = receipt();
    const disagreement = receipt({ ...change, source: 'Orca' });
    const otherExecutor = receipt({ executor: 'Orca', source: 'Orca' });

    const rows = [original, otherExecutor, disagreement, { ...original }, { ...disagreement }];
    const expected = {
      runs: [expectedRun(otherExecutor)],
      conflicts: ['Codex:call-1'],
    };

    expect(ledger?.reconcile?.(rows)).toStrictEqual(expected);
    expect(ledger?.reconcile?.([...rows].reverse())).toStrictEqual(expected);
  });

  it('detects incompatible known values separated by an unknown and sorts distinct conflicts', () => {
    const first = receipt({ ...unknownUsage, callId: 'z', model: 'version-1' });
    const unknown = receipt({ ...unknownUsage, callId: 'z', source: 'Orca' });
    const last = receipt({ ...unknownUsage, callId: 'z', source: 'AIG', model: 'version-2' });
    const a = receipt({ executor: 'AIG', callId: 'x:y' });
    const b = receipt({ executor: 'Codex', callId: 'A' });

    expect(ledger?.reconcile?.([
      first, unknown, a, b, last, { ...a, outcome: 'failed' }, { ...b, stage: 'rework' },
    ])).toStrictEqual({
      runs: [],
      conflicts: ['AIG:x:y', 'Codex:A', 'Codex:z'],
    });
  });

  it('uses stable code-unit ordering and leaves frozen receipts and arrays untouched', () => {
    const sorted = [
      receipt({ executor: 'AIG', callId: 'toString', source: 'AIG' }),
      receipt({ callId: 'A' }),
      receipt({ callId: '__proto__' }),
      receipt({ callId: 'a:constructor' }),
      receipt({ callId: 'constructor' }),
      receipt({ callId: 'constructor', executor: 'Orca', source: 'Orca' }),
    ];
    const ordering = [sorted, [...sorted].reverse(), [...sorted.slice(2), ...sorted.slice(0, 2)]];
    const expected = { runs: sorted.map((row) => expectedRun(row)), conflicts: [] };
    for (const row of sorted) Object.freeze(row);

    for (const rows of ordering) {
      const snapshot = rows.map((row) => ({ ...row }));
      Object.freeze(rows);
      expect(ledger?.reconcile?.(rows)).toStrictEqual(expected);
      expect(rows).toStrictEqual(snapshot);
    }
  });

  it('reconciles a signed zero and zero to a stable numeric zero in both orders', () => {
    const negative = receipt({ costMicros: -0 });
    const positive = receipt({ costMicros: 0, source: 'Orca' });
    const expected = {
      runs: [expectedRun(receipt({ costMicros: 0 }), ['Codex', 'Orca'])],
      conflicts: [],
    };

    expect(ledger?.reconcile?.([negative, positive])).toStrictEqual(expected);
    expect(ledger?.reconcile?.([positive, negative])).toStrictEqual(expected);
  });
});
