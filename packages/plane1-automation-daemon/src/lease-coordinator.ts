import crypto from 'node:crypto';
import {
  CrossPlaneViolationError,
  CutoverApprovalRequiredError,
  PLANE1,
  assertPlane1,
  systemClock,
  type AutomationPlane,
  type Clock,
  type MisfirePolicy,
  type OwnerPlane,
  type RunStatus,
  type RunTriggerSource,
} from './types.js';

export interface CutoverApprovalReceipt {
  readonly receiptId: string;
  readonly jobId: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly approvalToken: string;
}

export interface RegisterManagedJobInput {
  readonly plane: AutomationPlane;
  readonly jobId: string;
  readonly displayName: string;
  readonly scheduleKind: 'cron' | 'one_shot' | 'webhook';
  readonly cronExpression?: string;
  readonly timezone?: string;
  readonly oneShotRunAt?: string;
  readonly misfirePolicy?: MisfirePolicy;
  /**
   * Jobs default to `'legacy_orca'`. Starting directly in `'ooh_plane1'`
   * requires a valid `cutoverApprovalReceipt`.
   */
  readonly initialOwnerPlane?: OwnerPlane;
  readonly cutoverApprovalReceipt?: CutoverApprovalReceipt;
  readonly enabled?: boolean;
}

export interface ManagedAutomationJob {
  readonly jobId: string;
  readonly plane: AutomationPlane;
  readonly displayName: string;
  readonly scheduleKind: 'cron' | 'one_shot' | 'webhook';
  readonly cronExpression: string | null;
  readonly timezone: string;
  readonly oneShotRunAt: string | null;
  readonly misfirePolicy: MisfirePolicy;
  readonly ownerPlane: OwnerPlane;
  readonly cutoverApprovalReceiptId: string | null;
  readonly cutoverApprovedBy: string | null;
  readonly cutoverApprovedAt: string | null;
  readonly enabled: boolean;
}

export interface AutomationLeaseRecord {
  readonly jobId: string;
  readonly plane: AutomationPlane;
  readonly ownerPlane: OwnerPlane;
  readonly holderId: string | null;
  readonly fencingToken: number;
  readonly leaseAcquiredAtMs: number | null;
  readonly leaseExpiresAtMs: number | null;
  readonly lastIdempotencyKey: string | null;
  readonly cutoverApprovalReceiptId: string | null;
}

export interface AutomationRunRecord {
  readonly runId: string;
  readonly jobId: string;
  readonly plane: AutomationPlane;
  readonly ownerPlane: OwnerPlane;
  readonly idempotencyKey: string;
  readonly fencingToken: number;
  readonly holderId: string;
  readonly triggerSource: RunTriggerSource;
  readonly status: RunStatus;
  readonly scheduledSlotIso: string | null;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly errorMessage: string | null;
  readonly metadata: Record<string, unknown>;
}

export type CutoverAuditAction =
  | 'job_registered'
  | 'cutover_to_ooh_plane1'
  | 'cutover_denied_missing_receipt'
  | 'rollback_to_legacy_orca'
  | 'cross_plane_ack_rejected';

export interface CutoverAuditRecord {
  readonly seq: number;
  readonly plane: AutomationPlane;
  readonly jobId: string;
  readonly action: CutoverAuditAction;
  readonly fromOwnerPlane: OwnerPlane | null;
  readonly toOwnerPlane: OwnerPlane | null;
  readonly fencingToken: number;
  readonly approvalReceiptId: string | null;
  readonly actor: string;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface LeaseExecutionContext {
  readonly plane: AutomationPlane;
  readonly jobId: string;
  readonly runId: string;
  readonly fencingToken: number;
  readonly holderId: string;
  readonly idempotencyKey: string;
  readonly leaseExpiresAtMs: number;
  /**
   * Verifies that this worker still holds the authoritative monotonic fencing
   * token before committing external side effects.
   */
  readonly isFencingTokenCurrent: () => Promise<boolean>;
}

export interface TryAcquireAndRunInput<TResult> {
  /** Runtime-enforced `plane === 'plane1'`. Any other value is rejected without ACK. */
  readonly plane: string;
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly holderId: string;
  readonly triggerSource: RunTriggerSource;
  readonly leaseTtlMs?: number;
  readonly scheduledSlotIso?: string;
  readonly metadata?: Record<string, unknown>;
  readonly handler: (
    ctx: LeaseExecutionContext,
  ) => Promise<TResult> | TResult;
}

export type AcquireAndRunResult<TResult> =
  | {
      readonly executed: true;
      readonly outcome: 'succeeded';
      readonly plane: AutomationPlane;
      readonly runId: string;
      readonly fencingToken: number;
      readonly result: TResult;
    }
  | {
      readonly executed: true;
      readonly outcome: 'failed';
      readonly plane: AutomationPlane;
      readonly runId: string;
      readonly fencingToken: number;
      readonly error: unknown;
    }
  | {
      readonly executed: false;
      readonly outcome: 'skipped_legacy_owner';
      readonly plane: AutomationPlane;
      readonly auditRunId: string;
      readonly ownerPlane: 'legacy_orca';
    }
  | {
      readonly executed: false;
      readonly outcome: 'rejected_duplicate';
      readonly plane: AutomationPlane;
      readonly auditRunId: string;
      readonly existingRunId: string;
      readonly existingStatus: 'running' | 'succeeded';
    }
  | {
      readonly executed: false;
      readonly outcome: 'rejected_lease_conflict';
      readonly plane: AutomationPlane;
      readonly auditRunId: string;
      readonly currentHolderId: string;
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly executed: false;
      readonly outcome: 'rejected_cross_plane';
      readonly plane: AutomationPlane;
      readonly auditRunId: string;
      readonly receivedPlane: unknown;
    };

export interface CutoverJobInput {
  readonly plane: string;
  readonly jobId: string;
  readonly cutoverApprovalReceipt?: CutoverApprovalReceipt | null;
  readonly reason: string;
}

export interface RollbackJobInput {
  readonly plane: string;
  readonly jobId: string;
  readonly actor: string;
  readonly reason: string;
}

export interface AcknowledgeEventInput {
  readonly plane: string;
  readonly jobId: string;
  readonly eventId: string;
  readonly actor?: string;
}

export type AcknowledgeEventResult =
  | {
      readonly acknowledged: true;
      readonly plane: AutomationPlane;
      readonly jobId: string;
      readonly eventId: string;
    }
  | {
      readonly acknowledged: false;
      readonly outcome: 'rejected_cross_plane';
      readonly plane: AutomationPlane;
      readonly receivedPlane: unknown;
      readonly reason: string;
    };

export type AtomicAcquireResult =
  | {
      readonly acquired: true;
      readonly runId: string;
      readonly fencingToken: number;
      readonly leaseExpiresAtMs: number;
    }
  | {
      readonly acquired: false;
      readonly outcome: 'skipped_legacy_owner';
      readonly auditRunId: string;
    }
  | {
      readonly acquired: false;
      readonly outcome: 'rejected_duplicate';
      readonly auditRunId: string;
      readonly existingRunId: string;
      readonly existingStatus: 'running' | 'succeeded';
    }
  | {
      readonly acquired: false;
      readonly outcome: 'rejected_lease_conflict';
      readonly auditRunId: string;
      readonly currentHolderId: string;
      readonly leaseExpiresAtMs: number;
    };

export interface LeaseStore {
  registerJob(
    input: RegisterManagedJobInput,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }>;
  getJob(jobId: string): Promise<ManagedAutomationJob | null>;
  getLease(jobId: string): Promise<AutomationLeaseRecord | null>;
  listRuns(jobId?: string): Promise<readonly AutomationRunRecord[]>;
  listCutoverAudit(jobId?: string): Promise<readonly CutoverAuditRecord[]>;
  cutoverToPlane1(
    jobId: string,
    receipt: CutoverApprovalReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord>;
  recordCutoverDenied(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<void>;
  rollbackToLegacy(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord>;
  atomicTryAcquire(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    leaseTtlMs: number;
    nowMs: number;
    scheduledSlotIso: string | null;
    metadata: Record<string, unknown>;
  }): Promise<AtomicAcquireResult>;
  completeRunAndReleaseLease(params: {
    jobId: string;
    runId: string;
    holderId: string;
    fencingToken: number;
    status: 'succeeded' | 'failed';
    errorMessage: string | null;
    nowMs: number;
  }): Promise<void>;
  renewLease(params: {
    jobId: string;
    holderId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<{ renewed: boolean; leaseExpiresAtMs: number | null }>;
  isFencingTokenCurrent(jobId: string, fencingToken: number): Promise<boolean>;
  recordCrossPlaneRejection(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    receivedPlane: unknown;
    nowMs: number;
    reason: string;
  }): Promise<string>;
}

function validateCutoverReceipt(
  jobId: string,
  receipt: CutoverApprovalReceipt | null | undefined,
  verifier?: (receipt: CutoverApprovalReceipt) => boolean,
): CutoverApprovalReceipt {
  if (!receipt || typeof receipt !== 'object') {
    throw new CutoverApprovalRequiredError(
      jobId,
      'missing explicit cutoverApprovalReceipt (auto-takeover from legacy_orca is forbidden)',
    );
  }
  const receiptId = receipt.receiptId?.trim() ?? '';
  const approvedBy = receipt.approvedBy?.trim() ?? '';
  const approvalToken = receipt.approvalToken?.trim() ?? '';
  const approvedAt = receipt.approvedAt?.trim() ?? '';

  if (receiptId.length < 8) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.receiptId must be at least 8 characters',
    );
  }
  if (receipt.jobId !== jobId) {
    throw new CutoverApprovalRequiredError(
      jobId,
      `cutoverApprovalReceipt.jobId "${receipt.jobId}" does not match target job "${jobId}"`,
    );
  }
  if (approvedBy.length === 0) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.approvedBy must be non-empty',
    );
  }
  if (approvalToken.length < 8) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.approvalToken must be at least 8 characters',
    );
  }
  if (!Number.isFinite(Date.parse(approvedAt))) {
    throw new CutoverApprovalRequiredError(
      jobId,
      `cutoverApprovalReceipt.approvedAt must be a valid ISO timestamp, got "${approvedAt}"`,
    );
  }
  if (verifier && !verifier(receipt)) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt failed signature/policy verification',
    );
  }
  return {
    receiptId,
    jobId,
    approvedBy,
    approvedAt,
    approvalToken,
  };
}

/**
 * Serializable, race-free in-memory LeaseStore for local E2E testing and
 * 20-way concurrency stress verification. Mirrors every constraint of
 * `sql/001_plane1_automation_leases.sql`.
 */
export class InMemoryLeaseStore implements LeaseStore {
  private readonly jobs = new Map<string, ManagedAutomationJob>();
  private readonly leases = new Map<string, AutomationLeaseRecord>();
  private readonly runs: AutomationRunRecord[] = [];
  private readonly activeOrSucceededByJobIdemp = new Map<
    string,
    { runId: string; status: 'running' | 'succeeded' }
  >();
  private readonly cutoverAudit: CutoverAuditRecord[] = [];
  private readonly jobLocks = new Map<string, Promise<void>>();
  private nextAuditSeq = 1;

  private async withJobLock<T>(jobId: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = this.jobLocks.get(jobId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.jobLocks.set(
      jobId,
      previous.then(() => current),
    );
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async registerJob(
    input: RegisterManagedJobInput,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    return this.withJobLock(input.jobId, () => {
      if (this.jobs.has(input.jobId)) {
        throw new Error(`Job already registered: "${input.jobId}"`);
      }

      const ownerPlane: OwnerPlane = input.initialOwnerPlane ?? 'legacy_orca';
      let receipt: CutoverApprovalReceipt | null = null;
      if (ownerPlane === 'ooh_plane1') {
        receipt = validateCutoverReceipt(
          input.jobId,
          input.cutoverApprovalReceipt,
        );
      }

      const job: ManagedAutomationJob = {
        jobId: input.jobId,
        plane: PLANE1,
        displayName: input.displayName,
        scheduleKind: input.scheduleKind,
        cronExpression: input.cronExpression ?? null,
        timezone: input.timezone ?? 'Asia/Shanghai',
        oneShotRunAt: input.oneShotRunAt ?? null,
        misfirePolicy: input.misfirePolicy ?? 'coalesce_once',
        ownerPlane,
        cutoverApprovalReceiptId: receipt?.receiptId ?? null,
        cutoverApprovedBy: receipt?.approvedBy ?? null,
        cutoverApprovedAt: receipt?.approvedAt ?? null,
        enabled: input.enabled ?? true,
      };

      const lease: AutomationLeaseRecord = {
        jobId: input.jobId,
        plane: PLANE1,
        ownerPlane,
        holderId: null,
        fencingToken: ownerPlane === 'ooh_plane1' ? 1 : 0,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastIdempotencyKey: null,
        cutoverApprovalReceiptId: receipt?.receiptId ?? null,
      };

      this.jobs.set(input.jobId, job);
      this.leases.set(input.jobId, lease);
      this.appendAudit({
        jobId: input.jobId,
        action: 'job_registered',
        fromOwnerPlane: null,
        toOwnerPlane: ownerPlane,
        fencingToken: lease.fencingToken,
        approvalReceiptId: receipt?.receiptId ?? null,
        actor: receipt?.approvedBy ?? 'system',
        reason: `registered_with_owner:${ownerPlane}`,
        createdAtMs: nowMs,
      });

      return { job, lease };
    });
  }

  async getJob(jobId: string): Promise<ManagedAutomationJob | null> {
    return this.jobs.get(jobId) ?? null;
  }

  async getLease(jobId: string): Promise<AutomationLeaseRecord | null> {
    return this.leases.get(jobId) ?? null;
  }

  async listRuns(jobId?: string): Promise<readonly AutomationRunRecord[]> {
    if (!jobId) {
      return [...this.runs];
    }
    return this.runs.filter((run) => run.jobId === jobId);
  }

  async listCutoverAudit(jobId?: string): Promise<readonly CutoverAuditRecord[]> {
    if (!jobId) {
      return [...this.cutoverAudit];
    }
    return this.cutoverAudit.filter((entry) => entry.jobId === jobId);
  }

  async cutoverToPlane1(
    jobId: string,
    receipt: CutoverApprovalReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    return this.withJobLock(jobId, () => {
      const job = this.jobs.get(jobId);
      const lease = this.leases.get(jobId);
      if (!job || !lease) {
        throw new Error(`Unknown automation job: "${jobId}"`);
      }

      const nextFencingToken = lease.fencingToken + 1;
      const updatedJob: ManagedAutomationJob = {
        ...job,
        ownerPlane: 'ooh_plane1',
        cutoverApprovalReceiptId: receipt.receiptId,
        cutoverApprovedBy: receipt.approvedBy,
        cutoverApprovedAt: receipt.approvedAt,
      };
      const updatedLease: AutomationLeaseRecord = {
        ...lease,
        ownerPlane: 'ooh_plane1',
        fencingToken: nextFencingToken,
        cutoverApprovalReceiptId: receipt.receiptId,
      };

      this.jobs.set(jobId, updatedJob);
      this.leases.set(jobId, updatedLease);
      this.appendAudit({
        jobId,
        action: 'cutover_to_ooh_plane1',
        fromOwnerPlane: job.ownerPlane,
        toOwnerPlane: 'ooh_plane1',
        fencingToken: nextFencingToken,
        approvalReceiptId: receipt.receiptId,
        actor: receipt.approvedBy,
        reason,
        createdAtMs: nowMs,
      });
      return updatedLease;
    });
  }

  async recordCutoverDenied(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<void> {
    const lease = this.leases.get(jobId);
    this.appendAudit({
      jobId,
      action: 'cutover_denied_missing_receipt',
      fromOwnerPlane: lease?.ownerPlane ?? null,
      toOwnerPlane: 'ooh_plane1',
      fencingToken: lease?.fencingToken ?? 0,
      approvalReceiptId: null,
      actor,
      reason,
      createdAtMs: nowMs,
    });
  }

  async rollbackToLegacy(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    return this.withJobLock(jobId, () => {
      const job = this.jobs.get(jobId);
      const lease = this.leases.get(jobId);
      if (!job || !lease) {
        throw new Error(`Unknown automation job: "${jobId}"`);
      }

      const nextFencingToken = lease.fencingToken + 1;
      const updatedJob: ManagedAutomationJob = {
        ...job,
        ownerPlane: 'legacy_orca',
      };
      const updatedLease: AutomationLeaseRecord = {
        ...lease,
        ownerPlane: 'legacy_orca',
        holderId: null,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        fencingToken: nextFencingToken,
      };

      this.jobs.set(jobId, updatedJob);
      this.leases.set(jobId, updatedLease);
      this.appendAudit({
        jobId,
        action: 'rollback_to_legacy_orca',
        fromOwnerPlane: job.ownerPlane,
        toOwnerPlane: 'legacy_orca',
        fencingToken: nextFencingToken,
        approvalReceiptId: null,
        actor,
        reason,
        createdAtMs: nowMs,
      });
      return updatedLease;
    });
  }

  async atomicTryAcquire(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    leaseTtlMs: number;
    nowMs: number;
    scheduledSlotIso: string | null;
    metadata: Record<string, unknown>;
  }): Promise<AtomicAcquireResult> {
    return this.withJobLock(params.jobId, () => {
      const job = this.jobs.get(params.jobId);
      const lease = this.leases.get(params.jobId);
      if (!job || !lease) {
        throw new Error(`Unknown automation job: "${params.jobId}"`);
      }

      // 1. Legacy owner suppression: OOH Plane 1 silently skips and accounts.
      if (job.ownerPlane !== 'ooh_plane1' || lease.ownerPlane !== 'ooh_plane1') {
        const auditRunId = crypto.randomUUID();
        this.runs.push({
          runId: auditRunId,
          jobId: params.jobId,
          plane: PLANE1,
          ownerPlane: 'legacy_orca',
          idempotencyKey: params.idempotencyKey,
          fencingToken: lease.fencingToken,
          holderId: params.holderId,
          triggerSource: params.triggerSource,
          status: 'skipped_legacy_owner',
          scheduledSlotIso: params.scheduledSlotIso,
          startedAtMs: params.nowMs,
          finishedAtMs: params.nowMs,
          errorMessage: null,
          metadata: params.metadata,
        });
        return {
          acquired: false,
          outcome: 'skipped_legacy_owner',
          auditRunId,
        };
      }

      // 2. Hard idempotency check (mirrors unique partial index WHERE status IN ('running', 'succeeded'))
      const idempCompositeKey = `${params.jobId}::${params.idempotencyKey}`;
      const existing = this.activeOrSucceededByJobIdemp.get(idempCompositeKey);
      if (existing) {
        const auditRunId = crypto.randomUUID();
        this.runs.push({
          runId: auditRunId,
          jobId: params.jobId,
          plane: PLANE1,
          ownerPlane: 'ooh_plane1',
          idempotencyKey: params.idempotencyKey,
          fencingToken: lease.fencingToken,
          holderId: params.holderId,
          triggerSource: params.triggerSource,
          status: 'rejected_duplicate',
          scheduledSlotIso: params.scheduledSlotIso,
          startedAtMs: params.nowMs,
          finishedAtMs: params.nowMs,
          errorMessage: `duplicate_idempotency_key:${existing.runId}`,
          metadata: params.metadata,
        });
        return {
          acquired: false,
          outcome: 'rejected_duplicate',
          auditRunId,
          existingRunId: existing.runId,
          existingStatus: existing.status,
        };
      }

      // 3. Exclusive lease check (active non-expired holder blocks all concurrent callers)
      if (
        lease.holderId !== null &&
        lease.leaseExpiresAtMs !== null &&
        lease.leaseExpiresAtMs > params.nowMs
      ) {
        const auditRunId = crypto.randomUUID();
        this.runs.push({
          runId: auditRunId,
          jobId: params.jobId,
          plane: PLANE1,
          ownerPlane: 'ooh_plane1',
          idempotencyKey: params.idempotencyKey,
          fencingToken: lease.fencingToken,
          holderId: params.holderId,
          triggerSource: params.triggerSource,
          status: 'rejected_lease_conflict',
          scheduledSlotIso: params.scheduledSlotIso,
          startedAtMs: params.nowMs,
          finishedAtMs: params.nowMs,
          errorMessage: `lease_held_by:${lease.holderId}`,
          metadata: params.metadata,
        });
        return {
          acquired: false,
          outcome: 'rejected_lease_conflict',
          auditRunId,
          currentHolderId: lease.holderId,
          leaseExpiresAtMs: lease.leaseExpiresAtMs,
        };
      }

      // 4. Acquire exclusive lease & advance monotonic fencing_token
      const nextFencingToken = lease.fencingToken + 1;
      const leaseExpiresAtMs = params.nowMs + params.leaseTtlMs;
      const runId = crypto.randomUUID();

      this.leases.set(params.jobId, {
        ...lease,
        holderId: params.holderId,
        fencingToken: nextFencingToken,
        leaseAcquiredAtMs: params.nowMs,
        leaseExpiresAtMs,
        lastIdempotencyKey: params.idempotencyKey,
      });

      this.activeOrSucceededByJobIdemp.set(idempCompositeKey, {
        runId,
        status: 'running',
      });

      this.runs.push({
        runId,
        jobId: params.jobId,
        plane: PLANE1,
        ownerPlane: 'ooh_plane1',
        idempotencyKey: params.idempotencyKey,
        fencingToken: nextFencingToken,
        holderId: params.holderId,
        triggerSource: params.triggerSource,
        status: 'running',
        scheduledSlotIso: params.scheduledSlotIso,
        startedAtMs: params.nowMs,
        finishedAtMs: null,
        errorMessage: null,
        metadata: params.metadata,
      });

      return {
        acquired: true,
        runId,
        fencingToken: nextFencingToken,
        leaseExpiresAtMs,
      };
    });
  }

  async completeRunAndReleaseLease(params: {
    jobId: string;
    runId: string;
    holderId: string;
    fencingToken: number;
    status: 'succeeded' | 'failed';
    errorMessage: string | null;
    nowMs: number;
  }): Promise<void> {
    await this.withJobLock(params.jobId, () => {
      const idx = this.runs.findIndex((run) => run.runId === params.runId);
      if (idx >= 0) {
        const existingRun = this.runs[idx]!;
        const updatedRun: AutomationRunRecord = {
          ...existingRun,
          status: params.status,
          finishedAtMs: params.nowMs,
          errorMessage: params.errorMessage,
        };
        this.runs[idx] = updatedRun;

        const idempKey = `${existingRun.jobId}::${existingRun.idempotencyKey}`;
        if (params.status === 'succeeded') {
          this.activeOrSucceededByJobIdemp.set(idempKey, {
            runId: existingRun.runId,
            status: 'succeeded',
          });
        } else {
          // Failed runs release the idempotency slot so a controlled retry can recover.
          const current = this.activeOrSucceededByJobIdemp.get(idempKey);
          if (current?.runId === existingRun.runId) {
            this.activeOrSucceededByJobIdemp.delete(idempKey);
          }
        }
      }

      // Release lease ONLY if holder + fencingToken still match (prevent zombie overwrite)
      const lease = this.leases.get(params.jobId);
      if (
        lease &&
        lease.holderId === params.holderId &&
        lease.fencingToken === params.fencingToken
      ) {
        this.leases.set(params.jobId, {
          ...lease,
          holderId: null,
          leaseAcquiredAtMs: null,
          leaseExpiresAtMs: null,
        });
      }
    });
  }

  async renewLease(params: {
    jobId: string;
    holderId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<{ renewed: boolean; leaseExpiresAtMs: number | null }> {
    return this.withJobLock(params.jobId, () => {
      const lease = this.leases.get(params.jobId);
      if (
        !lease ||
        lease.ownerPlane !== 'ooh_plane1' ||
        lease.holderId !== params.holderId ||
        lease.fencingToken !== params.fencingToken
      ) {
        return { renewed: false, leaseExpiresAtMs: null };
      }
      const nextExpiry = params.nowMs + params.leaseTtlMs;
      this.leases.set(params.jobId, {
        ...lease,
        leaseExpiresAtMs: nextExpiry,
      });
      return { renewed: true, leaseExpiresAtMs: nextExpiry };
    });
  }

  async isFencingTokenCurrent(
    jobId: string,
    fencingToken: number,
  ): Promise<boolean> {
    const lease = this.leases.get(jobId);
    return (
      lease !== undefined &&
      lease.ownerPlane === 'ooh_plane1' &&
      lease.fencingToken === fencingToken
    );
  }

  async recordCrossPlaneRejection(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    receivedPlane: unknown;
    nowMs: number;
    reason: string;
  }): Promise<string> {
    const auditRunId = crypto.randomUUID();
    const lease = this.leases.get(params.jobId);
    this.runs.push({
      runId: auditRunId,
      jobId: params.jobId,
      plane: PLANE1,
      ownerPlane: lease?.ownerPlane ?? 'legacy_orca',
      idempotencyKey: params.idempotencyKey,
      fencingToken: lease?.fencingToken ?? 0,
      holderId: params.holderId,
      triggerSource: params.triggerSource,
      status: 'rejected_cross_plane',
      scheduledSlotIso: null,
      startedAtMs: params.nowMs,
      finishedAtMs: params.nowMs,
      errorMessage: `${params.reason}:received=${JSON.stringify(params.receivedPlane)}`,
      metadata: { receivedPlane: params.receivedPlane },
    });
    this.appendAudit({
      jobId: params.jobId,
      action: 'cross_plane_ack_rejected',
      fromOwnerPlane: lease?.ownerPlane ?? null,
      toOwnerPlane: null,
      fencingToken: lease?.fencingToken ?? 0,
      approvalReceiptId: null,
      actor: params.holderId,
      reason: `${params.reason}:received=${JSON.stringify(params.receivedPlane)}`,
      createdAtMs: params.nowMs,
    });
    return auditRunId;
  }

  private appendAudit(entry: Omit<CutoverAuditRecord, 'seq' | 'plane'>): void {
    this.cutoverAudit.push({
      seq: this.nextAuditSeq++,
      plane: PLANE1,
      ...entry,
    });
  }
}

export interface PgTransactionClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[] }>;
}

export interface PgLeaseExecutor extends PgTransactionClient {
  withTransaction<T>(fn: (tx: PgTransactionClient) => Promise<T>): Promise<T>;
}

/**
 * PostgreSQL 18 transactional LeaseStore directly targeting
 * `sql/001_plane1_automation_leases.sql` (`plane1.automation_jobs`,
 * `plane1.automation_leases`, `plane1.automation_runs`, `plane1.cutover_audit_log`).
 */
export class PostgresLeaseStore implements LeaseStore {
  constructor(private readonly db: PgLeaseExecutor) {}

  async registerJob(
    input: RegisterManagedJobInput,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    const ownerPlane: OwnerPlane = input.initialOwnerPlane ?? 'legacy_orca';
    const receipt =
      ownerPlane === 'ooh_plane1'
        ? validateCutoverReceipt(input.jobId, input.cutoverApprovalReceipt)
        : null;
    const initialToken = ownerPlane === 'ooh_plane1' ? 1 : 0;

    return this.db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO plane1.automation_jobs (
           job_id, plane, display_name, schedule_kind, cron_expression, timezone,
           one_shot_run_at, misfire_policy, owner_plane, cutover_approval_receipt,
           cutover_approved_by, cutover_approved_at, enabled
         ) VALUES ($1, 'plane1', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          input.jobId,
          input.displayName,
          input.scheduleKind,
          input.cronExpression ?? null,
          input.timezone ?? 'Asia/Shanghai',
          input.oneShotRunAt ?? null,
          input.misfirePolicy ?? 'coalesce_once',
          ownerPlane,
          receipt?.receiptId ?? null,
          receipt?.approvedBy ?? null,
          receipt?.approvedAt ?? null,
          input.enabled ?? true,
        ],
      );

      await tx.query(
        `INSERT INTO plane1.automation_leases (
           job_id, plane, owner_plane, holder_id, fencing_token, cutover_approval_receipt
         ) VALUES ($1, 'plane1', $2, NULL, $3, $4)`,
        [input.jobId, ownerPlane, initialToken, receipt?.receiptId ?? null],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, actor, reason, created_at
         ) VALUES ('plane1', $1, 'job_registered', NULL, $2, $3, $4, $5, $6, $7)`,
        [
          input.jobId,
          ownerPlane,
          initialToken,
          receipt?.receiptId ?? null,
          receipt?.approvedBy ?? 'system',
          `registered_with_owner:${ownerPlane}`,
          new Date(nowMs).toISOString(),
        ],
      );

      return {
        job: {
          jobId: input.jobId,
          plane: PLANE1,
          displayName: input.displayName,
          scheduleKind: input.scheduleKind,
          cronExpression: input.cronExpression ?? null,
          timezone: input.timezone ?? 'Asia/Shanghai',
          oneShotRunAt: input.oneShotRunAt ?? null,
          misfirePolicy: input.misfirePolicy ?? 'coalesce_once',
          ownerPlane,
          cutoverApprovalReceiptId: receipt?.receiptId ?? null,
          cutoverApprovedBy: receipt?.approvedBy ?? null,
          cutoverApprovedAt: receipt?.approvedAt ?? null,
          enabled: input.enabled ?? true,
        },
        lease: {
          jobId: input.jobId,
          plane: PLANE1,
          ownerPlane,
          holderId: null,
          fencingToken: initialToken,
          leaseAcquiredAtMs: null,
          leaseExpiresAtMs: null,
          lastIdempotencyKey: null,
          cutoverApprovalReceiptId: receipt?.receiptId ?? null,
        },
      };
    });
  }

  async getJob(jobId: string): Promise<ManagedAutomationJob | null> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT job_id, display_name, schedule_kind, cron_expression, timezone,
              one_shot_run_at, misfire_policy, owner_plane, cutover_approval_receipt,
              cutover_approved_by, cutover_approved_at, enabled
       FROM plane1.automation_jobs
       WHERE job_id = $1 AND plane = 'plane1'`,
      [jobId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      jobId: String(row.job_id),
      plane: PLANE1,
      displayName: String(row.display_name),
      scheduleKind: row.schedule_kind as 'cron' | 'one_shot' | 'webhook',
      cronExpression: row.cron_expression ? String(row.cron_expression) : null,
      timezone: String(row.timezone),
      oneShotRunAt: row.one_shot_run_at ? String(row.one_shot_run_at) : null,
      misfirePolicy: row.misfire_policy as MisfirePolicy,
      ownerPlane: row.owner_plane as OwnerPlane,
      cutoverApprovalReceiptId: row.cutover_approval_receipt
        ? String(row.cutover_approval_receipt)
        : null,
      cutoverApprovedBy: row.cutover_approved_by
        ? String(row.cutover_approved_by)
        : null,
      cutoverApprovedAt: row.cutover_approved_at
        ? String(row.cutover_approved_at)
        : null,
      enabled: Boolean(row.enabled),
    };
  }

  async getLease(jobId: string): Promise<AutomationLeaseRecord | null> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT job_id, owner_plane, holder_id, fencing_token, lease_acquired_at,
              lease_expires_at, last_idempotency_key, cutover_approval_receipt
       FROM plane1.automation_leases
       WHERE job_id = $1 AND plane = 'plane1'`,
      [jobId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      jobId: String(row.job_id),
      plane: PLANE1,
      ownerPlane: row.owner_plane as OwnerPlane,
      holderId: row.holder_id ? String(row.holder_id) : null,
      fencingToken: Number(row.fencing_token),
      leaseAcquiredAtMs: row.lease_acquired_at
        ? Date.parse(String(row.lease_acquired_at))
        : null,
      leaseExpiresAtMs: row.lease_expires_at
        ? Date.parse(String(row.lease_expires_at))
        : null,
      lastIdempotencyKey: row.last_idempotency_key
        ? String(row.last_idempotency_key)
        : null,
      cutoverApprovalReceiptId: row.cutover_approval_receipt
        ? String(row.cutover_approval_receipt)
        : null,
    };
  }

  async listRuns(jobId?: string): Promise<readonly AutomationRunRecord[]> {
    const res = await this.db.query<Record<string, unknown>>(
      jobId
        ? `SELECT * FROM plane1.automation_runs WHERE job_id = $1 AND plane = 'plane1' ORDER BY started_at ASC`
        : `SELECT * FROM plane1.automation_runs WHERE plane = 'plane1' ORDER BY started_at ASC`,
      jobId ? [jobId] : [],
    );
    return res.rows.map((row) => ({
      runId: String(row.run_id),
      jobId: String(row.job_id),
      plane: PLANE1,
      ownerPlane: row.owner_plane as OwnerPlane,
      idempotencyKey: String(row.idempotency_key),
      fencingToken: Number(row.fencing_token),
      holderId: String(row.holder_id),
      triggerSource: row.trigger_source as RunTriggerSource,
      status: row.status as RunStatus,
      scheduledSlotIso: row.scheduled_slot ? String(row.scheduled_slot) : null,
      startedAtMs: Date.parse(String(row.started_at)),
      finishedAtMs: row.finished_at ? Date.parse(String(row.finished_at)) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      metadata: (row.metadata as Record<string, unknown>) ?? {},
    }));
  }

  async listCutoverAudit(jobId?: string): Promise<readonly CutoverAuditRecord[]> {
    const res = await this.db.query<Record<string, unknown>>(
      jobId
        ? `SELECT * FROM plane1.cutover_audit_log WHERE job_id = $1 AND plane = 'plane1' ORDER BY seq ASC`
        : `SELECT * FROM plane1.cutover_audit_log WHERE plane = 'plane1' ORDER BY seq ASC`,
      jobId ? [jobId] : [],
    );
    return res.rows.map((row) => ({
      seq: Number(row.seq),
      plane: PLANE1,
      jobId: String(row.job_id),
      action: row.action as CutoverAuditAction,
      fromOwnerPlane: (row.from_owner_plane as OwnerPlane | null) ?? null,
      toOwnerPlane: (row.to_owner_plane as OwnerPlane | null) ?? null,
      fencingToken: Number(row.fencing_token),
      approvalReceiptId: row.approval_receipt
        ? String(row.approval_receipt)
        : null,
      actor: String(row.actor),
      reason: String(row.reason),
      createdAtMs: Date.parse(String(row.created_at)),
    }));
  }

  async cutoverToPlane1(
    jobId: string,
    receipt: CutoverApprovalReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    return this.db.withTransaction(async (tx) => {
      const leaseRes = await tx.query<{
        owner_plane: OwnerPlane;
        fencing_token: string | number;
      }>(
        `SELECT owner_plane, fencing_token
         FROM plane1.automation_leases
         WHERE job_id = $1 AND plane = 'plane1'
         FOR UPDATE`,
        [jobId],
      );
      const current = leaseRes.rows[0];
      if (!current) {
        throw new Error(`Unknown automation job: "${jobId}"`);
      }
      const nextToken = Number(current.fencing_token) + 1;

      await tx.query(
        `UPDATE plane1.automation_jobs
         SET owner_plane = 'ooh_plane1',
             cutover_approval_receipt = $2,
             cutover_approved_by = $3,
             cutover_approved_at = $4,
             updated_at = $5
         WHERE job_id = $1 AND plane = 'plane1'`,
        [
          jobId,
          receipt.receiptId,
          receipt.approvedBy,
          receipt.approvedAt,
          new Date(nowMs).toISOString(),
        ],
      );

      await tx.query(
        `UPDATE plane1.automation_leases
         SET owner_plane = 'ooh_plane1',
             fencing_token = $2,
             cutover_approval_receipt = $3,
             updated_at = $4
         WHERE job_id = $1 AND plane = 'plane1'`,
        [jobId, nextToken, receipt.receiptId, new Date(nowMs).toISOString()],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, actor, reason, created_at
         ) VALUES ('plane1', $1, 'cutover_to_ooh_plane1', $2, 'ooh_plane1', $3, $4, $5, $6, $7)`,
        [
          jobId,
          current.owner_plane,
          nextToken,
          receipt.receiptId,
          receipt.approvedBy,
          reason,
          new Date(nowMs).toISOString(),
        ],
      );

      return {
        jobId,
        plane: PLANE1,
        ownerPlane: 'ooh_plane1',
        holderId: null,
        fencingToken: nextToken,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastIdempotencyKey: null,
        cutoverApprovalReceiptId: receipt.receiptId,
      };
    });
  }

  async recordCutoverDenied(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO plane1.cutover_audit_log (
         plane, job_id, action, from_owner_plane, to_owner_plane,
         fencing_token, approval_receipt, actor, reason, created_at
       ) VALUES ('plane1', $1, 'cutover_denied_missing_receipt', 'legacy_orca', 'ooh_plane1', 0, NULL, $2, $3, $4)`,
      [jobId, actor, reason, new Date(nowMs).toISOString()],
    );
  }

  async rollbackToLegacy(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    return this.db.withTransaction(async (tx) => {
      const leaseRes = await tx.query<{
        owner_plane: OwnerPlane;
        fencing_token: string | number;
      }>(
        `SELECT owner_plane, fencing_token
         FROM plane1.automation_leases
         WHERE job_id = $1 AND plane = 'plane1'
         FOR UPDATE`,
        [jobId],
      );
      const current = leaseRes.rows[0];
      if (!current) {
        throw new Error(`Unknown automation job: "${jobId}"`);
      }
      const nextToken = Number(current.fencing_token) + 1;

      await tx.query(
        `UPDATE plane1.automation_jobs
         SET owner_plane = 'legacy_orca', updated_at = $2
         WHERE job_id = $1 AND plane = 'plane1'`,
        [jobId, new Date(nowMs).toISOString()],
      );

      await tx.query(
        `UPDATE plane1.automation_leases
         SET owner_plane = 'legacy_orca',
             holder_id = NULL,
             lease_acquired_at = NULL,
             lease_expires_at = NULL,
             fencing_token = $2,
             updated_at = $3
         WHERE job_id = $1 AND plane = 'plane1'`,
        [jobId, nextToken, new Date(nowMs).toISOString()],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, actor, reason, created_at
         ) VALUES ('plane1', $1, 'rollback_to_legacy_orca', $2, 'legacy_orca', $3, NULL, $4, $5, $6)`,
        [
          jobId,
          current.owner_plane,
          nextToken,
          actor,
          reason,
          new Date(nowMs).toISOString(),
        ],
      );

      return {
        jobId,
        plane: PLANE1,
        ownerPlane: 'legacy_orca',
        holderId: null,
        fencingToken: nextToken,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastIdempotencyKey: null,
        cutoverApprovalReceiptId: null,
      };
    });
  }

  async atomicTryAcquire(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    leaseTtlMs: number;
    nowMs: number;
    scheduledSlotIso: string | null;
    metadata: Record<string, unknown>;
  }): Promise<AtomicAcquireResult> {
    const nowIso = new Date(params.nowMs).toISOString();
    const expiresMs = params.nowMs + params.leaseTtlMs;
    const expiresIso = new Date(expiresMs).toISOString();

    return this.db.withTransaction(async (tx) => {
      const leaseRes = await tx.query<{
        owner_plane: OwnerPlane;
        holder_id: string | null;
        fencing_token: string | number;
        lease_expires_at: string | null;
      }>(
        `SELECT owner_plane, holder_id, fencing_token, lease_expires_at
         FROM plane1.automation_leases
         WHERE job_id = $1 AND plane = 'plane1'
         FOR UPDATE`,
        [params.jobId],
      );
      const lease = leaseRes.rows[0];
      if (!lease) {
        throw new Error(`Unknown automation job: "${params.jobId}"`);
      }

      const currentToken = Number(lease.fencing_token);
      if (lease.owner_plane !== 'ooh_plane1') {
        const auditRunId = crypto.randomUUID();
        await tx.query(
          `INSERT INTO plane1.automation_runs (
             run_id, job_id, plane, owner_plane, idempotency_key, fencing_token,
             holder_id, trigger_source, status, scheduled_slot, started_at, finished_at, metadata
           ) VALUES ($1, $2, 'plane1', 'legacy_orca', $3, $4, $5, $6, 'skipped_legacy_owner', $7, $8, $8, $9)`,
          [
            auditRunId,
            params.jobId,
            params.idempotencyKey,
            currentToken,
            params.holderId,
            params.triggerSource,
            params.scheduledSlotIso,
            nowIso,
            JSON.stringify(params.metadata),
          ],
        );
        return {
          acquired: false,
          outcome: 'skipped_legacy_owner',
          auditRunId,
        };
      }

      const existingRes = await tx.query<{
        run_id: string;
        status: 'running' | 'succeeded';
      }>(
        `SELECT run_id, status
         FROM plane1.automation_runs
         WHERE job_id = $1 AND idempotency_key = $2 AND status IN ('running', 'succeeded')
         LIMIT 1`,
        [params.jobId, params.idempotencyKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        const auditRunId = crypto.randomUUID();
        await tx.query(
          `INSERT INTO plane1.automation_runs (
             run_id, job_id, plane, owner_plane, idempotency_key, fencing_token,
             holder_id, trigger_source, status, scheduled_slot, started_at, finished_at, error_message, metadata
           ) VALUES ($1, $2, 'plane1', 'ooh_plane1', $3, $4, $5, $6, 'rejected_duplicate', $7, $8, $8, $9, $10)`,
          [
            auditRunId,
            params.jobId,
            params.idempotencyKey,
            currentToken,
            params.holderId,
            params.triggerSource,
            params.scheduledSlotIso,
            nowIso,
            `duplicate_idempotency_key:${existing.run_id}`,
            JSON.stringify(params.metadata),
          ],
        );
        return {
          acquired: false,
          outcome: 'rejected_duplicate',
          auditRunId,
          existingRunId: existing.run_id,
          existingStatus: existing.status,
        };
      }

      const existingExpiresMs = lease.lease_expires_at
        ? Date.parse(String(lease.lease_expires_at))
        : null;
      if (
        lease.holder_id !== null &&
        existingExpiresMs !== null &&
        existingExpiresMs > params.nowMs
      ) {
        const auditRunId = crypto.randomUUID();
        await tx.query(
          `INSERT INTO plane1.automation_runs (
             run_id, job_id, plane, owner_plane, idempotency_key, fencing_token,
             holder_id, trigger_source, status, scheduled_slot, started_at, finished_at, error_message, metadata
           ) VALUES ($1, $2, 'plane1', 'ooh_plane1', $3, $4, $5, $6, 'rejected_lease_conflict', $7, $8, $8, $9, $10)`,
          [
            auditRunId,
            params.jobId,
            params.idempotencyKey,
            currentToken,
            params.holderId,
            params.triggerSource,
            params.scheduledSlotIso,
            nowIso,
            `lease_held_by:${lease.holder_id}`,
            JSON.stringify(params.metadata),
          ],
        );
        return {
          acquired: false,
          outcome: 'rejected_lease_conflict',
          auditRunId,
          currentHolderId: lease.holder_id,
          leaseExpiresAtMs: existingExpiresMs,
        };
      }

      const nextToken = currentToken + 1;
      const runId = crypto.randomUUID();

      await tx.query(
        `UPDATE plane1.automation_leases
         SET holder_id = $2,
             fencing_token = $3,
             lease_acquired_at = $4,
             lease_expires_at = $5,
             last_idempotency_key = $6
         WHERE job_id = $1 AND plane = 'plane1'`,
        [
          params.jobId,
          params.holderId,
          nextToken,
          nowIso,
          expiresIso,
          params.idempotencyKey,
        ],
      );

      await tx.query(
        `INSERT INTO plane1.automation_runs (
           run_id, job_id, plane, owner_plane, idempotency_key, fencing_token,
           holder_id, trigger_source, status, scheduled_slot, started_at, metadata
         ) VALUES ($1, $2, 'plane1', 'ooh_plane1', $3, $4, $5, $6, 'running', $7, $8, $9)`,
        [
          runId,
          params.jobId,
          params.idempotencyKey,
          nextToken,
          params.holderId,
          params.triggerSource,
          params.scheduledSlotIso,
          nowIso,
          JSON.stringify(params.metadata),
        ],
      );

      return {
        acquired: true,
        runId,
        fencingToken: nextToken,
        leaseExpiresAtMs: expiresMs,
      };
    });
  }

  async completeRunAndReleaseLease(params: {
    jobId: string;
    runId: string;
    holderId: string;
    fencingToken: number;
    status: 'succeeded' | 'failed';
    errorMessage: string | null;
    nowMs: number;
  }): Promise<void> {
    const nowIso = new Date(params.nowMs).toISOString();
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE plane1.automation_runs
         SET status = $2, finished_at = $3, error_message = $4
         WHERE run_id = $1 AND plane = 'plane1'`,
        [params.runId, params.status, nowIso, params.errorMessage],
      );
      await tx.query(
        `UPDATE plane1.automation_leases
         SET holder_id = NULL, lease_acquired_at = NULL, lease_expires_at = NULL
         WHERE job_id = $1
           AND plane = 'plane1'
           AND holder_id = $2
           AND fencing_token = $3`,
        [params.jobId, params.holderId, params.fencingToken],
      );
    });
  }

  async renewLease(params: {
    jobId: string;
    holderId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<{ renewed: boolean; leaseExpiresAtMs: number | null }> {
    const nextExpiryMs = params.nowMs + params.leaseTtlMs;
    const res = await this.db.query<{ job_id: string }>(
      `UPDATE plane1.automation_leases
       SET lease_expires_at = $4
       WHERE job_id = $1
         AND plane = 'plane1'
         AND owner_plane = 'ooh_plane1'
         AND holder_id = $2
         AND fencing_token = $3
       RETURNING job_id`,
      [
        params.jobId,
        params.holderId,
        params.fencingToken,
        new Date(nextExpiryMs).toISOString(),
      ],
    );
    if (res.rows.length === 0) {
      return { renewed: false, leaseExpiresAtMs: null };
    }
    return { renewed: true, leaseExpiresAtMs: nextExpiryMs };
  }

  async isFencingTokenCurrent(
    jobId: string,
    fencingToken: number,
  ): Promise<boolean> {
    const res = await this.db.query<{ job_id: string }>(
      `SELECT job_id
       FROM plane1.automation_leases
       WHERE job_id = $1
         AND plane = 'plane1'
         AND owner_plane = 'ooh_plane1'
         AND fencing_token = $2`,
      [jobId, fencingToken],
    );
    return res.rows.length > 0;
  }

  async recordCrossPlaneRejection(params: {
    jobId: string;
    idempotencyKey: string;
    holderId: string;
    triggerSource: RunTriggerSource;
    receivedPlane: unknown;
    nowMs: number;
    reason: string;
  }): Promise<string> {
    const auditRunId = crypto.randomUUID();
    const nowIso = new Date(params.nowMs).toISOString();
    await this.db.query(
      `INSERT INTO plane1.cutover_audit_log (
         plane, job_id, action, from_owner_plane, to_owner_plane,
         fencing_token, approval_receipt, actor, reason, created_at
       ) VALUES ('plane1', $1, 'cross_plane_ack_rejected', NULL, NULL, 0, NULL, $2, $3, $4)`,
      [
        params.jobId,
        params.holderId,
        `${params.reason}:received=${JSON.stringify(params.receivedPlane)}`,
        nowIso,
      ],
    );
    return auditRunId;
  }
}

export interface SingleActiveLeaseCoordinatorOptions {
  readonly store?: LeaseStore;
  readonly clock?: Clock;
  readonly defaultLeaseTtlMs?: number;
  /** Optional cryptographic or policy receipt verifier for cutover approvals. */
  readonly verifyCutoverReceipt?: (receipt: CutoverApprovalReceipt) => boolean;
}

/**
 * R3-03 Single-Active Lease Coordinator & One-by-One Cutover Engine.
 *
 * Enforces:
 * - Zero double-execution via exclusive lease + monotonic `fencing_token` + `idempotency_key` uniqueness.
 * - Silent non-execution + accounting whenever `owner_plane === 'legacy_orca'`.
 * - Mandatory explicit human `cutoverApprovalReceipt` to move `legacy_orca -> ooh_plane1`.
 * - Hard `plane === 'plane1'` guard rejecting cross-plane ACK/execution attempts from Plane 2.
 */
export class SingleActiveLeaseCoordinator {
  private readonly store: LeaseStore;
  private readonly clock: Clock;
  private readonly defaultLeaseTtlMs: number;
  private readonly verifyCutoverReceipt?: (
    receipt: CutoverApprovalReceipt,
  ) => boolean;

  constructor(options: SingleActiveLeaseCoordinatorOptions = {}) {
    this.store = options.store ?? new InMemoryLeaseStore();
    this.clock = options.clock ?? systemClock;
    this.defaultLeaseTtlMs = Math.max(
      1_000,
      options.defaultLeaseTtlMs ?? 60_000,
    );
    this.verifyCutoverReceipt = options.verifyCutoverReceipt;
  }

  async registerJob(
    input: RegisterManagedJobInput,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    if (input.initialOwnerPlane === 'ooh_plane1') {
      validateCutoverReceipt(
        input.jobId,
        input.cutoverApprovalReceipt,
        this.verifyCutoverReceipt,
      );
    }
    return this.store.registerJob(input, this.clock.now());
  }

  async getJob(jobId: string): Promise<ManagedAutomationJob | null> {
    return this.store.getJob(jobId);
  }

  async getLease(jobId: string): Promise<AutomationLeaseRecord | null> {
    return this.store.getLease(jobId);
  }

  async listRuns(jobId?: string): Promise<readonly AutomationRunRecord[]> {
    return this.store.listRuns(jobId);
  }

  async listCutoverAudit(jobId?: string): Promise<readonly CutoverAuditRecord[]> {
    return this.store.listCutoverAudit(jobId);
  }

  /**
   * Moves a single job from `legacy_orca` to `ooh_plane1`.
   * Throws `CutoverApprovalRequiredError` unless a valid explicit
   * `cutoverApprovalReceipt` is supplied; never auto-usurps legacy ownership.
   */
  async cutoverJobToPlane1(
    input: CutoverJobInput,
  ): Promise<AutomationLeaseRecord> {
    if (input.plane !== PLANE1) {
      await this.store.recordCrossPlaneRejection({
        jobId: input.jobId,
        idempotencyKey: `cutover:${input.jobId}`,
        holderId: 'cutover-controller',
        triggerSource: 'manual_replay',
        receivedPlane: input.plane,
        nowMs: this.clock.now(),
        reason: 'cross_plane_cutover_rejected',
      });
      throw new CrossPlaneViolationError(input.plane, 'cutoverJobToPlane1');
    }

    let validatedReceipt: CutoverApprovalReceipt;
    try {
      validatedReceipt = validateCutoverReceipt(
        input.jobId,
        input.cutoverApprovalReceipt,
        this.verifyCutoverReceipt,
      );
    } catch (error: unknown) {
      await this.store.recordCutoverDenied(
        input.jobId,
        input.cutoverApprovalReceipt?.approvedBy ?? 'unknown',
        error instanceof Error ? error.message : String(error),
        this.clock.now(),
      );
      throw error;
    }

    return this.store.cutoverToPlane1(
      input.jobId,
      validatedReceipt,
      input.reason,
      this.clock.now(),
    );
  }

  /**
   * Immediately rolls back ownership of a job to `legacy_orca` and increments
   * `fencing_token` to fence out any in-flight Plane 1 worker.
   */
  async rollbackJobToLegacy(
    input: RollbackJobInput,
  ): Promise<AutomationLeaseRecord> {
    assertPlane1(input.plane, 'rollbackJobToLegacy');
    return this.store.rollbackToLegacy(
      input.jobId,
      input.actor,
      input.reason,
      this.clock.now(),
    );
  }

  /**
   * Atomically acquires the exclusive lease + idempotency lock and runs `handler`
   * if and only if:
   *   1. `plane === 'plane1'`
   *   2. `owner_plane === 'ooh_plane1'`
   *   3. No running/succeeded run exists for `(jobId, idempotencyKey)`
   *   4. No other active holder owns the non-expired lease
   */
  async tryAcquireAndRun<TResult>(
    input: TryAcquireAndRunInput<TResult>,
  ): Promise<AcquireAndRunResult<TResult>> {
    const nowMs = this.clock.now();

    if (input.plane !== PLANE1) {
      const auditRunId = await this.store.recordCrossPlaneRejection({
        jobId: input.jobId,
        idempotencyKey: input.idempotencyKey,
        holderId: input.holderId,
        triggerSource: input.triggerSource,
        receivedPlane: input.plane,
        nowMs,
        reason: 'cross_plane_execution_rejected',
      });
      return {
        executed: false,
        outcome: 'rejected_cross_plane',
        plane: PLANE1,
        auditRunId,
        receivedPlane: input.plane,
      };
    }

    const leaseTtlMs = Math.max(
      100,
      input.leaseTtlMs ?? this.defaultLeaseTtlMs,
    );

    const acquired = await this.store.atomicTryAcquire({
      jobId: input.jobId,
      idempotencyKey: input.idempotencyKey,
      holderId: input.holderId,
      triggerSource: input.triggerSource,
      leaseTtlMs,
      nowMs,
      scheduledSlotIso: input.scheduledSlotIso ?? null,
      metadata: input.metadata ?? {},
    });

    if (!acquired.acquired) {
      if (acquired.outcome === 'skipped_legacy_owner') {
        return {
          executed: false,
          outcome: 'skipped_legacy_owner',
          plane: PLANE1,
          auditRunId: acquired.auditRunId,
          ownerPlane: 'legacy_orca',
        };
      }
      if (acquired.outcome === 'rejected_duplicate') {
        return {
          executed: false,
          outcome: 'rejected_duplicate',
          plane: PLANE1,
          auditRunId: acquired.auditRunId,
          existingRunId: acquired.existingRunId,
          existingStatus: acquired.existingStatus,
        };
      }
      return {
        executed: false,
        outcome: 'rejected_lease_conflict',
        plane: PLANE1,
        auditRunId: acquired.auditRunId,
        currentHolderId: acquired.currentHolderId,
        leaseExpiresAtMs: acquired.leaseExpiresAtMs,
      };
    }

    const ctx: LeaseExecutionContext = {
      plane: PLANE1,
      jobId: input.jobId,
      runId: acquired.runId,
      fencingToken: acquired.fencingToken,
      holderId: input.holderId,
      idempotencyKey: input.idempotencyKey,
      leaseExpiresAtMs: acquired.leaseExpiresAtMs,
      isFencingTokenCurrent: () =>
        this.store.isFencingTokenCurrent(input.jobId, acquired.fencingToken),
    };

    try {
      const result = await input.handler(ctx);
      await this.store.completeRunAndReleaseLease({
        jobId: input.jobId,
        runId: acquired.runId,
        holderId: input.holderId,
        fencingToken: acquired.fencingToken,
        status: 'succeeded',
        errorMessage: null,
        nowMs: this.clock.now(),
      });
      return {
        executed: true,
        outcome: 'succeeded',
        plane: PLANE1,
        runId: acquired.runId,
        fencingToken: acquired.fencingToken,
        result,
      };
    } catch (error: unknown) {
      await this.store.completeRunAndReleaseLease({
        jobId: input.jobId,
        runId: acquired.runId,
        holderId: input.holderId,
        fencingToken: acquired.fencingToken,
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
        nowMs: this.clock.now(),
      });
      return {
        executed: true,
        outcome: 'failed',
        plane: PLANE1,
        runId: acquired.runId,
        fencingToken: acquired.fencingToken,
        error,
      };
    }
  }

  async renewLease(params: {
    plane: string;
    jobId: string;
    holderId: string;
    fencingToken: number;
    leaseTtlMs?: number;
  }): Promise<{ renewed: boolean; leaseExpiresAtMs: number | null }> {
    assertPlane1(params.plane, 'renewLease');
    return this.store.renewLease({
      jobId: params.jobId,
      holderId: params.holderId,
      fencingToken: params.fencingToken,
      leaseTtlMs: Math.max(100, params.leaseTtlMs ?? this.defaultLeaseTtlMs),
      nowMs: this.clock.now(),
    });
  }

  /**
   * Event acknowledgment boundary enforcing `plane === 'plane1'`.
   * Rejects any Plane 2 commercial queue event from cross-acknowledging.
   */
  async acknowledgeEvent(
    input: AcknowledgeEventInput,
  ): Promise<AcknowledgeEventResult> {
    if (input.plane !== PLANE1) {
      await this.store.recordCrossPlaneRejection({
        jobId: input.jobId,
        idempotencyKey: `ack:${input.eventId}`,
        holderId: input.actor ?? 'ack-guard',
        triggerSource: 'manual_replay',
        receivedPlane: input.plane,
        nowMs: this.clock.now(),
        reason: 'cross_plane_ack_rejected',
      });
      return {
        acknowledged: false,
        outcome: 'rejected_cross_plane',
        plane: PLANE1,
        receivedPlane: input.plane,
        reason: `Expected plane "${PLANE1}", refused cross-plane ACK for ${JSON.stringify(input.plane)}`,
      };
    }

    return {
      acknowledged: true,
      plane: PLANE1,
      jobId: input.jobId,
      eventId: input.eventId,
    };
  }
}
