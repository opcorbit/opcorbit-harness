import crypto from 'node:crypto';
import { sha256Hex, timingSafeEqualHexDigest } from './gateway.js';
import {
  CrossPlaneViolationError,
  CutoverApprovalRequiredError,
  FencingTokenLostError,
  PLANE1,
  assertPlane1,
  systemClock,
  type AutomationPlane,
  type Clock,
  type MisfirePolicy,
  type OwnerPlane,
  type RunStatus,
  type RunTriggerSource,
  type TimerHandle,
} from './types.js';

export interface CutoverApprovalReceiptClaims {
  readonly receiptId: string;
  readonly jobId: string;
  readonly targetPlane: 'ooh_plane1';
  readonly approvedBy: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce: string;
}

export interface CutoverApprovalReceipt extends CutoverApprovalReceiptClaims {
  /** 64-character hex HMAC-SHA256 signature binding all receipt claims. */
  readonly signature: string;
}

export interface CreateSignedCutoverReceiptInput {
  readonly jobId: string;
  readonly approvedBy: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly receiptId?: string;
  readonly nonce?: string;
}

export interface VerifiedCutoverReceipt {
  readonly receipt: CutoverApprovalReceipt;
  readonly receiptDigest: string;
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
   * requires a valid cryptographically signed `cutoverApprovalReceipt`.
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
  readonly activeRunId: string | null;
  readonly fencingToken: number;
  readonly leaseAcquiredAtMs: number | null;
  readonly leaseExpiresAtMs: number | null;
  readonly lastHeartbeatAtMs: number | null;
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
  | 'cutover_denied_invalid_receipt'
  | 'cutover_denied_replayed_receipt'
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
  readonly receiptDigest: string | null;
  readonly actor: string;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface HolderLivenessInfo {
  readonly jobId: string;
  readonly holderId: string;
  readonly activeRunId: string | null;
  readonly fencingToken: number;
}

export type HolderLivenessProbe = (
  info: HolderLivenessInfo,
) => Promise<boolean> | boolean;

export interface LeaseExecutionContext {
  readonly plane: AutomationPlane;
  readonly jobId: string;
  readonly runId: string;
  readonly fencingToken: number;
  readonly holderId: string;
  readonly idempotencyKey: string;
  readonly leaseExpiresAtMs: number;
  /** Signal aborted immediately if lease renewal fails or fencing token is lost. */
  readonly signal: AbortSignal;
  /** Returns the most recently renewed lease expiration timestamp (ms). */
  readonly getLeaseExpiresAtMs: () => number;
  /** Number of successful automatic renewal heartbeats completed during this run. */
  readonly getRenewalCount: () => number;
  /**
   * Verifies that this worker still holds the authoritative monotonic fencing
   * token AND that its lease is currently active and unexpired.
   */
  readonly isFencingTokenCurrent: () => Promise<boolean>;
  /**
   * Throws `FencingTokenLostError` if this worker no longer holds the active
   * authoritative lease/fencing token.
   */
  readonly assertFencingTokenValid: () => Promise<void>;
  /**
   * Executes a side-effect callback ONLY if the fencing token and active lease
   * are verified immediately beforehand; aborts and refuses the side effect
   * with `FencingTokenLostError` otherwise.
   */
  readonly commitSideEffect: <T>(effect: () => Promise<T> | T) => Promise<T>;
}

export interface TryAcquireAndRunInput<TResult> {
  /** Runtime-enforced `plane === 'plane1'`. Any other value is rejected without ACK. */
  readonly plane: string;
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly holderId: string;
  readonly triggerSource: RunTriggerSource;
  readonly leaseTtlMs?: number;
  /** Enables automatic renewal heartbeats while handler executes (default `true`). */
  readonly autoRenew?: boolean;
  /** Optional custom renewal interval in ms (defaults to `floor(leaseTtlMs / 3)`). */
  readonly renewIntervalMs?: number;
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
      readonly renewalCount: number;
      readonly recoveredFromRunId: string | null;
      readonly result: TResult;
    }
  | {
      readonly executed: true;
      readonly outcome: 'failed';
      readonly plane: AutomationPlane;
      readonly runId: string;
      readonly fencingToken: number;
      readonly renewalCount: number;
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
      readonly reason?: string;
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
      readonly recoveredFromRunId: string | null;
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
      readonly reason?: string;
    };

export interface LeaseStore {
  registerJob(
    input: RegisterManagedJobInput,
    verifiedReceipt: VerifiedCutoverReceipt | null,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }>;
  getJob(jobId: string): Promise<ManagedAutomationJob | null>;
  getLease(jobId: string): Promise<AutomationLeaseRecord | null>;
  listRuns(jobId?: string): Promise<readonly AutomationRunRecord[]>;
  listCutoverAudit(jobId?: string): Promise<readonly CutoverAuditRecord[]>;
  cutoverToPlane1(
    jobId: string,
    verifiedReceipt: VerifiedCutoverReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord>;
  recordCutoverDenied(params: {
    jobId: string;
    action: Extract<
      CutoverAuditAction,
      | 'cutover_denied_missing_receipt'
      | 'cutover_denied_invalid_receipt'
      | 'cutover_denied_replayed_receipt'
    >;
    approvalReceiptId: string | null;
    receiptDigest: string | null;
    actor: string;
    reason: string;
    nowMs: number;
  }): Promise<void>;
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
    isHolderAlive?: HolderLivenessProbe;
  }): Promise<AtomicAcquireResult>;
  completeRunAndReleaseLease(params: {
    jobId: string;
    runId: string;
    holderId: string;
    fencingToken: number;
    status: 'succeeded' | 'failed';
    errorMessage: string | null;
    nowMs: number;
  }): Promise<{ committed: boolean }>;
  renewLease(params: {
    jobId: string;
    holderId: string;
    fencingToken: number;
    leaseTtlMs: number;
    nowMs: number;
  }): Promise<{ renewed: boolean; leaseExpiresAtMs: number | null }>;
  isFencingTokenCurrent(
    jobId: string,
    fencingToken: number,
    nowMs: number,
    holderId?: string,
  ): Promise<boolean>;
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

const SAFE_RECEIPT_NONCE_REGEX = /^[a-zA-Z0-9._-]{16,128}$/;
const DEFAULT_RECEIPT_TTL_MS = 15 * 60 * 1000;
const RECEIPT_ISSUED_FUTURE_SKEW_MS = 60_000;

export function canonicalizeCutoverReceiptClaims(
  claims: CutoverApprovalReceiptClaims,
): string {
  return [
    'plane1-cutover-v1',
    claims.receiptId.trim(),
    claims.jobId.trim(),
    claims.targetPlane,
    claims.approvedBy.trim(),
    claims.issuedAt.trim(),
    claims.expiresAt.trim(),
    claims.nonce.trim(),
  ].join('\n');
}

export function computeCutoverReceiptDigest(
  receipt: CutoverApprovalReceipt,
): string {
  const canonical = canonicalizeCutoverReceiptClaims(receipt);
  return sha256Hex(`${canonical}\n${receipt.signature.trim().toLowerCase()}`);
}

/**
 * Signs a single-use Plane 1 cutover approval receipt with HMAC-SHA256 binding
 * `jobId`, `targetPlane`, `approvedBy`, `issuedAt`, `expiresAt`, and `nonce`.
 */
export function signCutoverApprovalReceipt(
  signingSecret: string,
  claims: CutoverApprovalReceiptClaims,
): CutoverApprovalReceipt {
  if (!signingSecret || signingSecret.trim().length < 16) {
    throw new Error(
      'cutoverReceiptSigningSecret must be at least 16 characters',
    );
  }
  const normalizedClaims: CutoverApprovalReceiptClaims = {
    receiptId: claims.receiptId.trim(),
    jobId: claims.jobId.trim(),
    targetPlane: claims.targetPlane,
    approvedBy: claims.approvedBy.trim(),
    issuedAt: claims.issuedAt.trim(),
    expiresAt: claims.expiresAt.trim(),
    nonce: claims.nonce.trim(),
  };
  const signature = crypto
    .createHmac('sha256', signingSecret)
    .update(canonicalizeCutoverReceiptClaims(normalizedClaims), 'utf8')
    .digest('hex');

  return {
    ...normalizedClaims,
    signature,
  };
}

/**
 * Convenience issuer for creating a fresh single-use HMAC-SHA256 signed
 * cutover approval receipt bound to one job and expiration window.
 */
export function createSignedCutoverReceipt(
  signingSecret: string,
  input: CreateSignedCutoverReceiptInput,
): CutoverApprovalReceipt {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_RECEIPT_TTL_MS);
  const receiptId = input.receiptId ?? `rcpt-${crypto.randomUUID()}`;
  const nonce = input.nonce ?? crypto.randomBytes(16).toString('hex');

  return signCutoverApprovalReceipt(signingSecret, {
    receiptId,
    jobId: input.jobId,
    targetPlane: 'ooh_plane1',
    approvedBy: input.approvedBy,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    nonce,
  });
}

function tryDigestUnknownReceipt(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  try {
    return sha256Hex(JSON.stringify(raw));
  } catch {
    return null;
  }
}

function verifyCutoverReceiptCryptographic(params: {
  signingSecret: string;
  jobId: string;
  receipt: CutoverApprovalReceipt | null | undefined;
  nowMs: number;
  extraVerifier?: (receipt: CutoverApprovalReceipt) => boolean;
}): VerifiedCutoverReceipt {
  const { signingSecret, jobId, receipt, nowMs, extraVerifier } = params;

  if (!receipt || typeof receipt !== 'object') {
    throw new CutoverApprovalRequiredError(
      jobId,
      'missing explicit signed cutoverApprovalReceipt (auto-takeover from legacy_orca is forbidden)',
    );
  }

  const receiptId =
    typeof receipt.receiptId === 'string' ? receipt.receiptId.trim() : '';
  const approvedBy =
    typeof receipt.approvedBy === 'string' ? receipt.approvedBy.trim() : '';
  const targetPlane = receipt.targetPlane;
  const issuedAt =
    typeof receipt.issuedAt === 'string' ? receipt.issuedAt.trim() : '';
  const expiresAt =
    typeof receipt.expiresAt === 'string' ? receipt.expiresAt.trim() : '';
  const nonce = typeof receipt.nonce === 'string' ? receipt.nonce.trim() : '';
  const signature =
    typeof receipt.signature === 'string' ? receipt.signature.trim() : '';

  if (receiptId.length < 8) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.receiptId must be at least 8 characters',
    );
  }
  if (receipt.jobId !== jobId) {
    throw new CutoverApprovalRequiredError(
      jobId,
      `cutoverApprovalReceipt.jobId "${String(receipt.jobId)}" does not match target job "${jobId}"`,
    );
  }
  if (targetPlane !== 'ooh_plane1') {
    throw new CutoverApprovalRequiredError(
      jobId,
      `cutoverApprovalReceipt.targetPlane must be "ooh_plane1", got "${String(targetPlane)}"`,
    );
  }
  if (approvedBy.length === 0) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.approvedBy must be non-empty',
    );
  }
  if (!SAFE_RECEIPT_NONCE_REGEX.test(nonce)) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.nonce must be a 16-128 character single-use nonce',
    );
  }

  const issuedAtMs = Date.parse(issuedAt);
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.issuedAt and expiresAt must be valid ISO-8601 timestamps',
    );
  }
  if (expiresAtMs <= issuedAtMs) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.expiresAt must be strictly after issuedAt',
    );
  }
  if (nowMs < issuedAtMs - RECEIPT_ISSUED_FUTURE_SKEW_MS) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt.issuedAt is in the future',
    );
  }
  if (nowMs > expiresAtMs) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt has expired',
    );
  }

  const normalized: CutoverApprovalReceipt = {
    receiptId,
    jobId,
    targetPlane: 'ooh_plane1',
    approvedBy,
    issuedAt,
    expiresAt,
    nonce,
    signature,
  };

  const expectedSignature = crypto
    .createHmac('sha256', signingSecret)
    .update(canonicalizeCutoverReceiptClaims(normalized), 'utf8')
    .digest('hex');

  if (!timingSafeEqualHexDigest(expectedSignature, signature)) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt HMAC-SHA256 signature verification failed',
    );
  }

  if (extraVerifier && !extraVerifier(normalized)) {
    throw new CutoverApprovalRequiredError(
      jobId,
      'cutoverApprovalReceipt rejected by custom approval policy verifier',
    );
  }

  return {
    receipt: normalized,
    receiptDigest: computeCutoverReceiptDigest(normalized),
  };
}

/**
 * Serializable, race-free in-memory LeaseStore for local E2E testing and
 * concurrency stress verification. Mirrors every constraint of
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
  private readonly consumedReceiptDigests = new Set<string>();
  private readonly consumedReceiptIds = new Set<string>();
  private readonly consumedReceiptNonces = new Set<string>();
  private readonly cutoverAudit: CutoverAuditRecord[] = [];
  private readonly jobLocks = new Map<string, Promise<void>>();
  private nextAuditSeq = 1;

  private async withJobLock<T>(
    jobId: string,
    fn: () => T | Promise<T>,
  ): Promise<T> {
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

  private assertAndConsumeReceipt(
    jobId: string,
    verified: VerifiedCutoverReceipt,
    currentOwnerPlane: OwnerPlane | null,
    currentFencingToken: number,
    nowMs: number,
  ): void {
    const { receipt, receiptDigest } = verified;
    if (
      this.consumedReceiptDigests.has(receiptDigest) ||
      this.consumedReceiptIds.has(receipt.receiptId) ||
      this.consumedReceiptNonces.has(receipt.nonce)
    ) {
      this.appendAudit({
        jobId,
        action: 'cutover_denied_replayed_receipt',
        fromOwnerPlane: currentOwnerPlane,
        toOwnerPlane: 'ooh_plane1',
        fencingToken: currentFencingToken,
        approvalReceiptId: receipt.receiptId,
        receiptDigest,
        actor: receipt.approvedBy,
        reason: 'cutoverApprovalReceipt already consumed (single-use replay forbidden)',
        createdAtMs: nowMs,
      });
      throw new CutoverApprovalRequiredError(
        jobId,
        'cutoverApprovalReceipt already consumed (single-use replay forbidden)',
      );
    }
    this.consumedReceiptDigests.add(receiptDigest);
    this.consumedReceiptIds.add(receipt.receiptId);
    this.consumedReceiptNonces.add(receipt.nonce);
  }

  async registerJob(
    input: RegisterManagedJobInput,
    verifiedReceipt: VerifiedCutoverReceipt | null,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    return this.withJobLock(input.jobId, () => {
      if (this.jobs.has(input.jobId)) {
        throw new Error(`Job already registered: "${input.jobId}"`);
      }

      const ownerPlane: OwnerPlane = input.initialOwnerPlane ?? 'legacy_orca';
      if (ownerPlane === 'ooh_plane1') {
        if (!verifiedReceipt) {
          throw new CutoverApprovalRequiredError(
            input.jobId,
            'starting directly in ooh_plane1 requires a verified signed cutoverApprovalReceipt',
          );
        }
        this.assertAndConsumeReceipt(
          input.jobId,
          verifiedReceipt,
          null,
          0,
          nowMs,
        );
      }

      const receipt = verifiedReceipt?.receipt ?? null;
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
        cutoverApprovedAt: receipt?.issuedAt ?? null,
        enabled: input.enabled ?? true,
      };

      const lease: AutomationLeaseRecord = {
        jobId: input.jobId,
        plane: PLANE1,
        ownerPlane,
        holderId: null,
        activeRunId: null,
        fencingToken: ownerPlane === 'ooh_plane1' ? 1 : 0,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastHeartbeatAtMs: null,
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
        receiptDigest: verifiedReceipt?.receiptDigest ?? null,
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
    verifiedReceipt: VerifiedCutoverReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    return this.withJobLock(jobId, () => {
      const job = this.jobs.get(jobId);
      const lease = this.leases.get(jobId);
      if (!job || !lease) {
        throw new Error(`Unknown automation job: "${jobId}"`);
      }

      this.assertAndConsumeReceipt(
        jobId,
        verifiedReceipt,
        job.ownerPlane,
        lease.fencingToken,
        nowMs,
      );

      const { receipt, receiptDigest } = verifiedReceipt;
      const nextFencingToken = lease.fencingToken + 1;
      const updatedJob: ManagedAutomationJob = {
        ...job,
        ownerPlane: 'ooh_plane1',
        cutoverApprovalReceiptId: receipt.receiptId,
        cutoverApprovedBy: receipt.approvedBy,
        cutoverApprovedAt: receipt.issuedAt,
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
        receiptDigest,
        actor: receipt.approvedBy,
        reason,
        createdAtMs: nowMs,
      });
      return updatedLease;
    });
  }

  async recordCutoverDenied(params: {
    jobId: string;
    action: Extract<
      CutoverAuditAction,
      | 'cutover_denied_missing_receipt'
      | 'cutover_denied_invalid_receipt'
      | 'cutover_denied_replayed_receipt'
    >;
    approvalReceiptId: string | null;
    receiptDigest: string | null;
    actor: string;
    reason: string;
    nowMs: number;
  }): Promise<void> {
    const lease = this.leases.get(params.jobId);
    this.appendAudit({
      jobId: params.jobId,
      action: params.action,
      fromOwnerPlane: lease?.ownerPlane ?? null,
      toOwnerPlane: 'ooh_plane1',
      fencingToken: lease?.fencingToken ?? 0,
      approvalReceiptId: params.approvalReceiptId,
      receiptDigest: params.receiptDigest,
      actor: params.actor,
      reason: params.reason,
      createdAtMs: params.nowMs,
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
        activeRunId: null,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastHeartbeatAtMs: null,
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
        receiptDigest: null,
        actor,
        reason,
        createdAtMs: nowMs,
      });
      return updatedLease;
    });
  }

  private markRunExpiredInLock(
    runId: string,
    nowMs: number,
    reason: string,
  ): void {
    const idx = this.runs.findIndex((r) => r.runId === runId);
    if (idx < 0) {
      return;
    }
    const existing = this.runs[idx]!;
    if (existing.status !== 'running') {
      return;
    }
    this.runs[idx] = {
      ...existing,
      status: 'failed_expired',
      finishedAtMs: nowMs,
      errorMessage: reason,
    };
    const composite = `${existing.jobId}::${existing.idempotencyKey}`;
    const tracked = this.activeOrSucceededByJobIdemp.get(composite);
    if (tracked?.runId === existing.runId) {
      this.activeOrSucceededByJobIdemp.delete(composite);
    }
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
    isHolderAlive?: HolderLivenessProbe;
  }): Promise<AtomicAcquireResult> {
    return this.withJobLock(params.jobId, async () => {
      const job = this.jobs.get(params.jobId);
      let lease = this.leases.get(params.jobId);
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

      const idempCompositeKey = `${params.jobId}::${params.idempotencyKey}`;
      let recoveredFromRunId: string | null = null;

      // 2. Inspect currently held lease (active vs expired) BEFORE allowing takeover.
      if (lease.holderId !== null) {
        const leaseActive =
          lease.leaseExpiresAtMs !== null && lease.leaseExpiresAtMs > params.nowMs;

        if (leaseActive) {
          // If the same idempotencyKey is already running/succeeded, report duplicate.
          const existingSameKey =
            this.activeOrSucceededByJobIdemp.get(idempCompositeKey);
          if (existingSameKey) {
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
              errorMessage: `duplicate_idempotency_key:${existingSameKey.runId}`,
              metadata: params.metadata,
            });
            return {
              acquired: false,
              outcome: 'rejected_duplicate',
              auditRunId,
              existingRunId: existingSameKey.runId,
              existingStatus: existingSameKey.status,
            };
          }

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
            leaseExpiresAtMs: lease.leaseExpiresAtMs!,
          };
        }

        // Lease expired: verify old holder liveness BEFORE takeover (P0-2 & P1-1).
        const oldHolderAlive = params.isHolderAlive
          ? await params.isHolderAlive({
              jobId: params.jobId,
              holderId: lease.holderId,
              activeRunId: lease.activeRunId,
              fencingToken: lease.fencingToken,
            })
          : false;

        if (oldHolderAlive) {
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
            errorMessage: `previous_holder_still_alive:${lease.holderId}`,
            metadata: params.metadata,
          });
          return {
            acquired: false,
            outcome: 'rejected_lease_conflict',
            auditRunId,
            currentHolderId: lease.holderId,
            leaseExpiresAtMs: lease.leaseExpiresAtMs ?? params.nowMs,
            reason: 'previous_holder_still_alive',
          };
        }

        // Confirmed dead/crashed holder on expired lease -> atomically mark failed_expired (P1-1)
        if (lease.activeRunId !== null) {
          const expiredRun = this.runs.find((r) => r.runId === lease!.activeRunId);
          if (
            expiredRun &&
            expiredRun.status === 'running' &&
            expiredRun.idempotencyKey === params.idempotencyKey
          ) {
            recoveredFromRunId = expiredRun.runId;
          }
          this.markRunExpiredInLock(
            lease.activeRunId,
            params.nowMs,
            'lease_expired_holder_inactive',
          );
        }
        lease = {
          ...lease,
          holderId: null,
          activeRunId: null,
          leaseAcquiredAtMs: null,
          leaseExpiresAtMs: null,
          lastHeartbeatAtMs: null,
        };
        this.leases.set(params.jobId, lease);
      }

      // 3. Hard idempotency check (with crashed-orphan reaping if any detached running record exists)
      const existing = this.activeOrSucceededByJobIdemp.get(idempCompositeKey);
      if (existing) {
        if (existing.status === 'running') {
          const existingRun = this.runs.find((r) => r.runId === existing.runId);
          const detachedAndInactive =
            existingRun !== undefined &&
            (lease.holderId === null ||
              lease.fencingToken > existingRun.fencingToken) &&
            !(params.isHolderAlive
              ? await params.isHolderAlive({
                  jobId: params.jobId,
                  holderId: existingRun.holderId,
                  activeRunId: existingRun.runId,
                  fencingToken: existingRun.fencingToken,
                })
              : false);

          if (detachedAndInactive && existingRun) {
            recoveredFromRunId = existingRun.runId;
            this.markRunExpiredInLock(
              existingRun.runId,
              params.nowMs,
              'lease_expired_holder_inactive',
            );
          } else {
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
        } else {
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
      }

      // 4. Acquire exclusive lease & advance monotonic fencing_token
      const nextFencingToken = lease.fencingToken + 1;
      const leaseExpiresAtMs = params.nowMs + params.leaseTtlMs;
      const runId = crypto.randomUUID();

      this.leases.set(params.jobId, {
        ...lease,
        holderId: params.holderId,
        activeRunId: runId,
        fencingToken: nextFencingToken,
        leaseAcquiredAtMs: params.nowMs,
        leaseExpiresAtMs,
        lastHeartbeatAtMs: params.nowMs,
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
        metadata: {
          ...params.metadata,
          ...(recoveredFromRunId
            ? { recoveredFromRunId }
            : {}),
        },
      });

      return {
        acquired: true,
        runId,
        fencingToken: nextFencingToken,
        leaseExpiresAtMs,
        recoveredFromRunId,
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
  }): Promise<{ committed: boolean }> {
    return this.withJobLock(params.jobId, () => {
      const lease = this.leases.get(params.jobId);
      const tokenStillAuthoritative =
        lease !== undefined &&
        lease.ownerPlane === 'ooh_plane1' &&
        lease.holderId === params.holderId &&
        lease.fencingToken === params.fencingToken;
      const committed =
        tokenStillAuthoritative &&
        (params.status === 'failed' ||
          (lease.leaseExpiresAtMs !== null && lease.leaseExpiresAtMs > params.nowMs));

      const idx = this.runs.findIndex((run) => run.runId === params.runId);
      if (idx >= 0) {
        const existingRun = this.runs[idx]!;
        // Never overwrite an already-reaped failed_expired run with succeeded
        if (existingRun.status === 'failed_expired') {
          return { committed: false };
        }
        const effectiveStatus: 'succeeded' | 'failed' =
          params.status === 'succeeded' && !committed
            ? 'failed'
            : params.status;
        const effectiveError =
          params.status === 'succeeded' && !committed
            ? 'fencing_token_lost_before_commit'
            : params.errorMessage;

        this.runs[idx] = {
          ...existingRun,
          status: effectiveStatus,
          finishedAtMs: params.nowMs,
          errorMessage: effectiveError,
        };

        const idempKey = `${existingRun.jobId}::${existingRun.idempotencyKey}`;
        if (effectiveStatus === 'succeeded') {
          this.activeOrSucceededByJobIdemp.set(idempKey, {
            runId: existingRun.runId,
            status: 'succeeded',
          });
        } else {
          const current = this.activeOrSucceededByJobIdemp.get(idempKey);
          if (current?.runId === existingRun.runId) {
            this.activeOrSucceededByJobIdemp.delete(idempKey);
          }
        }
      }

      if (committed) {
        this.leases.set(params.jobId, {
          ...lease,
          holderId: null,
          activeRunId: null,
          leaseAcquiredAtMs: null,
          leaseExpiresAtMs: null,
          lastHeartbeatAtMs: null,
        });
      }

      return { committed };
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
        lease.fencingToken !== params.fencingToken ||
        lease.leaseExpiresAtMs === null ||
        lease.leaseExpiresAtMs <= params.nowMs
      ) {
        return { renewed: false, leaseExpiresAtMs: null };
      }
      const nextExpiry = params.nowMs + params.leaseTtlMs;
      this.leases.set(params.jobId, {
        ...lease,
        leaseExpiresAtMs: nextExpiry,
        lastHeartbeatAtMs: params.nowMs,
      });
      return { renewed: true, leaseExpiresAtMs: nextExpiry };
    });
  }

  async isFencingTokenCurrent(
    jobId: string,
    fencingToken: number,
    nowMs: number,
    holderId?: string,
  ): Promise<boolean> {
    const lease = this.leases.get(jobId);
    if (!lease || lease.ownerPlane !== 'ooh_plane1') {
      return false;
    }
    if (lease.fencingToken !== fencingToken) {
      return false;
    }
    if (holderId !== undefined && lease.holderId !== holderId) {
      return false;
    }
    if (lease.holderId === null || lease.leaseExpiresAtMs === null) {
      return false;
    }
    return lease.leaseExpiresAtMs > nowMs;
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
      receiptDigest: null,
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

type PgTimestamp = Date | string;

function pgTimestampMs(value: unknown): number {
  // PostgreSQL drivers can return Date objects whose string form omits milliseconds.
  const ms = value instanceof Date
    ? value.getTime()
    : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) {
    throw new Error('Invalid PostgreSQL timestamp');
  }
  return ms;
}

/**
 * PostgreSQL 18 transactional LeaseStore directly targeting
 * `sql/001_plane1_automation_leases.sql`.
 */
export class PostgresLeaseStore implements LeaseStore {
  constructor(private readonly db: PgLeaseExecutor) {}

  async registerJob(
    input: RegisterManagedJobInput,
    verifiedReceipt: VerifiedCutoverReceipt | null,
    nowMs: number,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    const ownerPlane: OwnerPlane = input.initialOwnerPlane ?? 'legacy_orca';
    if (ownerPlane === 'ooh_plane1' && !verifiedReceipt) {
      throw new CutoverApprovalRequiredError(
        input.jobId,
        'starting directly in ooh_plane1 requires a verified signed cutoverApprovalReceipt',
      );
    }
    const receipt = verifiedReceipt?.receipt ?? null;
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
          receipt?.issuedAt ?? null,
          input.enabled ?? true,
        ],
      );

      if (ownerPlane === 'ooh_plane1' && verifiedReceipt) {
        const consumed = await tx.query<{ receipt_digest: string }>(
          `INSERT INTO plane1.cutover_consumed_receipts (
             receipt_digest, receipt_id, nonce, job_id, plane, approved_by, issued_at, expires_at, consumed_at
           ) VALUES ($1, $2, $3, $4, 'plane1', $5, $6, $7, $8)
           ON CONFLICT DO NOTHING
           RETURNING receipt_digest`,
          [
            verifiedReceipt.receiptDigest,
            verifiedReceipt.receipt.receiptId,
            verifiedReceipt.receipt.nonce,
            input.jobId,
            verifiedReceipt.receipt.approvedBy,
            verifiedReceipt.receipt.issuedAt,
            verifiedReceipt.receipt.expiresAt,
            new Date(nowMs).toISOString(),
          ],
        );
        if (consumed.rows.length === 0) {
          throw new CutoverApprovalRequiredError(
            input.jobId,
            'cutoverApprovalReceipt already consumed (single-use replay forbidden)',
          );
        }
      }

      await tx.query(
        `INSERT INTO plane1.automation_leases (
           job_id, plane, owner_plane, holder_id, active_run_id, fencing_token, cutover_approval_receipt
         ) VALUES ($1, 'plane1', $2, NULL, NULL, $3, $4)`,
        [input.jobId, ownerPlane, initialToken, receipt?.receiptId ?? null],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
         ) VALUES ('plane1', $1, 'job_registered', NULL, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.jobId,
          ownerPlane,
          initialToken,
          receipt?.receiptId ?? null,
          verifiedReceipt?.receiptDigest ?? null,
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
          cutoverApprovedAt: receipt?.issuedAt ?? null,
          enabled: input.enabled ?? true,
        },
        lease: {
          jobId: input.jobId,
          plane: PLANE1,
          ownerPlane,
          holderId: null,
          activeRunId: null,
          fencingToken: initialToken,
          leaseAcquiredAtMs: null,
          leaseExpiresAtMs: null,
          lastHeartbeatAtMs: null,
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
      `SELECT job_id, owner_plane, holder_id, active_run_id, fencing_token,
              lease_acquired_at, lease_expires_at, last_heartbeat_at,
              last_idempotency_key, cutover_approval_receipt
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
      activeRunId: row.active_run_id ? String(row.active_run_id) : null,
      fencingToken: Number(row.fencing_token),
      leaseAcquiredAtMs: row.lease_acquired_at
        ? pgTimestampMs(row.lease_acquired_at)
        : null,
      leaseExpiresAtMs: row.lease_expires_at
        ? pgTimestampMs(row.lease_expires_at)
        : null,
      lastHeartbeatAtMs: row.last_heartbeat_at
        ? pgTimestampMs(row.last_heartbeat_at)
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
      startedAtMs: pgTimestampMs(row.started_at),
      finishedAtMs: row.finished_at ? pgTimestampMs(row.finished_at) : null,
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
      receiptDigest: row.receipt_digest ? String(row.receipt_digest) : null,
      actor: String(row.actor),
      reason: String(row.reason),
      createdAtMs: pgTimestampMs(row.created_at),
    }));
  }

  async cutoverToPlane1(
    jobId: string,
    verifiedReceipt: VerifiedCutoverReceipt,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    const { receipt, receiptDigest } = verifiedReceipt;
    const nowIso = new Date(nowMs).toISOString();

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

      const consumed = await tx.query<{ receipt_digest: string }>(
        `INSERT INTO plane1.cutover_consumed_receipts (
           receipt_digest, receipt_id, nonce, job_id, plane, approved_by, issued_at, expires_at, consumed_at
         ) VALUES ($1, $2, $3, $4, 'plane1', $5, $6, $7, $8)
         ON CONFLICT DO NOTHING
         RETURNING receipt_digest`,
        [
          receiptDigest,
          receipt.receiptId,
          receipt.nonce,
          jobId,
          receipt.approvedBy,
          receipt.issuedAt,
          receipt.expiresAt,
          nowIso,
        ],
      );
      if (consumed.rows.length === 0) {
        await tx.query(
          `INSERT INTO plane1.cutover_audit_log (
             plane, job_id, action, from_owner_plane, to_owner_plane,
             fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
           ) VALUES ('plane1', $1, 'cutover_denied_replayed_receipt', $2, 'ooh_plane1', $3, $4, $5, $6, $7, $8)`,
          [
            jobId,
            current.owner_plane,
            Number(current.fencing_token),
            receipt.receiptId,
            receiptDigest,
            receipt.approvedBy,
            'cutoverApprovalReceipt already consumed (single-use replay forbidden)',
            nowIso,
          ],
        );
        throw new CutoverApprovalRequiredError(
          jobId,
          'cutoverApprovalReceipt already consumed (single-use replay forbidden)',
        );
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
        [jobId, receipt.receiptId, receipt.approvedBy, receipt.issuedAt, nowIso],
      );

      await tx.query(
        `UPDATE plane1.automation_leases
         SET owner_plane = 'ooh_plane1',
             fencing_token = $2,
             cutover_approval_receipt = $3,
             updated_at = $4
         WHERE job_id = $1 AND plane = 'plane1'`,
        [jobId, nextToken, receipt.receiptId, nowIso],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
         ) VALUES ('plane1', $1, 'cutover_to_ooh_plane1', $2, 'ooh_plane1', $3, $4, $5, $6, $7, $8)`,
        [
          jobId,
          current.owner_plane,
          nextToken,
          receipt.receiptId,
          receiptDigest,
          receipt.approvedBy,
          reason,
          nowIso,
        ],
      );

      return {
        jobId,
        plane: PLANE1,
        ownerPlane: 'ooh_plane1',
        holderId: null,
        activeRunId: null,
        fencingToken: nextToken,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastHeartbeatAtMs: null,
        lastIdempotencyKey: null,
        cutoverApprovalReceiptId: receipt.receiptId,
      };
    });
  }

  async recordCutoverDenied(params: {
    jobId: string;
    action: Extract<
      CutoverAuditAction,
      | 'cutover_denied_missing_receipt'
      | 'cutover_denied_invalid_receipt'
      | 'cutover_denied_replayed_receipt'
    >;
    approvalReceiptId: string | null;
    receiptDigest: string | null;
    actor: string;
    reason: string;
    nowMs: number;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO plane1.cutover_audit_log (
         plane, job_id, action, from_owner_plane, to_owner_plane,
         fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
       ) VALUES ('plane1', $1, $2, 'legacy_orca', 'ooh_plane1', 0, $3, $4, $5, $6, $7)`,
      [
        params.jobId,
        params.action,
        params.approvalReceiptId,
        params.receiptDigest,
        params.actor,
        params.reason,
        new Date(params.nowMs).toISOString(),
      ],
    );
  }

  async rollbackToLegacy(
    jobId: string,
    actor: string,
    reason: string,
    nowMs: number,
  ): Promise<AutomationLeaseRecord> {
    const nowIso = new Date(nowMs).toISOString();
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
        [jobId, nowIso],
      );

      await tx.query(
        `UPDATE plane1.automation_leases
         SET owner_plane = 'legacy_orca',
             holder_id = NULL,
             active_run_id = NULL,
             lease_acquired_at = NULL,
             lease_expires_at = NULL,
             last_heartbeat_at = NULL,
             fencing_token = $2,
             updated_at = $3
         WHERE job_id = $1 AND plane = 'plane1'`,
        [jobId, nextToken, nowIso],
      );

      await tx.query(
        `INSERT INTO plane1.cutover_audit_log (
           plane, job_id, action, from_owner_plane, to_owner_plane,
           fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
         ) VALUES ('plane1', $1, 'rollback_to_legacy_orca', $2, 'legacy_orca', $3, NULL, NULL, $4, $5, $6)`,
        [jobId, current.owner_plane, nextToken, actor, reason, nowIso],
      );

      return {
        jobId,
        plane: PLANE1,
        ownerPlane: 'legacy_orca',
        holderId: null,
        activeRunId: null,
        fencingToken: nextToken,
        leaseAcquiredAtMs: null,
        leaseExpiresAtMs: null,
        lastHeartbeatAtMs: null,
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
    isHolderAlive?: HolderLivenessProbe;
  }): Promise<AtomicAcquireResult> {
    const nowIso = new Date(params.nowMs).toISOString();
    const expiresMs = params.nowMs + params.leaseTtlMs;
    const expiresIso = new Date(expiresMs).toISOString();

    return this.db.withTransaction(async (tx) => {
      const leaseRes = await tx.query<{
        owner_plane: OwnerPlane;
        holder_id: string | null;
        active_run_id: string | null;
        fencing_token: string | number;
        lease_expires_at: PgTimestamp | null;
      }>(
        `SELECT owner_plane, holder_id, active_run_id, fencing_token, lease_expires_at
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

      let recoveredFromRunId: string | null = null;
      const existingExpiresMs = lease.lease_expires_at === null
        ? null
        : pgTimestampMs(lease.lease_expires_at);

      if (lease.holder_id !== null) {
        const leaseActive =
          existingExpiresMs !== null && existingExpiresMs > params.nowMs;

        if (!leaseActive) {
          const oldHolderAlive = params.isHolderAlive
            ? await params.isHolderAlive({
                jobId: params.jobId,
                holderId: lease.holder_id,
                activeRunId: lease.active_run_id,
                fencingToken: currentToken,
              })
            : false;

          if (oldHolderAlive) {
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
                `previous_holder_still_alive:${lease.holder_id}`,
                JSON.stringify(params.metadata),
              ],
            );
            return {
              acquired: false,
              outcome: 'rejected_lease_conflict',
              auditRunId,
              currentHolderId: lease.holder_id,
              leaseExpiresAtMs: existingExpiresMs ?? params.nowMs,
              reason: 'previous_holder_still_alive',
            };
          }

          if (lease.active_run_id) {
            const reaped = await tx.query<{ run_id: string; idempotency_key: string }>(
              `UPDATE plane1.automation_runs
               SET status = 'failed_expired',
                   finished_at = $2,
                   error_message = 'lease_expired_holder_inactive'
               WHERE run_id = $1 AND plane = 'plane1' AND status = 'running'
               RETURNING run_id, idempotency_key`,
              [lease.active_run_id, nowIso],
            );
            if (reaped.rows[0]?.idempotency_key === params.idempotencyKey) {
              recoveredFromRunId = reaped.rows[0].run_id;
            }
          }
        } else {
          const existingSame = await tx.query<{
            run_id: string;
            status: 'running' | 'succeeded';
          }>(
            `SELECT run_id, status
             FROM plane1.automation_runs
             WHERE job_id = $1 AND idempotency_key = $2 AND status IN ('running', 'succeeded')
             LIMIT 1`,
            [params.jobId, params.idempotencyKey],
          );
          if (existingSame.rows[0]) {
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
                `duplicate_idempotency_key:${existingSame.rows[0].run_id}`,
                JSON.stringify(params.metadata),
              ],
            );
            return {
              acquired: false,
              outcome: 'rejected_duplicate',
              auditRunId,
              existingRunId: existingSame.rows[0].run_id,
              existingStatus: existingSame.rows[0].status,
            };
          }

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
            leaseExpiresAtMs: existingExpiresMs!,
          };
        }
      }

      const existingRes = await tx.query<{
        run_id: string;
        status: 'running' | 'succeeded';
        holder_id: string;
        fencing_token: string | number;
      }>(
        `SELECT run_id, status, holder_id, fencing_token
         FROM plane1.automation_runs
         WHERE job_id = $1 AND idempotency_key = $2 AND status IN ('running', 'succeeded')
         LIMIT 1`,
        [params.jobId, params.idempotencyKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.status === 'running') {
          const oldRunAlive = params.isHolderAlive
            ? await params.isHolderAlive({
                jobId: params.jobId,
                holderId: existing.holder_id,
                activeRunId: existing.run_id,
                fencingToken: Number(existing.fencing_token),
              })
            : false;
          if (!oldRunAlive) {
            await tx.query(
              `UPDATE plane1.automation_runs
               SET status = 'failed_expired',
                   finished_at = $2,
                   error_message = 'lease_expired_holder_inactive'
               WHERE run_id = $1 AND plane = 'plane1' AND status = 'running'`,
              [existing.run_id, nowIso],
            );
            recoveredFromRunId = existing.run_id;
          } else {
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
        } else {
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
      }

      const nextToken = currentToken + 1;
      const runId = crypto.randomUUID();

      await tx.query(
        `UPDATE plane1.automation_leases
         SET holder_id = $2,
             active_run_id = $3,
             fencing_token = $4,
             lease_acquired_at = $5,
             lease_expires_at = $6,
             last_heartbeat_at = $5,
             last_idempotency_key = $7
         WHERE job_id = $1 AND plane = 'plane1'`,
        [
          params.jobId,
          params.holderId,
          runId,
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
          JSON.stringify({
            ...params.metadata,
            ...(recoveredFromRunId ? { recoveredFromRunId } : {}),
          }),
        ],
      );

      return {
        acquired: true,
        runId,
        fencingToken: nextToken,
        leaseExpiresAtMs: expiresMs,
        recoveredFromRunId,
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
  }): Promise<{ committed: boolean }> {
    const nowIso = new Date(params.nowMs).toISOString();
    const requiresActiveLease = params.status === 'succeeded';
    return this.db.withTransaction(async (tx) => {
      const released = await tx.query<{ job_id: string }>(
        `UPDATE plane1.automation_leases
         SET holder_id = NULL,
             active_run_id = NULL,
             lease_acquired_at = NULL,
             lease_expires_at = NULL,
             last_heartbeat_at = NULL
         WHERE job_id = $1
           AND plane = 'plane1'
           AND owner_plane = 'ooh_plane1'
           AND holder_id = $2
           AND fencing_token = $3
           ${requiresActiveLease ? 'AND lease_expires_at > $4' : ''}
         RETURNING job_id`,
        requiresActiveLease
          ? [params.jobId, params.holderId, params.fencingToken, nowIso]
          : [params.jobId, params.holderId, params.fencingToken],
      );
      const committed = released.rows.length > 0;
      const effectiveStatus =
        params.status === 'succeeded' && !committed ? 'failed' : params.status;
      const effectiveError =
        params.status === 'succeeded' && !committed
          ? 'fencing_token_lost_before_commit'
          : params.errorMessage;

      await tx.query(
        `UPDATE plane1.automation_runs
         SET status = $2, finished_at = $3, error_message = $4
         WHERE run_id = $1 AND plane = 'plane1' AND status = 'running'`,
        [params.runId, effectiveStatus, nowIso, effectiveError],
      );
      return { committed };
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
       SET lease_expires_at = $4,
           last_heartbeat_at = $5
       WHERE job_id = $1
         AND plane = 'plane1'
         AND owner_plane = 'ooh_plane1'
         AND holder_id = $2
         AND fencing_token = $3
         AND lease_expires_at > $5
       RETURNING job_id`,
      [
        params.jobId,
        params.holderId,
        params.fencingToken,
        new Date(nextExpiryMs).toISOString(),
        new Date(params.nowMs).toISOString(),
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
    nowMs: number,
    holderId?: string,
  ): Promise<boolean> {
    const res = await this.db.query<{ job_id: string }>(
      holderId !== undefined
        ? `SELECT job_id
           FROM plane1.automation_leases
           WHERE job_id = $1
             AND plane = 'plane1'
             AND owner_plane = 'ooh_plane1'
             AND fencing_token = $2
             AND holder_id = $3
             AND lease_expires_at > $4`
        : `SELECT job_id
           FROM plane1.automation_leases
           WHERE job_id = $1
             AND plane = 'plane1'
             AND owner_plane = 'ooh_plane1'
             AND fencing_token = $2
             AND holder_id IS NOT NULL
             AND lease_expires_at > $3`,
      holderId !== undefined
        ? [jobId, fencingToken, holderId, new Date(nowMs).toISOString()]
        : [jobId, fencingToken, new Date(nowMs).toISOString()],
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
         fencing_token, approval_receipt, receipt_digest, actor, reason, created_at
       ) VALUES ('plane1', $1, 'cross_plane_ack_rejected', NULL, NULL, 0, NULL, NULL, $2, $3, $4)`,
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
  /**
   * Secret key used by default HMAC-SHA256 verification of single-use
   * `CutoverApprovalReceipt`s. If omitted, an ephemeral 256-bit CSPRNG secret
   * is generated fail-closed so forged/placeholder receipts are NEVER accepted.
   */
  readonly cutoverReceiptSigningSecret?: string;
  /** Optional additional policy verifier invoked after HMAC-SHA256 passes. */
  readonly verifyCutoverReceipt?: (receipt: CutoverApprovalReceipt) => boolean;
  /**
   * Optional liveness probe consulted before taking over an expired lease or
   * reaping a stale `running` record to `failed_expired`. Defaults to checking
   * local in-process active executions tracked by this coordinator.
   */
  readonly isHolderAlive?: HolderLivenessProbe;
}

/**
 * R3-03 Single-Active Lease Coordinator & One-by-One Cutover Engine.
 *
 * Enforces:
 * - Zero double-execution via exclusive lease + automatic renewal heartbeat +
 *   active holder liveness check + monotonic `fencing_token` + `idempotency_key`.
 * - Controlled recovery from crashed/expired holders via atomic `failed_expired`
 *   transition under an incremented `fencing_token`.
 * - Silent non-execution + accounting whenever `owner_plane === 'legacy_orca'`.
 * - Default cryptographic HMAC-SHA256 single-use `cutoverApprovalReceipt`
 *   verification (bound to `jobId`, `targetPlane`, `issuedAt`, `expiresAt`, `nonce`).
 * - Hard `plane === 'plane1'` guard rejecting cross-plane ACK/execution attempts.
 */
export class SingleActiveLeaseCoordinator {
  private readonly store: LeaseStore;
  private readonly clock: Clock;
  private readonly defaultLeaseTtlMs: number;
  private readonly cutoverReceiptSigningSecret: string;
  private readonly verifyCutoverReceipt?: (
    receipt: CutoverApprovalReceipt,
  ) => boolean;
  private readonly externalLivenessProbe?: HolderLivenessProbe;
  private readonly localActiveRuns = new Map<string, HolderLivenessInfo>();

  constructor(options: SingleActiveLeaseCoordinatorOptions = {}) {
    this.store = options.store ?? new InMemoryLeaseStore();
    this.clock = options.clock ?? systemClock;
    this.defaultLeaseTtlMs = Math.max(
      100,
      options.defaultLeaseTtlMs ?? 60_000,
    );
    if (options.cutoverReceiptSigningSecret !== undefined) {
      if (options.cutoverReceiptSigningSecret.trim().length < 16) {
        throw new Error(
          'cutoverReceiptSigningSecret must be at least 16 characters',
        );
      }
      this.cutoverReceiptSigningSecret = options.cutoverReceiptSigningSecret;
    } else {
      // Fail-closed default: random 256-bit key ensures no arbitrary forged strings pass
      this.cutoverReceiptSigningSecret = crypto.randomBytes(32).toString('hex');
    }
    this.verifyCutoverReceipt = options.verifyCutoverReceipt;
    this.externalLivenessProbe = options.isHolderAlive;
  }

  private readonly resolveHolderAlive: HolderLivenessProbe = async (info) => {
    if (this.externalLivenessProbe) {
      return this.externalLivenessProbe(info);
    }
    if (info.activeRunId === null) {
      return false;
    }
    return this.localActiveRuns.has(`${info.jobId}::${info.activeRunId}`);
  };

  async registerJob(
    input: RegisterManagedJobInput,
  ): Promise<{ job: ManagedAutomationJob; lease: AutomationLeaseRecord }> {
    assertPlane1(input.plane, `registerJob(${input.jobId})`);
    const nowMs = this.clock.now();
    let verifiedReceipt: VerifiedCutoverReceipt | null = null;
    if (input.initialOwnerPlane === 'ooh_plane1') {
      verifiedReceipt = verifyCutoverReceiptCryptographic({
        signingSecret: this.cutoverReceiptSigningSecret,
        jobId: input.jobId,
        receipt: input.cutoverApprovalReceipt,
        nowMs,
        extraVerifier: this.verifyCutoverReceipt,
      });
    }
    return this.store.registerJob(input, verifiedReceipt, nowMs);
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
   * Always requires a valid, unexpired, single-use HMAC-SHA256 signed
   * `cutoverApprovalReceipt`; never auto-usurps legacy ownership.
   */
  async cutoverJobToPlane1(
    input: CutoverJobInput,
  ): Promise<AutomationLeaseRecord> {
    const nowMs = this.clock.now();
    if (input.plane !== PLANE1) {
      await this.store.recordCrossPlaneRejection({
        jobId: input.jobId,
        idempotencyKey: `cutover:${input.jobId}`,
        holderId: 'cutover-controller',
        triggerSource: 'manual_replay',
        receivedPlane: input.plane,
        nowMs,
        reason: 'cross_plane_cutover_rejected',
      });
      throw new CrossPlaneViolationError(input.plane, 'cutoverJobToPlane1');
    }

    let verified: VerifiedCutoverReceipt;
    try {
      verified = verifyCutoverReceiptCryptographic({
        signingSecret: this.cutoverReceiptSigningSecret,
        jobId: input.jobId,
        receipt: input.cutoverApprovalReceipt,
        nowMs,
        extraVerifier: this.verifyCutoverReceipt,
      });
    } catch (error: unknown) {
      const hasReceiptObj = Boolean(
        input.cutoverApprovalReceipt &&
          typeof input.cutoverApprovalReceipt === 'object',
      );
      const approvalReceiptId =
        hasReceiptObj &&
        typeof input.cutoverApprovalReceipt?.receiptId === 'string'
          ? input.cutoverApprovalReceipt.receiptId.trim() || null
          : null;
      await this.store.recordCutoverDenied({
        jobId: input.jobId,
        action: hasReceiptObj
          ? 'cutover_denied_invalid_receipt'
          : 'cutover_denied_missing_receipt',
        approvalReceiptId,
        receiptDigest: tryDigestUnknownReceipt(input.cutoverApprovalReceipt),
        actor:
          hasReceiptObj &&
          typeof input.cutoverApprovalReceipt?.approvedBy === 'string' &&
          input.cutoverApprovalReceipt.approvedBy.trim().length > 0
            ? input.cutoverApprovalReceipt.approvedBy.trim()
            : 'unknown',
        reason: error instanceof Error ? error.message : String(error),
        nowMs,
      });
      throw error;
    }

    return this.store.cutoverToPlane1(input.jobId, verified, input.reason, nowMs);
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
   * Atomically acquires the exclusive lease + idempotency lock, maintains an
   * automatic renewal heartbeat for the handler's lifetime (with leak-free
   * cleanup), and guards side-effect commits with live `fencingToken` checks.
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
      isHolderAlive: this.resolveHolderAlive,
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
        ...(acquired.reason ? { reason: acquired.reason } : {}),
      };
    }

    const localRunKey = `${input.jobId}::${acquired.runId}`;
    this.localActiveRuns.set(localRunKey, {
      jobId: input.jobId,
      holderId: input.holderId,
      activeRunId: acquired.runId,
      fencingToken: acquired.fencingToken,
    });

    const abortController = new AbortController();
    let currentLeaseExpiresAtMs = acquired.leaseExpiresAtMs;
    let renewalCount = 0;
    let heartbeatStopped = false;
    let heartbeatTimer: TimerHandle | null = null;
    let inflightRenew: Promise<void> | null = null;

    const autoRenewEnabled = input.autoRenew ?? true;
    const renewIntervalMs = Math.max(
      25,
      input.renewIntervalMs ??
        Math.min(Math.floor(leaseTtlMs / 3), Math.max(25, leaseTtlMs - 25)),
    );

    const scheduleHeartbeat = (): void => {
      if (!autoRenewEnabled || heartbeatStopped) {
        return;
      }
      heartbeatTimer = this.clock.setTimeout(() => {
        heartbeatTimer = null;
        if (heartbeatStopped) {
          return;
        }
        inflightRenew = this.store
          .renewLease({
            jobId: input.jobId,
            holderId: input.holderId,
            fencingToken: acquired.fencingToken,
            leaseTtlMs,
            nowMs: this.clock.now(),
          })
          .then((res) => {
            if (res.renewed && res.leaseExpiresAtMs !== null) {
              currentLeaseExpiresAtMs = res.leaseExpiresAtMs;
              renewalCount += 1;
              if (!heartbeatStopped) {
                scheduleHeartbeat();
              }
            } else {
              abortController.abort(
                new FencingTokenLostError(
                  input.jobId,
                  acquired.fencingToken,
                  'lease renewal rejected (lease expired or fencing token lost)',
                ),
              );
            }
          })
          .catch(() => {
            if (!heartbeatStopped) {
              scheduleHeartbeat();
            }
          })
          .finally(() => {
            inflightRenew = null;
          });
      }, renewIntervalMs);
      heartbeatTimer.unref?.();
    };

    const stopHeartbeat = async (): Promise<void> => {
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        this.clock.clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (inflightRenew !== null) {
        await inflightRenew;
      }
    };

    scheduleHeartbeat();

    const isFencingTokenCurrent = async (): Promise<boolean> => {
      if (abortController.signal.aborted) {
        return false;
      }
      return this.store.isFencingTokenCurrent(
        input.jobId,
        acquired.fencingToken,
        this.clock.now(),
        input.holderId,
      );
    };

    const assertFencingTokenValid = async (): Promise<void> => {
      const valid = await isFencingTokenCurrent();
      if (!valid) {
        const err = new FencingTokenLostError(
          input.jobId,
          acquired.fencingToken,
          'lease expired or fencing token superseded before commit',
        );
        if (!abortController.signal.aborted) {
          abortController.abort(err);
        }
        throw err;
      }
    };

    const ctx: LeaseExecutionContext = {
      plane: PLANE1,
      jobId: input.jobId,
      runId: acquired.runId,
      fencingToken: acquired.fencingToken,
      holderId: input.holderId,
      idempotencyKey: input.idempotencyKey,
      leaseExpiresAtMs: acquired.leaseExpiresAtMs,
      signal: abortController.signal,
      getLeaseExpiresAtMs: () => currentLeaseExpiresAtMs,
      getRenewalCount: () => renewalCount,
      isFencingTokenCurrent,
      assertFencingTokenValid,
      commitSideEffect: async <T>(effect: () => Promise<T> | T): Promise<T> => {
        await assertFencingTokenValid();
        return effect();
      },
    };

    try {
      const result = await input.handler(ctx);
      await stopHeartbeat();

      // Verify fencing token & active lease are still valid before committing 'succeeded'
      const stillValid = await isFencingTokenCurrent();
      if (!stillValid) {
        const lostErr = new FencingTokenLostError(
          input.jobId,
          acquired.fencingToken,
          'lease expired or fencing token superseded before run completion',
        );
        abortController.abort(lostErr);
        await this.store.completeRunAndReleaseLease({
          jobId: input.jobId,
          runId: acquired.runId,
          holderId: input.holderId,
          fencingToken: acquired.fencingToken,
          status: 'failed',
          errorMessage: lostErr.message,
          nowMs: this.clock.now(),
        });
        return {
          executed: true,
          outcome: 'failed',
          plane: PLANE1,
          runId: acquired.runId,
          fencingToken: acquired.fencingToken,
          renewalCount,
          error: lostErr,
        };
      }

      const completion = await this.store.completeRunAndReleaseLease({
        jobId: input.jobId,
        runId: acquired.runId,
        holderId: input.holderId,
        fencingToken: acquired.fencingToken,
        status: 'succeeded',
        errorMessage: null,
        nowMs: this.clock.now(),
      });
      if (!completion.committed) {
        const lostErr = new FencingTokenLostError(
          input.jobId,
          acquired.fencingToken,
          'completion commit rejected because the lease expired or ownership changed',
        );
        abortController.abort(lostErr);
        return {
          executed: true,
          outcome: 'failed',
          plane: PLANE1,
          runId: acquired.runId,
          fencingToken: acquired.fencingToken,
          renewalCount,
          error: lostErr,
        };
      }

      return {
        executed: true,
        outcome: 'succeeded',
        plane: PLANE1,
        runId: acquired.runId,
        fencingToken: acquired.fencingToken,
        renewalCount,
        recoveredFromRunId: acquired.recoveredFromRunId,
        result,
      };
    } catch (error: unknown) {
      await stopHeartbeat();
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
        renewalCount,
        error,
      };
    } finally {
      await stopHeartbeat();
      this.localActiveRuns.delete(localRunKey);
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
