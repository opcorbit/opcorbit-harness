import { randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { InMemoryLeaseStore, SingleActiveLeaseCoordinator, createSignedCutoverReceipt }
  from '../../../plane1-automation-daemon/src/lease-coordinator';
import type { LeaseExecutionContext } from '../../../plane1-automation-daemon/src/lease-coordinator';
import { InMemoryGitWorktreeRepository } from '../../../plane1-git-worktree/src/repository';
import { assertSafeRepoSlug } from '../../../plane1-git-worktree/src/validation';
import { WorktreeManager } from '../../../plane1-git-worktree/src/worktree-manager';
import { ProcessGroupKillSlaError, ProcessGroupSupervisor, terminateProcessGroup }
  from '../../../plane1-runtime-guard/src/process-group-supervisor';
import type { ProcessGroupTerminationReport, TerminationReason } from '../../../plane1-runtime-guard/src/process-group-supervisor';
import { DEFAULT_HARD_CAP_PERCENT, DEFAULT_VELOCITY_RED_PP, QuotaVelocityGuard }
  from '../../../plane1-runtime-guard/src/quota-velocity-guard';
import { SerialBucketContentionError, SerialBucketMutex } from '../../../plane1-runtime-guard/src/serial-bucket-mutex';
import type { SerialBucketLease } from '../../../plane1-runtime-guard/src/serial-bucket-mutex';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../../plane1-runtime-guard/src/session-fence';
import { sha256 } from '../approval-receipt';
import type { HumanApprovalVerifier } from '../approval-receipt';
import type { BatchExecutionPlan, ExecutionUnit, HumanApprovalReceipt, PipelineRunSnapshot,
  PipelineUnitSnapshot } from '../client-types';
import { assertQuotaLimit, clampDispatchDecision } from '../default-runtime';
import type { QuotaClampLimits } from '../default-runtime';
import { buildTopologicalWaves, conflictDomain } from '../m2-planner';
import type { QuotaFamilyProvider, RepositoryProvider, ReviewWipProvider, WorkerCommand, WorkerCommandProvider } from '../types';
import { git, gitCommonDir, gitResult, GuardViolationError, LockfileIntegrityGuard } from './lockfile-guard';
import { PortTempAllocator } from './port-temp-allocator';
import type { PortTempSlot } from './port-temp-allocator';

export const MIP_MIN_CONCURRENCY = 1;
export const MIP_DEFAULT_CONCURRENCY = 3;
export const MIP_MAX_CONCURRENCY = 5;
export const MIP_DEFAULT_REVIEW_WIP_LIMIT = 3;
export const MIP_MAX_REVIEW_WIP_LIMIT = 5;
const mainRef = 'refs/heads/main';
const defaultWorkerTimeoutMs = 30 * 60_000;
const maxWorkerOutputBytes = 256 * 1024;
const terminationOptions = { gracePeriodMs: 150, maxTotalSlaMs: 4_000 };

const registrationKey = randomBytes(32).toString('hex');
const leases = new SingleActiveLeaseCoordinator({
  store: new InMemoryLeaseStore(), cutoverReceiptSigningSecret: registrationKey,
});
const registering = new Map<string, Promise<unknown>>();
export const repositoryWriteMutex = new SerialBucketMutex();

export interface SupervisedCommandOutput {
  readonly exitCode: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string;
  readonly stdoutTruncated: boolean; readonly stderrTruncated: boolean; readonly terminationReport: ProcessGroupTerminationReport | null;
}
export type BatchAbortTriggerKind = 'quota_hard_cap' | 'quota_velocity_valve' | 'quota_missing_telemetry';
export interface ParallelPoolUnitExecutionContext {
  readonly repoSlug: string; readonly runId: string; readonly unit: ExecutionUnit; readonly slot: PortTempSlot; readonly signal: AbortSignal;
  readonly runSupervisedCommand: (command: WorkerCommand, cwd?: string) => Promise<SupervisedCommandOutput>;
}
export interface ParallelPoolOptions {
  resolveRepository: RepositoryProvider; resolveWorkerCommand: WorkerCommandProvider; reviewWipProvider: ReviewWipProvider;
  quotaGuard: QuotaVelocityGuard; quotaFamily: QuotaFamilyProvider; approvalVerifier: HumanApprovalVerifier; stateDirectory: string;
  supervisor?: ProcessGroupSupervisor; sessionFenceRegistry?: SessionFenceRegistry; clock?: () => number;
  hardCapPercent?: number; velocityRedPp?: number; failClosedOnMissingTelemetry?: boolean; freezeOnUnitFailure?: boolean; abortOnQuotaBreach?: boolean;
  onTerminationReport?: (report: ProcessGroupTerminationReport) => void;
  onQuotaBreach?: (event: { runId: string; triggerKind: BatchAbortTriggerKind; reason: string }) => void;
  maxConcurrency?: number; reviewWipLimit?: number; portRangeBase?: number; portStride?: number; pollIntervalMs?: number; workerTimeoutMs?: number;
}
export type UnitExecutorParallelPoolOptions = Omit<ParallelPoolOptions, 'resolveRepository' | 'resolveWorkerCommand' | 'reviewWipProvider'> & {
  unitExecutor: (ctx: ParallelPoolUnitExecutionContext) => Promise<void>;
};
type QuotaCheckOutcome = { kind: 'allowed'; serialLease: SerialBucketLease | null } | { kind: 'busy_3p'; reason: string } |
  { kind: 'breach'; triggerKind: BatchAbortTriggerKind; reason: string };
const breachKind = (kind: string): BatchAbortTriggerKind => kind === 'block_velocity_valve'
  ? 'quota_velocity_valve' : kind === 'block_no_bucket_telemetry' ? 'quota_missing_telemetry' : 'quota_hard_cap';

interface RunState {
  snapshot: PipelineRunSnapshot & { units: PipelineUnitSnapshot[] };
  plan: BatchExecutionPlan;
  controller: AbortController;
  done: Promise<void>;
  fencePromise?: Promise<unknown>;
  nextSlot: number;
}

const activeStatuses = new Set(['running', 'paused']);
const pendingStatuses = new Set(['pending', 'paused_wip_limit', 'paused_quota']);
const failureStatuses = new Set(['failed', 'failed_guard_violation', 'skipped_dependency']);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function limit(value: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < MIP_MIN_CONCURRENCY || value > max) {
    throw new RangeError(`${label} must be an integer between ${MIP_MIN_CONCURRENCY} and ${max}`);
  }
  return value;
}

function register(jobId: string): Promise<unknown> {
  const existing = registering.get(jobId);
  if (existing) return existing;
  const registration = leases.registerJob({
    plane: 'plane1', jobId, displayName: jobId, scheduleKind: 'webhook', initialOwnerPlane: 'ooh_plane1',
    cutoverApprovalReceipt: createSignedCutoverReceipt(registrationKey, {
      jobId, approvedBy: 'mip-internal-pool',
    }),
  }).catch((error: unknown) => {
    registering.delete(jobId);
    throw error;
  });
  registering.set(jobId, registration);
  return registration;
}

export class ParallelPool {
  readonly sessionFenceRegistry: SessionFenceRegistry;
  private readonly supervisor: ProcessGroupSupervisor;
  private readonly allocator: PortTempAllocator;
  private readonly maxConcurrency: number;
  private readonly reviewWipLimit: number;
  private readonly pollIntervalMs: number;
  private readonly workerTimeoutMs: number;
  private readonly clock: () => number;
  private readonly quotaLimits: QuotaClampLimits;
  private workerCommandSeq = 0;
  private readonly runs = new Map<string, RunState>();
  private readonly repository = new InMemoryGitWorktreeRepository();
  private readonly manager = new WorktreeManager({ repository: this.repository });

  constructor(private readonly options: ParallelPoolOptions | UnitExecutorParallelPoolOptions) {
    this.maxConcurrency = limit(options.maxConcurrency ?? MIP_DEFAULT_CONCURRENCY, MIP_MAX_CONCURRENCY, 'maxConcurrency');
    this.reviewWipLimit = limit(options.reviewWipLimit ?? MIP_DEFAULT_REVIEW_WIP_LIMIT, MIP_MAX_REVIEW_WIP_LIMIT, 'reviewWipLimit');
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    if (!Number.isInteger(this.pollIntervalMs) || this.pollIntervalMs < 10 || this.pollIntervalMs > 60_000) {
      throw new RangeError('pollIntervalMs must be an integer between 10 and 60000');
    }
    this.workerTimeoutMs = options.workerTimeoutMs ?? defaultWorkerTimeoutMs;
    if (!Number.isInteger(this.workerTimeoutMs) || this.workerTimeoutMs < 1 || this.workerTimeoutMs > 2_147_483_647) {
      throw new RangeError('workerTimeoutMs must be a positive timer interval');
    }
    const hardCapPercent = assertQuotaLimit(options.hardCapPercent ?? DEFAULT_HARD_CAP_PERCENT, DEFAULT_HARD_CAP_PERCENT, 'hardCapPercent');
    const velocityRedPp = assertQuotaLimit(options.velocityRedPp ?? DEFAULT_VELOCITY_RED_PP, DEFAULT_VELOCITY_RED_PP, 'velocityRedPp');
    if (options.supervisor && options.sessionFenceRegistry && options.supervisor.sessionFenceRegistry !== options.sessionFenceRegistry) {
      throw new Error('supervisor and sessionFenceRegistry must share the same instance');
    }
    this.clock = options.clock ?? Date.now;
    this.quotaLimits = { hardCapPercent, velocityRedPp, failClosedOnMissingTelemetry: options.failClosedOnMissingTelemetry ?? false };
    this.sessionFenceRegistry = options.sessionFenceRegistry ?? options.supervisor?.sessionFenceRegistry ??
      new SessionFenceRegistry({ store: new FileBackedSessionFenceStore(join(options.stateDirectory, 'session-fences.json')) });
    this.supervisor = options.supervisor ?? new ProcessGroupSupervisor({ sessionFenceRegistry: this.sessionFenceRegistry });
    this.allocator = new PortTempAllocator(join(options.stateDirectory, 'tmp'),
      options.portRangeBase ?? 20_000, options.portStride ?? 10, MIP_MAX_CONCURRENCY);
  }

  async start(plan: BatchExecutionPlan, receipt?: HumanApprovalReceipt | null): Promise<PipelineRunSnapshot> {
    const stablePlan = structuredClone(plan);
    const { planId, planSha256, ...payload } = stablePlan;
    const repoSlug = assertSafeRepoSlug(stablePlan.repoSlug).toLowerCase();
    const waves = buildTopologicalWaves(stablePlan.units);
    if (sha256(JSON.stringify(payload)) !== planSha256 || planId !== `plan-${planSha256}` ||
      repoSlug !== stablePlan.repoSlug || JSON.stringify(waves) !== JSON.stringify(stablePlan.waves) ||
      stablePlan.units.some((unit) => unit.riskTier !== 'green' && unit.riskTier !== 'yellow')) {
      throw new Error('Invalid execution plan');
    }
    const jobId = `mip:pool:${repoSlug}`;
    await register(jobId);
    const runId = `run-${randomUUID()}`;
    const state: RunState = {
      plan: stablePlan, controller: new AbortController(), done: Promise.resolve(), nextSlot: 0,
      snapshot: {
        runId, planId, repoSlug, status: 'running', peakActiveWorkers: 0,
        maxConcurrency: this.maxConcurrency, reviewWipLimit: this.reviewWipLimit, silentDowngradePermitted: false,
        units: stablePlan.units.map(({ unitId, issueNumbers }) => ({ unitId, issueNumbers, status: 'pending' })),
      },
    };
    const ready = Promise.withResolvers<PipelineRunSnapshot>();
    state.done = leases.tryAcquireAndRun({
      plane: 'plane1', jobId, holderId: runId, idempotencyKey: runId, triggerSource: 'manual_replay',
      handler: async (lease) => {
        if (stablePlan.units.some((unit) => unit.riskTier === 'yellow' || unit.requiresPlanApproval)) {
          await this.options.approvalVerifier.require(receipt, {
            action: 'plan_yellow_gate', targetId: planId, payloadSha256: planSha256,
          });
        }
        await this.sessionFenceRegistry.assertResumeAllowed(runId);
        this.runs.set(runId, state);
        ready.resolve(structuredClone(state.snapshot));
        await this.execute(state, lease);
      },
    }).then((outcome) => {
      if (!outcome.executed) throw new Error(`MIP pool lease refused: ${outcome.outcome}`);
      if (outcome.outcome === 'failed') throw outcome.error;
    }).catch((error: unknown) => {
      ready.reject(error);
      if (this.runs.has(runId) && state.snapshot.status !== 'aborted') {
        state.snapshot.status = 'failed';
        state.snapshot.error = message(error);
        for (const unit of state.snapshot.units) {
          if (pendingStatuses.has(unit.status)) {
            unit.status = 'failed';
            unit.error = state.snapshot.error;
          }
        }
      }
    });
    return ready.promise;
  }

  getRun(runId: string): PipelineRunSnapshot | null {
    const state = this.runs.get(runId);
    return state ? structuredClone(state.snapshot) : null;
  }

  listRuns(): readonly PipelineRunSnapshot[] {
    return [...this.runs.values()].map(({ snapshot }) => structuredClone(snapshot));
  }

  private ensureFenced(state: RunState, reason: string): Promise<unknown> {
    if (!state.fencePromise) {
      state.fencePromise = this.sessionFenceRegistry.fenceSession({ sessionId: state.snapshot.runId, runId: state.snapshot.runId, policyEpoch: 1, reason });
      void state.fencePromise.catch(() => {});
    }
    return state.fencePromise;
  }

  async abortRun(runId: string, reason: string): Promise<PipelineRunSnapshot> {
    const state = this.runs.get(runId);
    if (!state) throw new Error('Unknown pipeline run');
    if (state.controller.signal.aborted) { await state.done; await state.fencePromise?.catch(() => {}); return structuredClone(state.snapshot); }
    if (!activeStatuses.has(state.snapshot.status)) return structuredClone(state.snapshot);
    state.snapshot.abortReason = reason;
    const fence = this.ensureFenced(state, reason);
    state.controller.abort(new Error(reason));
    await fence; await state.done;
    return structuredClone(state.snapshot);
  }
  async waitForRun(runId: string): Promise<PipelineRunSnapshot> {
    const state = this.runs.get(runId); if (!state) throw new Error('Unknown pipeline run');
    await state.done; return structuredClone(state.snapshot);
  }
  async abortAllRuns(reason: string): Promise<void> {
    await Promise.allSettled([...this.runs.values()].map(async (s) => {
      if (activeStatuses.has(s.snapshot.status)) await this.abortRun(s.snapshot.runId, reason).catch(() => {});
      await Promise.allSettled([s.done, s.fencePromise]);
    }));
  }

  private async execute(state: RunState, lease: LeaseExecutionContext): Promise<void> {
    const { repoSlug, runId } = state.snapshot;
    const schedulerAbort = new AbortController();
    const signal = AbortSignal.any([state.controller.signal, lease.signal, schedulerAbort.signal]);
    let breachTriggered = false; let frozenByFailure = false;
    const triggerQuotaBreach = (triggerKind: BatchAbortTriggerKind, reason: string) => {
      if (breachTriggered || state.controller.signal.aborted) return;
      breachTriggered = true; state.snapshot.abortReason = reason;
      this.ensureFenced(state, reason);
      state.controller.abort(new Error(reason));
      try { this.options.onQuotaBreach?.({ runId, triggerKind, reason }); } catch { /* isolate observer error */ }
    };
    const unitExecutor = 'unitExecutor' in this.options ? this.options.unitExecutor : undefined;
    const families = [...new Set(state.plan.units.map((u) => typeof this.options.quotaFamily === 'function' ? this.options.quotaFamily(u) : this.options.quotaFamily))];
    const watchdog = this.options.abortOnQuotaBreach ? setInterval(() => {
      if (breachTriggered || state.controller.signal.aborted) return;
      try {
        for (const providerFamily of families) {
          const d = clampDispatchDecision(this.options.quotaGuard.evaluateDispatch({ requestId: `${runId}:watchdog:${providerFamily}`, providerFamily, nowMs: this.clock() }), this.quotaLimits);
          if (!d.allowed) { triggerQuotaBreach(breachKind(d.decision), d.humanReason); return; }
        }
      } catch { /* isolate timer callback error */ }
    }, this.pollIntervalMs).unref() : undefined;
    try {
      if (state.plan.units.length === 0) {
        state.snapshot.status = 'completed';
        return;
      }
      let gitCtx: { repoId: string; repoPath: string; worktreeRoot: string; gitDir: string; baseSha: string } | undefined;
      if (!unitExecutor) {
        const { repoPath, worktreeRoot } = await (this.options as ParallelPoolOptions).resolveRepository(repoSlug);
        const rootPath = await realpath(repoPath);
        const gitDir = await gitCommonDir(rootPath);
        const baseSha = (await git(rootPath, ['rev-parse', '--verify', mainRef])).trim();
        const repo = await this.repository.upsertRepo({
          name: repoSlug, rootPath, gitDir, defaultBranch: 'main', remoteUrl: null, worktreeBaseDir: worktreeRoot,
        });
        gitCtx = { repoId: repo.id, repoPath: rootPath, worktreeRoot, gitDir, baseSha };
      }
      const units = new Map(state.plan.units.map((unit) => [unit.unitId, unit]));
      const snapshots = new Map(state.snapshot.units.map((unit) => [unit.unitId, unit]));
      for (const wave of state.plan.waves) {
        if (frozenByFailure) break;
        signal.throwIfAborted();
        const todo: Array<{ unit: ExecutionUnit; snapshot: PipelineUnitSnapshot }> = [];
        for (const id of wave) {
          const unit = units.get(id);
          const snapshot = snapshots.get(id);
          if (!unit || !snapshot) throw new Error(`Missing execution unit ${id}`);
          if (unit.dependsOnUnitIds.some((parent) => snapshots.get(parent)?.status !== 'succeeded')) {
            snapshot.status = 'skipped_dependency';
            snapshot.error = 'A dependency failed';
          } else {
            todo.push({ unit, snapshot });
          }
        }
        const active = new Set<Promise<void>>();
        try {
          while (todo.length && !frozenByFailure) {
            signal.throwIfAborted();
            if (active.size >= this.maxConcurrency) {
              await Promise.race(active);
              continue;
            }
            if (!unitExecutor) {
              const pending = await (this.options as ParallelPoolOptions).reviewWipProvider.getPendingReviewCount(repoSlug, signal);
              if (frozenByFailure || signal.aborted) break;
              if (!Number.isSafeInteger(pending) || pending < 0) throw new Error('Invalid pending review count');
              if (pending + active.size >= this.reviewWipLimit) {
                for (const { snapshot } of todo) this.pause(snapshot, 'paused_wip_limit', 'Review WIP limit reached');
                state.snapshot.status = active.size ? 'running' : 'paused';
                await this.wait(signal, active);
                continue;
              }
            }
            let selected = -1;
            let quota: SerialBucketLease | null = null;
            for (const [index, entry] of todo.entries()) {
              const outcome = await this.checkQuota(entry.unit, runId, signal);
              if (frozenByFailure || signal.aborted) { if (outcome.kind === 'allowed') outcome.serialLease?.release(); break; }
              if (outcome.kind === 'allowed') { quota = outcome.serialLease; selected = index; break; }
              if (outcome.kind === 'breach' && this.options.abortOnQuotaBreach) { triggerQuotaBreach(outcome.triggerKind, outcome.reason); signal.throwIfAborted(); }
              this.pause(entry.snapshot, 'paused_quota', outcome.reason);
            }
            if (frozenByFailure || signal.aborted) { quota?.release(); break; }
            const next = todo[selected];
            if (!next) {
              state.snapshot.status = active.size ? 'running' : 'paused';
              await this.wait(signal, active);
              continue;
            }
            let slot: PortTempSlot | null = null;
            try {
              for (let index = 0; index < MIP_MAX_CONCURRENCY && !slot; index += 1) {
                slot = await this.allocator.acquire(state.nextSlot);
                state.nextSlot = (state.nextSlot + 1) % MIP_MAX_CONCURRENCY;
              }
            } catch (error) {
              quota?.release();
              throw error;
            }
            if (!slot) {
              quota?.release();
              await this.wait(signal, active);
              continue;
            }
            if (frozenByFailure || signal.aborted) { quota?.release(); await slot.release(); break; }
            todo.splice(selected, 1);
            state.snapshot.status = 'running';
            next.snapshot.status = 'running';
            delete next.snapshot.pauseReason;
            const task = this.runUnit({
              state, unit: next.unit, snapshot: next.snapshot, slot, serialLease: quota, gitCtx, unitExecutor, signal, lease,
            }).finally(() => {
              active.delete(task);
              if (this.options.freezeOnUnitFailure && failureStatuses.has(next.snapshot.status)) frozenByFailure = true;
            });
            active.add(task);
            state.snapshot.peakActiveWorkers = Math.max(state.snapshot.peakActiveWorkers, active.size);
          }
        } catch (error) {
          schedulerAbort.abort(error);
          throw error;
        } finally {
          await Promise.allSettled(active);
        }
      }
      signal.throwIfAborted();
      state.snapshot.status = state.snapshot.units.some((unit) => failureStatuses.has(unit.status)) ? 'failed' : 'completed';
    } catch (error) {
      if (!signal.aborted) throw error;
      if (!state.controller.signal.aborted) throw error;
      if (state.fencePromise) await state.fencePromise.catch(() => {});
      for (const unit of state.snapshot.units) {
        if (pendingStatuses.has(unit.status) || unit.status === 'running') {
          unit.status = 'aborted';
          delete unit.pauseReason;
        }
      }
      state.snapshot.status = 'aborted';
    } finally {
      if (watchdog) clearInterval(watchdog);
      if (state.fencePromise) await state.fencePromise.catch(() => {});
    }
  }

  private pause(snapshot: PipelineUnitSnapshot, status: 'paused_quota' | 'paused_wip_limit', reason: string): void {
    snapshot.status = status;
    snapshot.pauseReason = reason;
  }

  private async wait(signal: AbortSignal, active: ReadonlySet<Promise<void>>): Promise<void> {
    const timer = new AbortController();
    try {
      await Promise.race([...active, delay(this.pollIntervalMs, undefined, {
        signal: AbortSignal.any([signal, timer.signal]),
      })]);
    } finally {
      timer.abort();
    }
  }

  private async checkQuota(unit: ExecutionUnit, runId: string, signal: AbortSignal): Promise<QuotaCheckOutcome> {
    const providerFamily = typeof this.options.quotaFamily === 'function'
      ? this.options.quotaFamily(unit) : this.options.quotaFamily;
    try {
      const { decision: raw, serialLease } = await this.options.quotaGuard.evaluateAndAcquireDispatch({
        requestId: `${runId}:${unit.unitId}`, providerFamily, signal, nowMs: this.clock(),
      });
      const decision = clampDispatchDecision(raw, this.quotaLimits);
      if (!decision.allowed) {
        serialLease?.release();
        return { kind: 'breach', triggerKind: breachKind(decision.decision), reason: decision.humanReason };
      }
      return { kind: 'allowed', serialLease };
    } catch (error) {
      if (error instanceof SerialBucketContentionError) return { kind: 'busy_3p', reason: error.message };
      throw error;
    }
  }

  private async runWorker(command: WorkerCommand, cwd: string, slot: PortTempSlot,
    runId: string, unitId: string, signal: AbortSignal) {
    await this.sessionFenceRegistry.assertResumeAllowed(runId);
    signal.throwIfAborted();
    const workerId = `${runId}:${unitId}:cmd-${++this.workerCommandSeq}`;
    const port = String(slot.port);
    const out = { text: '', bytes: 0, truncated: false }; const err = { text: '', bytes: 0, truncated: false };
    const push = (buf: typeof out, c: string) => {
      if (buf.truncated) return;
      const len = Buffer.byteLength(c, 'utf8');
      if (buf.bytes + len <= maxWorkerOutputBytes) { buf.text += c; buf.bytes += len; }
      else { buf.text += Buffer.from(c, 'utf8').subarray(0, maxWorkerOutputBytes - buf.bytes).toString('utf8'); buf.bytes = maxWorkerOutputBytes; buf.truncated = true; }
    };
    const handle = await this.supervisor.spawnManaged({
      ...command, ...terminationOptions, runId: workerId, sessionId: workerId, policyEpoch: 1, cwd,
      env: { ...process.env, ...command.env, PORT: port, TMPDIR: slot.tmpDir, MIP_WORKER_PORT: port, MIP_FORBID_PKG_INSTALL: '1' },
      onStdout: (c) => push(out, c), onStderr: (c) => push(err, c),
    });
    const interruption = Promise.withResolvers<never>();
    void interruption.promise.catch(() => {});
    let termination: Promise<ProcessGroupTerminationReport> | undefined;
    let timedOut = false; let confirmedZeroOrphans = false; let slaExceeded = false; let reported = false;
    const reportOnce = (r: ProcessGroupTerminationReport | null | undefined) => {
      if (r && !reported) { reported = true; try { this.options.onTerminationReport?.(r); } catch { /* isolate observer error */ } }
    };
    const terminate = (reason: TerminationReason) => {
      if (termination || handle.child.exitCode !== null || handle.child.signalCode !== null) return;
      timedOut = reason === 'worker_timeout';
      termination = handle.terminate({ reason, ...terminationOptions });
      void termination.catch(interruption.reject);
    };
    const onAbort = () => terminate(signal.reason instanceof Error && signal.reason.message
      ? signal.reason.message : typeof signal.reason === 'string' && signal.reason ? signal.reason : 'manual_kill');
    const timer = setTimeout(() => terminate('worker_timeout'), this.workerTimeoutMs).unref();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) onAbort();
      const result = await Promise.race([handle.exitPromise, interruption.promise]);
      const report = await termination ?? result.terminationReport;
      confirmedZeroOrphans = report?.confirmedZeroOrphans ?? false; reportOnce(report);
      if (timedOut) throw new Error(`Worker timed out after ${this.workerTimeoutMs}ms`);
      signal.throwIfAborted();
      return { exitCode: result.exitCode, signal: result.signal, stdout: out.text, stderr: err.text,
        stdoutTruncated: out.truncated, stderrTruncated: err.truncated, terminationReport: report ?? null, permissionViolation: result.permissionViolation };
    } catch (error) {
      if (error instanceof ProcessGroupKillSlaError) slaExceeded = true;
      throw error;
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      if (!confirmedZeroOrphans && !slaExceeded) {
        reportOnce(await terminateProcessGroup(handle.pgid, {
          ...terminationOptions, rootPid: handle.pid, fenceToken: handle.fenceToken, reason: 'mip_worker_orphan_sweep',
        }));
      }
    }
  }

  private async runUnit(input: {
    state: RunState; unit: ExecutionUnit; snapshot: PipelineUnitSnapshot; slot: PortTempSlot; serialLease: SerialBucketLease | null;
    gitCtx?: { repoId: string; repoPath: string; worktreeRoot: string; gitDir: string; baseSha: string };
    unitExecutor?: (ctx: ParallelPoolUnitExecutionContext) => Promise<void>; signal: AbortSignal; lease: LeaseExecutionContext;
  }): Promise<void> {
    const { state, unit, snapshot, slot, gitCtx, unitExecutor, signal, lease } = input;
    const { repoSlug, runId } = state.snapshot;
    const branchName = `mip/${runId}/${unit.unitId}`;
    Object.assign(snapshot, gitCtx ? { branchName, baseSha: gitCtx.baseSha, port: slot.port, slotIndex: slot.slotIndex }
      : { port: slot.port, slotIndex: slot.slotIndex });
    let worktreePath: string | undefined;
    try {
      signal.throwIfAborted();
      if (unitExecutor) {
        const activeCmds = new Set<Promise<unknown>>();
        const exec = Promise.resolve().then(() => unitExecutor({
          repoSlug, runId, unit: structuredClone(unit), slot, signal,
          runSupervisedCommand: (command, cwd) => {
            const p = this.runWorker(command, cwd ?? slot.tmpDir, slot, runId, unit.unitId, signal).then(({ permissionViolation: _, ...o }) => o);
            activeCmds.add(p); return p.finally(() => { activeCmds.delete(p); });
          },
        }));
        void exec.catch(() => {});
        let onAbort: (() => void) | undefined;
        const abortRace = new Promise<never>((_, reject) => {
          onAbort = () => {
            void Promise.allSettled([...activeCmds]).then(async () => {
              let g: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([exec.catch(() => {}), new Promise<void>((r) => { g = setTimeout(r, 150).unref(); })]);
              if (g) clearTimeout(g);
              reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
            });
          };
          if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
        });
        void abortRace.catch(() => {});
        try { await Promise.race([exec, abortRace]); } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
        signal.throwIfAborted(); return;
      }
      const gitOptions = this.options as ParallelPoolOptions;
      const { repoId, worktreeRoot, gitDir, baseSha } = gitCtx!;
      const command = await gitOptions.resolveWorkerCommand({ repoSlug, runId, unit: structuredClone(unit), signal });
      signal.throwIfAborted();
      const addLock = await repositoryWriteMutex.acquire({ bucketKey: gitDir, holderId: branchName, mode: 'queue', signal });
      try {
        const record = await this.manager.createWorktree({ repoId, branchName, baseRef: baseSha, worktreeRoot });
        worktreePath = record.worktreePath;
      } finally {
        addLock.release();
      }
      const guard = await LockfileIntegrityGuard.capture(worktreePath, baseSha);
      const result = await this.runWorker(command, worktreePath, slot, runId, unit.unitId, signal);
      signal.throwIfAborted();
      const modified = await guard.verify();
      if (result.exitCode !== 0 || result.permissionViolation) throw new Error(`Worker exited with status ${result.exitCode}`);
      if (!modified.length) throw new Error('Worker produced no changes');
      if (!unit.conflictDomains.includes('*') && modified.some((path) => !unit.conflictDomains.includes(conflictDomain(path)))) {
        throw new Error('Worker changed files outside its planned conflict domains');
      }
      if ((await git(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'])).trim() !== `refs/heads/${branchName}`) {
        throw new Error('Worker switched branches');
      }
      await git(worktreePath, ['merge-base', '--is-ancestor', baseSha, 'HEAD']);
      if ((await git(worktreePath, ['status', '--porcelain', '--untracked-files=all'])).length) {
        await git(worktreePath, ['add', '--all']);
        await git(worktreePath, ['-c', 'user.name=MIP', '-c', 'user.email=mip@example.invalid',
          'commit', '--no-gpg-sign', '-m', `Batch ${unit.issueNumbers.map((number) => `#${number}`).join(', ')}`]);
      }
      const candidateSha = (await git(worktreePath, ['rev-parse', 'HEAD'])).trim();
      await guard.verify();
      if (candidateSha === baseSha) throw new Error('Worker produced no candidate commit');
      const candidatePath = worktreePath;
      const reviewId = await lease.commitSideEffect(() => {
        signal.throwIfAborted();
        return gitOptions.reviewWipProvider.publishCandidate({
          repoSlug, runId, unit: structuredClone(unit), branchName, candidateSha, worktreePath: candidatePath, signal,
        });
      });
      if (!reviewId) throw new Error('Review publisher returned no review ID');
      snapshot.candidateSha = candidateSha;
      snapshot.reviewId = reviewId;
    } catch (error) {
      snapshot.error = message(error);
      if (error instanceof GuardViolationError) {
        snapshot.status = 'failed_guard_violation';
        snapshot.guardViolation = error.code;
      } else {
        snapshot.status = state.controller.signal.aborted ? 'aborted' : 'failed';
      }
    } finally {
      input.serialLease?.release();
      try {
        if (worktreePath && gitCtx) {
          const removeLock = await repositoryWriteMutex.acquire({ bucketKey: gitCtx.gitDir, holderId: branchName, mode: 'queue' });
          try {
            await this.manager.removeWorktree({ repoPath: gitCtx.repoPath, worktreePath, force: true });
          } finally {
            removeLock.release();
          }
        }
      } catch (error) {
        snapshot.error = [snapshot.error, `Worktree cleanup: ${message(error)}`].filter(Boolean).join('\n');
        if (snapshot.status === 'running') snapshot.status = 'failed';
      } finally {
        try {
          await slot.release();
        } catch (error) {
          snapshot.error = [snapshot.error, `TMPDIR cleanup: ${message(error)}`].filter(Boolean).join('\n');
          if (snapshot.status === 'running') snapshot.status = 'failed';
        }
        if (snapshot.status === 'running') snapshot.status = signal.aborted ? 'aborted' : 'succeeded';
      }
    }
  }
}

export async function assertCandidateBranch(repoPath: string, branchName: string, candidateSha: string): Promise<void> {
  const result = await gitResult(repoPath, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
  if (result.exitCode !== 0 || result.stdout.trim() !== candidateSha) throw new Error('Candidate branch changed');
}
