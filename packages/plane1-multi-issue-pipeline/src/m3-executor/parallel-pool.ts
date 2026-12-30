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
import { ProcessGroupSupervisor, terminateProcessGroup } from '../../../plane1-runtime-guard/src/process-group-supervisor';
import type { ProcessGroupTerminationReport, TerminationReason } from '../../../plane1-runtime-guard/src/process-group-supervisor';
import { QuotaVelocityGuard } from '../../../plane1-runtime-guard/src/quota-velocity-guard';
import { SerialBucketContentionError, SerialBucketMutex } from '../../../plane1-runtime-guard/src/serial-bucket-mutex';
import type { SerialBucketLease } from '../../../plane1-runtime-guard/src/serial-bucket-mutex';
import { FileBackedSessionFenceStore, SessionFenceRegistry } from '../../../plane1-runtime-guard/src/session-fence';
import { sha256 } from '../approval-receipt';
import type { HumanApprovalVerifier } from '../approval-receipt';
import type { BatchExecutionPlan, ExecutionUnit, HumanApprovalReceipt, PipelineRunSnapshot,
  PipelineUnitSnapshot } from '../client-types';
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
const terminationOptions = { gracePeriodMs: 150, maxTotalSlaMs: 4_000 };

const registrationKey = randomBytes(32).toString('hex');
const leases = new SingleActiveLeaseCoordinator({
  store: new InMemoryLeaseStore(), cutoverReceiptSigningSecret: registrationKey,
});
const registering = new Map<string, Promise<unknown>>();
export const repositoryWriteMutex = new SerialBucketMutex();

export interface ParallelPoolOptions {
  resolveRepository: RepositoryProvider;
  resolveWorkerCommand: WorkerCommandProvider;
  reviewWipProvider: ReviewWipProvider;
  quotaGuard: QuotaVelocityGuard;
  quotaFamily: QuotaFamilyProvider;
  approvalVerifier: HumanApprovalVerifier;
  stateDirectory: string;
  maxConcurrency?: number;
  reviewWipLimit?: number;
  portRangeBase?: number;
  portStride?: number;
  pollIntervalMs?: number;
  workerTimeoutMs?: number;
}

interface RunState {
  snapshot: PipelineRunSnapshot & { units: PipelineUnitSnapshot[] };
  plan: BatchExecutionPlan;
  controller: AbortController;
  done: Promise<void>;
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
  private readonly runs = new Map<string, RunState>();
  private readonly repository = new InMemoryGitWorktreeRepository();
  private readonly manager = new WorktreeManager({ repository: this.repository });

  constructor(private readonly options: ParallelPoolOptions) {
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
    this.sessionFenceRegistry = new SessionFenceRegistry({
      store: new FileBackedSessionFenceStore(join(options.stateDirectory, 'session-fences.json')),
    });
    this.supervisor = new ProcessGroupSupervisor({ sessionFenceRegistry: this.sessionFenceRegistry });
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

  async abortRun(runId: string, reason: string): Promise<PipelineRunSnapshot> {
    const state = this.runs.get(runId);
    if (!state) throw new Error('Unknown pipeline run');
    if (state.controller.signal.aborted) {
      await state.done;
      return structuredClone(state.snapshot);
    }
    if (!activeStatuses.has(state.snapshot.status)) return structuredClone(state.snapshot);
    state.snapshot.abortReason = reason;
    state.controller.abort(new Error(reason));
    await this.sessionFenceRegistry.fenceSession({ sessionId: runId, runId, policyEpoch: 1, reason });
    await state.done;
    return structuredClone(state.snapshot);
  }

  private async execute(state: RunState, lease: LeaseExecutionContext): Promise<void> {
    const { repoSlug } = state.snapshot;
    const schedulerAbort = new AbortController();
    const signal = AbortSignal.any([state.controller.signal, lease.signal, schedulerAbort.signal]);
    try {
      if (state.plan.units.length === 0) {
        state.snapshot.status = 'completed';
        return;
      }
      const { repoPath, worktreeRoot } = await this.options.resolveRepository(repoSlug);
      const rootPath = await realpath(repoPath);
      const gitDir = await gitCommonDir(rootPath);
      const baseSha = (await git(rootPath, ['rev-parse', '--verify', mainRef])).trim();
      const repo = await this.repository.upsertRepo({
        name: repoSlug, rootPath, gitDir, defaultBranch: 'main', remoteUrl: null, worktreeBaseDir: worktreeRoot,
      });
      const units = new Map(state.plan.units.map((unit) => [unit.unitId, unit]));
      const snapshots = new Map(state.snapshot.units.map((unit) => [unit.unitId, unit]));
      for (const wave of state.plan.waves) {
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
          while (todo.length) {
            signal.throwIfAborted();
            if (active.size >= this.maxConcurrency) {
              await Promise.race(active);
              continue;
            }
            const pending = await this.options.reviewWipProvider.getPendingReviewCount(repoSlug, signal);
            if (!Number.isSafeInteger(pending) || pending < 0) throw new Error('Invalid pending review count');
            if (pending + active.size >= this.reviewWipLimit) {
              for (const { snapshot } of todo) this.pause(snapshot, 'paused_wip_limit', 'Review WIP limit reached');
              state.snapshot.status = active.size ? 'running' : 'paused';
              await this.wait(signal, active);
              continue;
            }
            let selected = -1;
            let quota: SerialBucketLease | null = null;
            for (const [index, entry] of todo.entries()) {
              const decision = await this.checkQuota(entry.unit, state.snapshot.runId, signal);
              if (typeof decision === 'string') {
                this.pause(entry.snapshot, 'paused_quota', decision);
              } else {
                quota = decision;
                selected = index;
                break;
              }
            }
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
            todo.splice(selected, 1);
            state.snapshot.status = 'running';
            next.snapshot.status = 'running';
            delete next.snapshot.pauseReason;
            const task = this.runUnit({
              state, unit: next.unit, snapshot: next.snapshot, slot, serialLease: quota,
              repoId: repo.id, repoPath: rootPath, worktreeRoot, gitDir, baseSha, signal, lease,
            }).finally(() => { active.delete(task); });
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
      for (const unit of state.snapshot.units) {
        if (pendingStatuses.has(unit.status) || unit.status === 'running') {
          unit.status = 'aborted';
          delete unit.pauseReason;
        }
      }
      state.snapshot.status = 'aborted';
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

  private async checkQuota(unit: ExecutionUnit, runId: string, signal: AbortSignal): Promise<SerialBucketLease | null | string> {
    const providerFamily = typeof this.options.quotaFamily === 'function'
      ? this.options.quotaFamily(unit) : this.options.quotaFamily;
    try {
      const { decision, serialLease } = await this.options.quotaGuard.evaluateAndAcquireDispatch({
        requestId: `${runId}:${unit.unitId}`, providerFamily, signal,
      });
      if (!decision.allowed || decision.evaluatedBuckets.some((bucket) =>
        bucket.usedPercent >= 90 || bucket.velocityExcessPp >= 15)) {
        serialLease?.release();
        return decision.allowed ? 'Quota exceeded the MIP hard threshold' : decision.humanReason;
      }
      return serialLease;
    } catch (error) {
      if (error instanceof SerialBucketContentionError) return error.message;
      throw error;
    }
  }

  private async runWorker(command: WorkerCommand, cwd: string, slot: PortTempSlot,
    runId: string, unitId: string, signal: AbortSignal) {
    await this.sessionFenceRegistry.assertResumeAllowed(runId);
    signal.throwIfAborted();
    const workerId = `${runId}:${unitId}`;
    const port = String(slot.port);
    const handle = await this.supervisor.spawnManaged({
      ...command, ...terminationOptions, runId: workerId, sessionId: workerId, policyEpoch: 1, cwd,
      env: { ...process.env, ...command.env, PORT: port, TMPDIR: slot.tmpDir,
        MIP_WORKER_PORT: port, MIP_FORBID_PKG_INSTALL: '1' },
    });
    const interruption = Promise.withResolvers<never>();
    let termination: Promise<ProcessGroupTerminationReport> | undefined;
    let timedOut = false;
    let confirmedZeroOrphans = false;
    const terminate = (reason: TerminationReason) => {
      if (termination || handle.child.exitCode !== null || handle.child.signalCode !== null) return;
      timedOut = reason === 'worker_timeout';
      termination = handle.terminate({ reason, ...terminationOptions });
      void termination.catch(interruption.reject);
    };
    const onAbort = () => terminate('manual_kill');
    const timer = setTimeout(() => terminate('worker_timeout'), this.workerTimeoutMs);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) onAbort();
      const result = await Promise.race([handle.exitPromise, interruption.promise]);
      const report = await termination ?? result.terminationReport;
      confirmedZeroOrphans = report?.confirmedZeroOrphans ?? false;
      if (timedOut) throw new Error(`Worker timed out after ${this.workerTimeoutMs}ms`);
      signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (!confirmedZeroOrphans) {
        // The same group sweep used by the supervisor does not fence a naturally completed worker.
        await terminateProcessGroup(handle.pgid, {
          ...terminationOptions, rootPid: handle.pid, fenceToken: handle.fenceToken, reason: 'mip_worker_orphan_sweep',
        });
      }
    }
  }

  private async runUnit(input: {
    state: RunState; unit: ExecutionUnit; snapshot: PipelineUnitSnapshot; slot: PortTempSlot;
    serialLease: SerialBucketLease | null; repoId: string; repoPath: string; worktreeRoot: string;
    gitDir: string; baseSha: string; signal: AbortSignal; lease: LeaseExecutionContext;
  }): Promise<void> {
    const { state, unit, snapshot, slot, repoId, repoPath, worktreeRoot, gitDir, baseSha, signal, lease } = input;
    const { repoSlug, runId } = state.snapshot;
    const branchName = `mip/${runId}/${unit.unitId}`;
    Object.assign(snapshot, { branchName, baseSha, port: slot.port, slotIndex: slot.slotIndex });
    let worktreePath: string | undefined;
    try {
      signal.throwIfAborted();
      const command = await this.options.resolveWorkerCommand({ repoSlug, runId, unit: structuredClone(unit), signal });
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
        return this.options.reviewWipProvider.publishCandidate({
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
        if (worktreePath) {
          const removeLock = await repositoryWriteMutex.acquire({ bucketKey: gitDir, holderId: branchName, mode: 'queue' });
          try {
            await this.manager.removeWorktree({ repoPath, worktreePath, force: true });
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
