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

const outcomeRank = { failed: 0, pending: 1, accepted: 2 } satisfies Record<Run['outcome'], number>;
const hundred = BigInt(100);

export function efficiency(runs: Run[]): Delivery {
  const taskOutcomes = new Map<Run['taskId'], Run['outcome']>();
  let reworkCalls = 0;
  let totalTokens: bigint | null = BigInt(0);

  for (const run of runs) {
    const previous = taskOutcomes.get(run.taskId);
    if (previous === undefined || outcomeRank[run.outcome] > outcomeRank[previous]) {
      taskOutcomes.set(run.taskId, run.outcome);
    }

    if (run.stage === 'rework') reworkCalls++;

    if (run.input === null || run.output === null) {
      totalTokens = null;
    } else if (totalTokens !== null) {
      totalTokens += BigInt(run.input) + BigInt(run.output);
    }
  }

  const counts = { accepted: 0, failed: 0, pending: 0 };
  for (const outcome of taskOutcomes.values()) counts[outcome]++;

  let tokensPerAccepted: string | null = null;
  if (totalTokens !== null && counts.accepted > 0) {
    const divisor = BigInt(counts.accepted);
    const cents = (totalTokens * hundred + divisor / BigInt(2)) / divisor;
    const fraction = (cents % hundred).toString().padStart(2, '0');
    tokensPerAccepted = `${cents / hundred}.${fraction}`;
  }

  return { tasks: taskOutcomes.size, ...counts, reworkCalls, tokensPerAccepted };
}
