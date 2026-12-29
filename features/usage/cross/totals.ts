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

type M = { sum: string | null; unknown: number };

type Stats = {
  count: number;
  input: M;
  cached: M;
  output: M;
  total: M;
  uncached: M;
  durationMs: M;
  costMicros: { USD: string | null; CNY: string | null; unknown: number };
};

type Accumulator = { sum: bigint | null; unknown: number };

function emptyMetric(): Accumulator {
  return { sum: null, unknown: 0 };
}

function toBigInt(value: number | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function addKnown(sum: bigint | null, value: bigint): bigint {
  return sum === null ? value : sum + value;
}

function addMetric(metric: Accumulator, value: bigint | null): void {
  if (value === null) {
    metric.unknown++;
    return;
  }
  metric.sum = addKnown(metric.sum, value);
}

function finishMetric(metric: Accumulator): M {
  return { sum: metric.sum?.toString(10) ?? null, unknown: metric.unknown };
}

export function totals(runs: Run[]): Stats {
  const input = emptyMetric();
  const cached = emptyMetric();
  const output = emptyMetric();
  const total = emptyMetric();
  const uncached = emptyMetric();
  const durationMs = emptyMetric();
  const costs: Record<NonNullable<Run['currency']>, bigint | null> = { USD: null, CNY: null };
  let unknownCost = 0;

  for (const run of runs) {
    const runInput = toBigInt(run.input);
    const runCached = toBigInt(run.cached);
    const runOutput = toBigInt(run.output);

    addMetric(input, runInput);
    addMetric(cached, runCached);
    addMetric(output, runOutput);
    addMetric(total, runInput === null || runOutput === null ? null : runInput + runOutput);
    addMetric(uncached, runInput === null || runCached === null ? null : runInput - runCached);
    addMetric(durationMs, toBigInt(run.durationMs));

    if (run.costMicros === null || run.currency === null) {
      unknownCost++;
    } else {
      costs[run.currency] = addKnown(costs[run.currency], BigInt(run.costMicros));
    }
  }

  return {
    count: runs.length,
    input: finishMetric(input),
    cached: finishMetric(cached),
    output: finishMetric(output),
    total: finishMetric(total),
    uncached: finishMetric(uncached),
    durationMs: finishMetric(durationMs),
    costMicros: {
      USD: costs.USD?.toString(10) ?? null,
      CNY: costs.CNY?.toString(10) ?? null,
      unknown: unknownCost,
    },
  };
}
