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

type MergeField = Exclude<keyof Receipt, 'executor' | 'callId' | 'source'>;
type MergeFields = Pick<Receipt, MergeField>;

const mergeFields = Object.keys({
  taskId: true,
  model: true,
  input: true,
  cached: true,
  output: true,
  costMicros: true,
  currency: true,
  durationMs: true,
  stage: true,
  outcome: true,
} satisfies Record<MergeField, true>) as MergeField[];

function mergeField<Key extends MergeField>(
  run: MergeFields,
  receipt: MergeFields,
  field: Key,
): boolean {
  const incoming = receipt[field];
  if (incoming === null) return true;

  const current = run[field];
  if (current !== null) return current === incoming;

  run[field] = incoming;
  return true;
}

export function reconcile(rows: Receipt[]): { runs: Run[]; conflicts: string[] } {
  // A null entry permanently quarantines this executor and call ID.
  const groups = new Map<string, Run | null>();

  for (const receipt of rows) {
    // Executor values contain no colon, so the first colon separates the two keys.
    const key = `${receipt.executor}:${receipt.callId}`;
    const run = groups.get(key);
    if (run === null) continue;

    if (run === undefined) {
      const { source, ...fields } = receipt;
      groups.set(key, { ...fields, sources: [source] });
      continue;
    }

    if (!mergeFields.every((field) => mergeField(run, receipt, field))) {
      groups.set(key, null);
      continue;
    }

    if (!run.sources.includes(receipt.source)) run.sources.push(receipt.source);
  }

  const runs: Run[] = [];
  const conflicts: string[] = [];
  const orderedGroups = [...groups].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  for (const [key, run] of orderedGroups) {
    if (run === null) {
      conflicts.push(key);
      continue;
    }

    // Canonicalize signed zero so equal numeric receipts produce the same output.
    for (const field of ['input', 'cached', 'output', 'costMicros', 'durationMs'] as const) {
      if (run[field] === 0) run[field] = 0;
    }

    run.sources.sort();
    runs.push(run);
  }

  return { runs, conflicts };
}
