import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { assertSafeRepoSlug } from '../../plane1-git-worktree/src/validation';
import type { ProcessGroupTerminationReport } from '../../plane1-runtime-guard/src/process-group-supervisor';
import type { SessionFenceRegistry } from '../../plane1-runtime-guard/src/session-fence';
import { sha256 } from './approval-receipt';
import type { BatchExecutionPlan, IsolatedParallelUnit, PipelineRunSnapshot } from './client-types';
import type { DefaultMipUnitPoolOptions } from './default-runtime';
import { buildTopologicalWaves, domainsOverlap, foldRepoPath } from './m2-planner';
import { MIP_MAX_CONCURRENCY, MIP_MIN_CONCURRENCY } from './m3-executor/parallel-pool';
import type { BatchAbortTriggerKind, ParallelPool, SupervisedCommandOutput } from './m3-executor/parallel-pool';
import type { WorkerCommand } from './types';

type Output = Readonly<Record<string, unknown>>;
export type BusinessBatchDocumentMeta = Readonly<Record<string, string | number | boolean | null>>;
export interface BusinessBatchExecutionContext {
  readonly batchId: string; readonly runId: string; readonly taskId: string; readonly conflictDomains: readonly string[];
  readonly slot: Readonly<{ slotIndex: number; port: number; tmpDir: string }>; readonly signal: AbortSignal;
  runCommand(command: WorkerCommand, cwd?: string): Promise<SupervisedCommandOutput>;
}
export type BusinessBatchItemExecutor =
  | { readonly kind: 'command'; readonly command: WorkerCommand; readonly cwd?: string; readonly parseOutput?: (stdout: string) => Output }
  | { readonly kind: 'handler'; readonly run: (ctx: BusinessBatchExecutionContext) => Promise<Output> };
export interface BusinessBatchTaskItem {
  readonly taskId: string; readonly title: string; readonly conflictDomains: readonly string[];
  readonly dependsOnTaskIds?: readonly string[]; readonly documentMeta?: BusinessBatchDocumentMeta; readonly executor: BusinessBatchItemExecutor;
}
export interface BusinessBatchRequest {
  readonly batchId?: string; readonly title: string; readonly scopeSlug?: string; readonly items: readonly BusinessBatchTaskItem[];
  readonly signal?: AbortSignal; readonly maxConcurrency?: number; readonly workerTimeoutMs?: number;
}
export type BusinessBatchItemStatus = 'succeeded' | 'failed' | 'frozen_after_failure' | 'frozen_quota_breach' | 'aborted_by_human';
export interface BusinessBatchItemOutcome {
  readonly taskId: string; readonly unitId: string; readonly title: string; readonly conflictDomains: readonly string[];
  readonly waveIndex: number; readonly status: BusinessBatchItemStatus; readonly startedAtMs?: number; readonly finishedAtMs?: number;
  readonly output?: Output; readonly error?: string; readonly documentMeta?: BusinessBatchDocumentMeta;
}
export type BusinessBatchAbortTriggerKind = 'human_abort' | BatchAbortTriggerKind;
export interface BusinessBatchAbortReceipt {
  readonly receiptId: string; readonly batchId: string; readonly runId: string; readonly triggerKind: BusinessBatchAbortTriggerKind;
  readonly reason: string; readonly triggeredAt: string; readonly fencedRunId: string; readonly terminatedProcessGroups: readonly number[];
  readonly zeroOrphansConfirmed: boolean; readonly terminationDurationMs: number; readonly frozenTaskIds: readonly string[];
}
export interface BusinessBatchDecisionCard {
  readonly cardId: string; readonly batchId: string; readonly runId: string; readonly title: string;
  readonly status: 'ready_for_human_decision' | 'frozen_on_failure' | 'aborted_by_human' | 'aborted_quota_guard';
  readonly autoMergeAllowed: false; readonly autoDispatchExternalAllowed: false; readonly requiresHumanDecision: true;
  readonly summary: Readonly<{ total: number; succeeded: number; failed: number; frozen: number; aborted: number;
    waveCount: number; peakActiveWorkers: number }>;
  readonly waves: readonly (readonly string[])[]; readonly items: readonly BusinessBatchItemOutcome[];
  readonly exceptions: readonly Readonly<{ taskId: string; title: string; status: Exclude<BusinessBatchItemStatus, 'succeeded'>; reason: string }>[];
  readonly frozenTaskIds: readonly string[]; readonly abortReceipt?: BusinessBatchAbortReceipt; readonly cardDigestSha256: string;
}
export interface BusinessBatchTaskAdapterDeps {
  readonly createUnitPool: (poolOpts: DefaultMipUnitPoolOptions) => ParallelPool;
  readonly sessionFenceRegistry: SessionFenceRegistry; readonly clock?: () => number;
  readonly defaultMaxConcurrency?: number; readonly defaultWorkerTimeoutMs?: number;
}
export interface BusinessBatchTaskAdapter {
  executeBatch(request: BusinessBatchRequest): Promise<BusinessBatchDecisionCard>;
  abortBatch(batchId: string, reason?: string): Promise<boolean>;
  abortAllBatches(reason?: string): Promise<void>;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical((value as Output)[k])).join(',') + '}';
}
export function computeBusinessBatchCardDigest(card: Omit<BusinessBatchDecisionCard, 'cardDigestSha256'>): string {
  const { cardDigestSha256: _, ...payload } = card as BusinessBatchDecisionCard;
  return sha256(canonical(JSON.parse(JSON.stringify(payload))));
}

function validateLimits(concurrency?: number, timeout?: number) {
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < MIP_MIN_CONCURRENCY || concurrency > MIP_MAX_CONCURRENCY))
    throw new RangeError('Invalid maxConcurrency');
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647))
    throw new RangeError('Invalid workerTimeoutMs');
}
function normalizeDomains(domains: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const raw of domains) {
    const path = raw === raw.trim() && foldRepoPath(raw);
    if (!path || path === '*') return ['*'];
    paths.add(path);
  }
  return paths.size ? [...paths].sort() : ['*'];
}

function compile(batchId: string, { items, scopeSlug }: BusinessBatchRequest, clock: () => number): BatchExecutionPlan {
  const safe = batchId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'run';
  const repoSlug = assertSafeRepoSlug(scopeSlug ?? `sme-batch/${safe}-${sha256(batchId).slice(0, 8)}`).toLowerCase();
  const padWidth = Math.max(4, String(items.length).length);
  const ids = new Map(items.map(({ taskId }, i) => [taskId, 'batch-u-' + String(i + 1).padStart(padWidth, '0')]));
  if (ids.size !== items.length || items.some(i => !i.taskId.trim() || !i.title.trim())) throw new RangeError('Invalid taskId or title');
  const units: IsolatedParallelUnit[] = items.map(({ taskId, title, conflictDomains, dependsOnTaskIds }, i) => ({
    unitId: ids.get(taskId)!, kind: 'IsolatedParallelUnit', riskTier: 'green', requiresPlanApproval: false, issueNumbers: [i + 1],
    issues: [{ number: i + 1, title, labels: [], updatedAt: new Date(clock()).toISOString(),
      bucket: 'P1-Batch', ageDaysSinceUpdate: 0, eligibleForPipeline: true }],
    conflictDomains: normalizeDomains(conflictDomains),
    dependsOnUnitIds: (dependsOnTaskIds ?? []).map(id => {
      if (!ids.has(id)) throw new Error(`Unknown dependency ${id}`);
      return ids.get(id)!;
    }),
  }));
  // Run the planner's Kahn pass on explicit edges alone. Only add conflicts forward in that total order.
  const order = buildTopologicalWaves(units.map(u => ({ ...u, conflictDomains: [] }))).flat();
  const byId = new Map(units.map(u => [u.unitId, u]));
  const prior: IsolatedParallelUnit[] = [];
  for (const id of order) {
    const unit = byId.get(id)!;
    const deps = new Set(unit.dependsOnUnitIds);
    for (const prev of prior) if (domainsOverlap(prev.conflictDomains, unit.conflictDomains)) deps.add(prev.unitId);
    unit.dependsOnUnitIds = [...deps].sort();
    prior.push(unit);
  }
  const payload = { proposalId: 'batch-' + batchId, repoSlug, units, waves: buildTopologicalWaves(units),
    redQuarantinedQueue: [], requiresPlanApproval: false, noConflictInvariantVerified: true as const };
  const planSha256 = sha256(JSON.stringify(payload));
  return { ...payload, planSha256, planId: 'plan-' + planSha256 };
}

type FinalRun = Pick<PipelineRunSnapshot, 'runId' | 'status' | 'units' | 'peakActiveWorkers' | 'abortReason' | 'error'>;
type Progress = { startedAtMs?: number; finishedAtMs?: number; output?: Output };
type Trigger = { triggerKind: BusinessBatchAbortTriggerKind; reason: string; triggeredAt: string; abortStartedPerfMs: number };
// A concurrent command must never consume its sibling's termination evidence.
const confirmKill = new AsyncLocalStorage<() => void>();

function decisionCard(batchId: string, request: BusinessBatchRequest, plan: BatchExecutionPlan, progress: Progress[],
  final: FinalRun, trigger: Trigger | undefined, abortReports: ProcessGroupTerminationReport[], clock: () => number,
  unconfirmedTermination = false): BusinessBatchDecisionCard {
  const { runId, peakActiveWorkers } = final;
  const aborted = final.status === 'aborted';
  const triggerKind = trigger?.triggerKind ?? 'human_abort';
  const human = triggerKind === 'human_abort';
  const status = aborted ? (human ? 'aborted_by_human' : 'aborted_quota_guard')
    : final.status === 'failed' ? 'frozen_on_failure' : 'ready_for_human_decision';
  const byId = new Map(plan.units.map((u, i) => [u.unitId, request.items[i]!.taskId]));
  const waveIndex = new Map<string, number>();
  const waves = plan.waves.map((wave, i) => wave.map(id => { waveIndex.set(id, i); return byId.get(id)!; }));
  const summary = { total: progress.length, succeeded: 0, failed: 0, frozen: 0, aborted: 0, waveCount: waves.length, peakActiveWorkers };
  const frozenTaskIds: string[] = [];
  const exceptions: BusinessBatchDecisionCard['exceptions'][number][] = [];
  const items = plan.units.map(({ unitId, conflictDomains }, i): BusinessBatchItemOutcome => {
    const { title, taskId, documentMeta } = request.items[i]!;
    const snapshot = final.units[i], detail = progress[i]!;
    const started = detail.startedAtMs !== undefined;
    if (!started) frozenTaskIds.push(taskId);
    const base = { unitId, title, taskId, documentMeta, conflictDomains, waveIndex: waveIndex.get(unitId)!, ...detail };
    if (snapshot?.status === 'succeeded') { summary.succeeded++; return { ...base, status: 'succeeded' }; }
    const itemStatus = aborted ? (human ? 'aborted_by_human' : 'frozen_quota_breach') : started ? 'failed' : 'frozen_after_failure';
    if (itemStatus === 'failed') summary.failed++;
    else if (itemStatus === 'aborted_by_human') summary.aborted++;
    else summary.frozen++;
    const error = snapshot?.error ?? final.abortReason ?? final.error ?? itemStatus;
    exceptions.push({ taskId, title, status: itemStatus, reason: error });
    return { ...base, status: itemStatus, error };
  });
  const duration = trigger && final.units.length ? Math.round(performance.now() - trigger.abortStartedPerfMs) : 0;
  const card: Omit<BusinessBatchDecisionCard, 'cardDigestSha256'> = {
    cardId: 'card-' + randomUUID(), batchId, runId, title: request.title, status, summary, waves, items, exceptions, frozenTaskIds,
    autoMergeAllowed: false, autoDispatchExternalAllowed: false, requiresHumanDecision: true,
    ...(aborted ? { abortReceipt: {
      receiptId: 'abort-' + randomUUID(), batchId, runId, fencedRunId: runId, triggerKind, frozenTaskIds,
      reason: trigger?.reason ?? final.abortReason ?? triggerKind, triggeredAt: trigger?.triggeredAt ?? new Date(clock()).toISOString(),
      terminatedProcessGroups: [...new Set(abortReports.map(r => r.pgid))],
      zeroOrphansConfirmed: !unconfirmedTermination && abortReports.every(r => r.confirmedZeroOrphans),
      terminationDurationMs: Math.max(0, duration, ...abortReports.map(r => r.durationMs)),
    } } : {}),
  };
  return { ...card, cardDigestSha256: computeBusinessBatchCardDigest(card) };
}

export function createBusinessBatchTaskAdapter(deps: BusinessBatchTaskAdapterDeps): BusinessBatchTaskAdapter {
  const { clock = Date.now, defaultMaxConcurrency, defaultWorkerTimeoutMs, sessionFenceRegistry } = deps;
  validateLimits(defaultMaxConcurrency, defaultWorkerTimeoutMs);
  const activeBatches = new Map<string, (reason: string) => Promise<boolean>>();
  const pendingPreAbortFences = new Map<string, Promise<unknown>>();
  return {
    async abortBatch(id, reason = 'human_abort') { return activeBatches.get(id)?.(reason) ?? false; },
    async abortAllBatches(reason = 'human_abort') {
      if (!activeBatches.size && !pendingPreAbortFences.size) return;
      const pendingAborts = [...activeBatches.values()].map(abort => abort(reason));
      await Promise.allSettled([...pendingAborts, ...pendingPreAbortFences.values()]);
    },
    async executeBatch(input) {
      const { batchId = randomUUID(), signal, maxConcurrency = defaultMaxConcurrency, workerTimeoutMs = defaultWorkerTimeoutMs } = input;
      if (!batchId.trim() || !input.title.trim() || !input.items.length) throw new RangeError('Invalid batchId, title or items');
      validateLimits(maxConcurrency, workerTimeoutMs);
      if (activeBatches.has(batchId) || pendingPreAbortFences.has(batchId)) throw new Error(`Batch already active: ${batchId}`);
      const request = { ...input, items: input.items.map(item => {
        const { executor } = item;
        return { ...item, documentMeta: structuredClone(item.documentMeta), executor: executor.kind === 'command'
          ? { ...executor, command: structuredClone(executor.command) } : executor };
      }) };
      const plan = compile(batchId, request, clock);
      const progress: Progress[] = request.items.map(() => ({}));
      const abortReports: ProcessGroupTerminationReport[] = [];
      let trigger: Trigger | undefined, unconfirmedTermination = false, inFlight = 0;
      function markAbort(triggerKind: BusinessBatchAbortTriggerKind, reason: string) {
        trigger ??= { triggerKind, reason, triggeredAt: new Date(clock()).toISOString(), abortStartedPerfMs: performance.now() };
      }
      const signalReason = () => signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? 'human_abort');
      if (signal?.aborted) {
        const runId = 'run-' + randomUUID(), reason = signalReason();
        markAbort('human_abort', reason);
        // Defer the write until both re-entry checks and disposal can see this fence.
        const fence = Promise.resolve().then(() => sessionFenceRegistry.fenceSession({ sessionId: runId, runId, policyEpoch: 1, reason }));
        pendingPreAbortFences.set(batchId, fence);
        try {
          await fence;
          return decisionCard(batchId, request, plan, progress, { runId, status: 'aborted', abortReason: reason, units: [],
            peakActiveWorkers: 0 }, trigger, abortReports, clock);
        } finally { pendingPreAbortFences.delete(batchId); }
      }
      const pool = deps.createUnitPool({
        maxConcurrency, workerTimeoutMs, freezeOnUnitFailure: true, abortOnQuotaBreach: true,
        onQuotaBreach: e => markAbort(e.triggerKind, e.reason),
        onTerminationReport: report => {
          if (!trigger || report.reason === 'natural_exit_orphan_sweep' || report.reason === 'worker_timeout') return;
          abortReports.push(report);
          if (report.confirmedZeroOrphans) confirmKill.getStore()?.();
        },
        async unitExecutor(ctx) {
          const i = ctx.unit.issueNumbers[0]! - 1, detail = progress[i]!;
          detail.startedAtMs = clock();
          const runCommand: typeof ctx.runSupervisedCommand = async (...args) => {
            let confirmed = false;
            inFlight++;
            try {
              const out = await confirmKill.run(() => { confirmed = true; }, ctx.runSupervisedCommand, ...args);
              unconfirmedTermination ||= out.terminationReport?.confirmedZeroOrphans === false;
              confirmed ||= out.terminationReport?.confirmedZeroOrphans === true;
              return out;
            } finally {
              inFlight--;
              if (!confirmed && (trigger || ctx.signal.aborted)) unconfirmedTermination = true;
            }
          };
          try {
            const { executor, taskId } = request.items[i]!;
            if (executor.kind === 'handler') {
              const { slotIndex, port, tmpDir } = ctx.slot;
              detail.output = await executor.run({ batchId, runId: ctx.runId, taskId, conflictDomains: ctx.unit.conflictDomains,
                signal: ctx.signal, slot: { slotIndex, port, tmpDir }, runCommand });
            } else {
              const { exitCode, signal, stdout, stderr, stdoutTruncated, stderrTruncated } = await runCommand(executor.command, executor.cwd);
              if (exitCode !== 0 || signal !== null) throw new Error(`Worker exit code ${exitCode}, signal ${signal}`);
              detail.output = executor.parseOutput ? executor.parseOutput(stdout) : { exitCode, stdout, stderr, stdoutTruncated, stderrTruncated };
            }
          } finally { detail.finishedAtMs = clock(); }
        },
      });
      const settled = Promise.withResolvers<boolean>();
      let runId: string | undefined, abortPromise: Promise<unknown> | undefined, aborted = false, fenceCommitted = false;
      const abort = (reason: string) => {
        markAbort('human_abort', reason);
        if (runId) abortPromise ??= pool.abortRun(runId, trigger!.reason).catch(() => {});
        return settled.promise;
      };
      const onAbort = () => { void abort(signalReason()); };
      activeBatches.set(batchId, abort);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        runId = (await pool.start(plan)).runId;
        if (trigger?.triggerKind === 'human_abort') abort(trigger.reason);
        const finalSnapshot = await pool.waitForRun(runId);
        await abortPromise;
        aborted = finalSnapshot.status === 'aborted';
        // A repeated pool abort can return a snapshot even if the first fence write failed.
        if (aborted) {
          const reason = finalSnapshot.abortReason ?? trigger?.reason ?? 'human_abort';
          await sessionFenceRegistry.fenceSession({ sessionId: runId, runId, policyEpoch: 1, reason });
          fenceCommitted = true;
        }
        return decisionCard(batchId, request, plan, progress, finalSnapshot, trigger, abortReports, clock, unconfirmedTermination || inFlight > 0);
      } finally {
        signal?.removeEventListener('abort', onAbort);
        activeBatches.delete(batchId);
        settled.resolve(aborted && fenceCommitted);
      }
    },
  };
}
