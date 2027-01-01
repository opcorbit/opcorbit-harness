import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessGroupSupervisor } from '../../plane1-runtime-guard/src/process-group-supervisor';
import { DEFAULT_HARD_CAP_PERCENT, DEFAULT_VELOCITY_RED_PP, QuotaVelocityGuard,
  type DispatchGuardDecision, type DispatchGuardRequest, type QuotaTrafficLightSnapshot } from '../../plane1-runtime-guard/src/quota-velocity-guard';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../plane1-runtime-guard/src/session-fence';
import type { QuotaBucketReading } from '../../plane1-runtime-guard/src/types';
import { FileBackedConsumedNonceStore, HumanApprovalVerifier } from './approval-receipt';
import { createBusinessBatchTaskAdapter, type BusinessBatchTaskAdapter } from './business-batch-adapter';
import type { ExecutionUnit } from './client-types';
import { buildTopologicalWaves } from './m2-planner';
import { ParallelPool, type ParallelPoolOptions, type UnitExecutorParallelPoolOptions } from './m3-executor/parallel-pool';
import type { MergeQueueOptions } from './m4-merge-queue';
import { createMipPipelineService, type PipelineService } from './pipeline-service';
import type { LocalRepository, PipelineServiceDeps, QuotaFamilyProvider } from './types';

export type ReadonlyQuotaGuardView = Pick<QuotaVelocityGuard, 'evaluateDispatch' | 'getTrafficLightSnapshot'>;
export interface QuotaClampLimits { readonly hardCapPercent: number; readonly velocityRedPp: number; readonly failClosedOnMissingTelemetry: boolean; }
export type DefaultMipUnitPoolOptions = Omit<UnitExecutorParallelPoolOptions,
  'quotaGuard' | 'approvalVerifier' | 'stateDirectory' | 'supervisor' | 'sessionFenceRegistry' | 'quotaFamily'> & { quotaFamily?: QuotaFamilyProvider };
export type DefaultMipRuntimeOptions = Partial<Omit<ParallelPoolOptions, 'approvalVerifier' | 'freezeOnUnitFailure' | 'abortOnQuotaBreach' | 'onTerminationReport' | 'onQuotaBreach'>> &
  Partial<Pick<PipelineServiceDeps, 'fetchOpenBacklog' | 'triageExecutor'>> & Partial<Pick<MergeQueueOptions, 'gateCommands' | 'evidenceDirectory'>> & {
    approvalKey?: string | Buffer; repositories?: Readonly<Record<string, LocalRepository>>; batchPortRangeBase?: number;
  };
export interface DefaultMipRuntime {
  readonly batchAdapter: BusinessBatchTaskAdapter;
  readonly service: PipelineService; readonly quotaGuard: ReadonlyQuotaGuardView; readonly supervisor: ProcessGroupSupervisor;
  readonly sessionFenceRegistry: SessionFenceRegistry; readonly verifier: HumanApprovalVerifier; readonly stateDirectory: string;
  getQuotaStatus(nowMs?: number): QuotaTrafficLightSnapshot; recordQuotaReadings(readings: readonly QuotaBucketReading[]): void;
  validateConflictDomains(units: readonly ExecutionUnit[]): string[][]; createUnitPool(poolOpts: DefaultMipUnitPoolOptions): ParallelPool;
  dispose(): Promise<void>;
}

export function assertQuotaLimit(value: number, max: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > max) throw new RangeError(`${label} must be finite in (0, ${max}]`);
  return value;
}

function validateQuotaReading(r: QuotaBucketReading): void {
  if (!Number.isFinite(r.usedPercent) || r.usedPercent < 0 || r.usedPercent > 100 || !Number.isFinite(r.remainingPercent) ||
      r.remainingPercent < 0 || r.remainingPercent > 100 || !Number.isFinite(r.windowDurationMs) || r.windowDurationMs <= 0 ||
      !Number.isFinite(Date.parse(r.collectedAt)) || (r.resetAt !== null && !Number.isFinite(Date.parse(r.resetAt)))) {
    throw new RangeError(`Invalid quota bucket reading for ${String(r.bucketId)}`);
  }
}

export function clampDispatchDecision(d: DispatchGuardDecision, limits: QuotaClampLimits): DispatchGuardDecision {
  const cap = Number.isFinite(limits.hardCapPercent) && limits.hardCapPercent > 0 ? Math.min(limits.hardCapPercent, DEFAULT_HARD_CAP_PERCENT) : DEFAULT_HARD_CAP_PERCENT;
  const vel = Number.isFinite(limits.velocityRedPp) && limits.velocityRedPp > 0 ? Math.min(limits.velocityRedPp, DEFAULT_VELOCITY_RED_PP) : DEFAULT_VELOCITY_RED_PP;
  const deny = (decision: DispatchGuardDecision['decision'], breachedBuckets: DispatchGuardDecision['breachedBuckets'], reason: string): DispatchGuardDecision =>
    ({ ...d, allowed: false, decision, breachedBuckets, silentDowngradePermitted: false, humanReason: d.allowed ? reason : d.humanReason });
  if (limits.failClosedOnMissingTelemetry && !d.evaluatedBuckets.length) return deny('block_no_bucket_telemetry', [], `Missing quota telemetry for ${d.providerFamily}`);
  const hard = d.evaluatedBuckets.filter((b) => !Number.isFinite(b.usedPercent) || b.usedPercent >= cap);
  if (hard.length) return deny('block_hard_cap', hard, `Quota hard cap breached (>=${cap}%)`);
  const burst = d.evaluatedBuckets.filter((b) => !Number.isFinite(b.velocityExcessPp) || b.velocityExcessPp >= vel);
  return burst.length ? deny('block_velocity_valve', burst, `Quota velocity valve breached (>=+${vel}pp)`) : { ...d, silentDowngradePermitted: false };
}

export function createDefaultMipRuntime(options: DefaultMipRuntimeOptions = {}): DefaultMipRuntime {
  const hardCapPercent = assertQuotaLimit(options.hardCapPercent ?? DEFAULT_HARD_CAP_PERCENT, DEFAULT_HARD_CAP_PERCENT, 'hardCapPercent');
  const velocityRedPp = assertQuotaLimit(options.velocityRedPp ?? DEFAULT_VELOCITY_RED_PP, DEFAULT_VELOCITY_RED_PP, 'velocityRedPp');
  const failClosedOnMissingTelemetry = options.failClosedOnMissingTelemetry ?? true;
  if (options.supervisor && options.sessionFenceRegistry && options.supervisor.sessionFenceRegistry !== options.sessionFenceRegistry) {
    throw new Error('supervisor and sessionFenceRegistry must share the same instance');
  }
  const clock = options.clock ?? Date.now;
  const ownsStateDirectory = options.stateDirectory === undefined;
  const stateDirectory = options.stateDirectory ?? mkdtempSync(join(tmpdir(), 'ooh-mip-runtime-'));
  try {
    const sessionFenceRegistry = options.sessionFenceRegistry ?? options.supervisor?.sessionFenceRegistry ??
      new SessionFenceRegistry({ store: new FileBackedSessionFenceStore(join(stateDirectory, 'session-fences.json')) });
    const supervisor = options.supervisor ?? new ProcessGroupSupervisor({ sessionFenceRegistry });
    const verifier = new HumanApprovalVerifier(options.approvalKey ?? randomBytes(32), new FileBackedConsumedNonceStore(join(stateDirectory, 'nonces')), clock);
    const rawGuard = options.quotaGuard ?? new QuotaVelocityGuard({ hardCapPercent, velocityRedPp, failClosedOnMissingTelemetry });
    const rawRecord = rawGuard.recordReadings.bind(rawGuard);
    rawGuard.recordReadings = (readings: readonly QuotaBucketReading[]) => { readings.forEach(validateQuotaReading); rawRecord(readings); };
    const limits: QuotaClampLimits = { hardCapPercent, velocityRedPp, failClosedOnMissingTelemetry };
    const quotaGuard: ReadonlyQuotaGuardView = {
      evaluateDispatch: (req: DispatchGuardRequest) => clampDispatchDecision(rawGuard.evaluateDispatch({ ...req, nowMs: req.nowMs ?? clock() }), limits),
      getTrafficLightSnapshot: (nowMs?: number) => rawGuard.getTrafficLightSnapshot(nowMs ?? clock()),
    };
    const repos = new Map(Object.entries(options.repositories ?? {}).map(([slug, repo]) => [slug.toLowerCase(), repo]));
    const shared = { quotaGuard: rawGuard, quotaFamily: options.quotaFamily ?? 'gemini', stateDirectory, supervisor, sessionFenceRegistry, clock,
      hardCapPercent, velocityRedPp, failClosedOnMissingTelemetry, portStride: options.portStride, pollIntervalMs: options.pollIntervalMs, workerTimeoutMs: options.workerTimeoutMs };
    const service = createMipPipelineService({
      verifier,
      fetchOpenBacklog: options.fetchOpenBacklog ?? (async (repoSlug) => ({ repoSlug, issues: [] })),
      triageExecutor: options.triageExecutor ?? (async (p) => { if (!p.proposedMutations.length) return 0; throw new Error('No triage executor configured'); }),
      execution: {
        ...shared, maxConcurrency: options.maxConcurrency, reviewWipLimit: options.reviewWipLimit, portRangeBase: options.portRangeBase,
        resolveRepository: options.resolveRepository ?? ((s) => { const r = repos.get(s.toLowerCase()); if (!r) throw new Error(`No repository configured for ${s}`); return r; }),
        resolveWorkerCommand: options.resolveWorkerCommand ?? (() => { throw new Error('No worker command provider configured'); }),
        reviewWipProvider: options.reviewWipProvider ?? { getPendingReviewCount: () => 0, publishCandidate: async () => { throw new Error('No review publisher configured'); } },
      },
      mergeQueue: { evidenceDirectory: options.evidenceDirectory ?? join(stateDirectory, 'evidence'), gateCommands: options.gateCommands ?? [] },
    });
    const unitPools = new Set<ParallelPool>();
    let disposed: Promise<void> | undefined, closing = false;
    const createUnitPool = (poolOpts: DefaultMipUnitPoolOptions) => {
      const defined = Object.fromEntries(Object.entries(poolOpts).filter(([, v]) => v !== undefined)) as DefaultMipUnitPoolOptions;
      const cap = defined.hardCapPercent !== undefined ? Math.min(assertQuotaLimit(defined.hardCapPercent, DEFAULT_HARD_CAP_PERCENT, 'hardCapPercent'), hardCapPercent) : hardCapPercent;
      const vel = defined.velocityRedPp !== undefined ? Math.min(assertQuotaLimit(defined.velocityRedPp, DEFAULT_VELOCITY_RED_PP, 'velocityRedPp'), velocityRedPp) : velocityRedPp;
      return new ParallelPool({
        ...shared, ...defined, quotaGuard: rawGuard, supervisor, sessionFenceRegistry, approvalVerifier: verifier,
        hardCapPercent: cap, velocityRedPp: vel, failClosedOnMissingTelemetry: failClosedOnMissingTelemetry || (defined.failClosedOnMissingTelemetry ?? false),
        portRangeBase: defined.portRangeBase ?? options.batchPortRangeBase ?? 21_000,
      });
    };
    const batchAdapter = createBusinessBatchTaskAdapter({ createUnitPool, sessionFenceRegistry, clock,
      defaultMaxConcurrency: options.maxConcurrency, defaultWorkerTimeoutMs: options.workerTimeoutMs });
    return {
      service, quotaGuard, supervisor, sessionFenceRegistry, verifier, stateDirectory,
      batchAdapter: { ...batchAdapter, async executeBatch(request) {
        if (closing) throw new Error('MIP runtime disposed');
        return batchAdapter.executeBatch(request);
      } },
      getQuotaStatus: (nowMs) => quotaGuard.getTrafficLightSnapshot(nowMs),
      recordQuotaReadings: (readings) => rawGuard.recordReadings(readings),
      validateConflictDomains: (units) => buildTopologicalWaves(units),
      createUnitPool: (poolOpts) => {
        // The adapter owns its short-lived pools. Retain only caller-managed pools until disposal.
        const pool = createUnitPool(poolOpts);
        unitPools.add(pool); return pool;
      },
      dispose: () => (disposed ??= (async () => {
        closing = true; const batchAbort = batchAdapter.abortAllBatches('runtime_disposed');
        const runs = await service.listRuns();
        await Promise.allSettled([batchAbort,
          ...runs.filter((r) => r.status === 'running' || r.status === 'paused' || r.status === 'aborted').map((r) => service.abortRun({ runId: r.runId, reason: 'runtime_disposed' })),
          ...[...unitPools].map((pool) => pool.abortAllRuns('runtime_disposed')),
        ]);
        if (ownsStateDirectory) await rm(stateDirectory, { recursive: true, force: true });
      })()),
    };
  } catch (error) {
    if (ownsStateDirectory) rmSync(stateDirectory, { recursive: true, force: true });
    throw error;
  }
}
