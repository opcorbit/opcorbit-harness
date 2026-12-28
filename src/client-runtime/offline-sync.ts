import { SseEventFrameSchema, type SseEventFrame } from '@contracts/http-sse';
import { defaultScopedCache, type ScopedCacheStore } from './scoped-cache';
import { SseCursorTracker } from './sse-client';

/**
 * Role X2 · Weak-Network & Offline Resilience Controller (`US-046`, `US-047`, `US-069`, `F02`):
 * - Deduplicates replayed SSE frames and rejects late frames with older resource versions
 * - Detects sequence gaps (`gapDetected -> fullSnapshotReload`) via authoritative snapshot loader
 * - Prevents duplicate action creation while a prior `operationId` is pending/unknown
 *   (even when a caller generates a fresh `idempotencyKey` for the same resource/intent)
 * - Rejects parameter mutation on an in-flight/recorded `operationId`
 * - HARD-BLOCKS offline approvals (zero fake local receipts, zero silent auto-submit on reconnect)
 * - Instant screen-clear + ScopedCacheStore wipe on identity switch or revocation
 */

export type NetworkConnectivityState = 'online' | 'offline' | 'host_unreachable';

export interface ActiveIdentityScope {
  tenantId: string;
  actorId: string;
  sessionId: string;
  deviceId: string;
}

export interface PendingOperationRecord {
  operationId: string;
  idempotencyKey: string;
  resourceId: string;
  intent: string;
  paramsHash: string;
  ifMatchVersion: number;
  status: 'pending' | 'unknown_pending_reconcile';
  reservedCents: number;
  createdAt: string;
}

export interface ReconciledOperationReceipt {
  operationId: string;
  status: 'committed' | 'still_pending_unknown' | 'rejected' | 'not_found';
  committedVersion?: number;
  decisionId?: string;
  reservedCentsPreserved?: number;
}

export interface AuthoritativeSnapshotReloadResult {
  seq: number;
  cursor: string;
  resourceVersions: Record<string, number>;
  policyEpoch: number;
  controlEpoch: number;
  revoked?: boolean;
}

export type OfflineSseProcessOutcome =
  | {
      kind: 'applied';
      frame: SseEventFrame;
      gapDetected: false;
      fullSnapshotReloaded: false;
    }
  | {
      kind: 'deduplicated_or_late';
      reason: 'duplicate_or_stale_seq' | 'stale_resource_version';
      seq: number;
      resourceId: string;
      gapDetected: false;
      fullSnapshotReloaded: false;
    }
  | {
      kind: 'gap_reloaded_snapshot';
      gapDetected: true;
      fullSnapshotReloaded: true;
      expectedSeq: number;
      receivedSeq: number;
      syncedSeq: number;
      syncedCursor: string;
    }
  | {
      kind: 'revoked_screen_cleared';
      reason: 'sse_session_revoked' | 'snapshot_revoked';
      clearScreen: true;
    };

export interface SubmitClientActionInput {
  operationId: string;
  idempotencyKey: string;
  resourceId: string;
  intent: string;
  paramsHash: string;
  ifMatchVersion: number;
  isApprovalAction?: boolean;
  reservedCents?: number;
  now?: Date;
}

export type SubmitClientActionOutcome =
  | {
      allowed: true;
      status: 'registered_pending';
      operation: PendingOperationRecord;
      fakeLocalReceiptIssued: false;
    }
  | {
      allowed: false;
      code:
        | 'OFFLINE_APPROVAL_HARD_BLOCKED'
        | 'OFFLINE_MUTATION_BLOCKED'
        | 'HOST_UNREACHABLE_BLOCKED'
        | 'PRIOR_OPERATION_PENDING'
        | 'IDEMPOTENT_REPLAY_ALREADY_PENDING'
        | 'PARAMS_MUTATION_REJECTED';
      message: string;
      blockingOperationId: string | null;
      fakeLocalReceiptIssued: false;
      queuedForAutoSubmit: false;
    };

export interface ScreenClearEvent {
  reason: string;
  clearedAt: string;
  generation: number;
}

type ScreenClearListener = (event: ScreenClearEvent) => void;

export class OfflineSyncController {
  private networkState: NetworkConnectivityState = 'online';
  private identity: ActiveIdentityScope;
  private readonly cacheStore: ScopedCacheStore;
  private readonly sseTracker: SseCursorTracker;
  private readonly appliedResourceVersions = new Map<string, number>();
  private readonly pendingByOperationId = new Map<
    string,
    PendingOperationRecord
  >();
  private readonly pendingByResourceIntent = new Map<string, string>();
  private readonly committedDecisions = new Map<
    string,
    { decisionId: string; committedVersion: number }
  >();
  private readonly screenClearListeners = new Set<ScreenClearListener>();
  private screenClearCount = 0;
  private fullSnapshotReloadCount = 0;
  private snapshotLoader:
    | (() => Promise<AuthoritativeSnapshotReloadResult>)
    | null;

  constructor(options: {
    identity: ActiveIdentityScope;
    cacheStore?: ScopedCacheStore;
    snapshotLoader?: () => Promise<AuthoritativeSnapshotReloadResult>;
  }) {
    this.identity = { ...options.identity };
    this.cacheStore = options.cacheStore ?? defaultScopedCache;
    this.sseTracker = new SseCursorTracker(this.cacheStore);
    this.snapshotLoader = options.snapshotLoader ?? null;
  }

  setSnapshotLoader(
    loader: () => Promise<AuthoritativeSnapshotReloadResult>,
  ): void {
    this.snapshotLoader = loader;
  }

  subscribeScreenClear(listener: ScreenClearListener): () => void {
    this.screenClearListeners.add(listener);
    return () => {
      this.screenClearListeners.delete(listener);
    };
  }

  setNetworkState(next: NetworkConnectivityState): void {
    this.networkState = next;
    // When disconnecting while operations are in-flight, mark them unknown_pending_reconcile
    // so reconnect MUST query original operationId receipts before creating new actions.
    if (next !== 'online') {
      for (const [opId, record] of this.pendingByOperationId.entries()) {
        if (record.status === 'pending') {
          this.pendingByOperationId.set(opId, {
            ...record,
            status: 'unknown_pending_reconcile',
          });
        }
      }
    }
  }

  get currentNetworkState(): NetworkConnectivityState {
    return this.networkState;
  }

  get currentIdentity(): ActiveIdentityScope {
    return { ...this.identity };
  }

  get currentSseSeq(): number {
    return this.sseTracker.currentSeq;
  }

  get totalScreenClears(): number {
    return this.screenClearCount;
  }

  get totalFullSnapshotReloads(): number {
    return this.fullSnapshotReloadCount;
  }

  listPendingOperations(): PendingOperationRecord[] {
    return Array.from(this.pendingByOperationId.values());
  }

  getAppliedResourceVersion(resourceId: string): number | undefined {
    return this.appliedResourceVersions.get(resourceId);
  }

  private resourceIntentKey(resourceId: string, intent: string): string {
    return `${resourceId}::${intent}`;
  }

  /**
   * Immediately clears all client caches, SSE cursors, pending UI state,
   * and notifies screen-clear listeners.
   */
  clearScreenAndWipeCache(reason: string, now: Date = new Date()): ScreenClearEvent {
    this.cacheStore.clearAllOnRevocation();
    this.sseTracker.reset();
    this.appliedResourceVersions.clear();
    this.pendingByOperationId.clear();
    this.pendingByResourceIntent.clear();
    this.committedDecisions.clear();
    this.screenClearCount += 1;

    const event: ScreenClearEvent = {
      reason,
      clearedAt: now.toISOString(),
      generation: this.cacheStore.generation,
    };
    for (const listener of this.screenClearListeners) {
      listener(event);
    }
    return event;
  }

  /**
   * Switching actor, tenant, or session triggers an immediate cache wipe and
   * screen clear before activating the new identity scope (US-069, F02, F06).
   */
  switchIdentity(
    nextIdentity: ActiveIdentityScope,
    now: Date = new Date(),
  ): { cleared: boolean; event: ScreenClearEvent | null } {
    const changed =
      nextIdentity.tenantId !== this.identity.tenantId ||
      nextIdentity.actorId !== this.identity.actorId ||
      nextIdentity.sessionId !== this.identity.sessionId;

    if (!changed) {
      return { cleared: false, event: null };
    }

    const event = this.clearScreenAndWipeCache(
      `identity_switch:${this.identity.actorId}->${nextIdentity.actorId}`,
      now,
    );
    this.identity = { ...nextIdentity };
    return { cleared: true, event };
  }

  /**
   * Handles explicit revocation / device-unbind signal from server or control-plane.
   */
  handleRevocation(
    reason = 'session_or_device_revoked',
    now: Date = new Date(),
  ): ScreenClearEvent {
    return this.clearScreenAndWipeCache(reason, now);
  }

  /**
   * Processes an incoming SSE frame:
   * 1. Validates against SseEventFrameSchema.
   * 2. Immediately clears screen & cache on `session.revoked`.
   * 3. Deduplicates replayed/stale sequence numbers.
   * 4. Rejects late frames whose `resourceVersion` is older than the already-applied snapshot version.
   * 5. On sequence gap (`receivedSeq > lastSeq + 1`), triggers `fullSnapshotReload`!
   */
  async processSseFrame(rawEvent: unknown): Promise<OfflineSseProcessOutcome> {
    const parsedFrame = SseEventFrameSchema.parse(rawEvent);

    // Reject cross-tenant frame injection by wiping and treating as unauthorized boundary breach
    if (parsedFrame.tenantId !== this.identity.tenantId) {
      this.clearScreenAndWipeCache('cross_tenant_sse_frame_detected');
      return {
        kind: 'revoked_screen_cleared',
        reason: 'sse_session_revoked',
        clearScreen: true,
      };
    }

    const outcome = this.sseTracker.ingestRaw(parsedFrame);

    if (outcome.action === 'revoked_cleared_screen') {
      this.clearScreenAndWipeCache('sse_session_revoked');
      return {
        kind: 'revoked_screen_cleared',
        reason: 'sse_session_revoked',
        clearScreen: true,
      };
    }

    if (outcome.action === 'ignored_duplicate_or_stale') {
      return {
        kind: 'deduplicated_or_late',
        reason: 'duplicate_or_stale_seq',
        seq: outcome.seq,
        resourceId: parsedFrame.resourceId,
        gapDetected: false,
        fullSnapshotReloaded: false,
      };
    }

    if (outcome.action === 'gap_requires_snapshot_resync') {
      if (!this.snapshotLoader) {
        throw new Error(
          `SSE sequence gap detected (expected ${outcome.expectedSeq}, received ${outcome.receivedSeq}) but no fullSnapshotReload loader is configured`,
        );
      }

      const snapshot = await this.snapshotLoader();
      this.fullSnapshotReloadCount += 1;

      if (snapshot.revoked) {
        this.clearScreenAndWipeCache('snapshot_revoked');
        return {
          kind: 'revoked_screen_cleared',
          reason: 'snapshot_revoked',
          clearScreen: true,
        };
      }

      for (const [resId, ver] of Object.entries(snapshot.resourceVersions)) {
        const existing = this.appliedResourceVersions.get(resId) ?? 0;
        this.appliedResourceVersions.set(resId, Math.max(existing, ver));
      }
      this.sseTracker.syncAfterSnapshot(snapshot.seq, snapshot.cursor);

      return {
        kind: 'gap_reloaded_snapshot',
        gapDetected: true,
        fullSnapshotReloaded: true,
        expectedSeq: outcome.expectedSeq,
        receivedSeq: outcome.receivedSeq,
        syncedSeq: snapshot.seq,
        syncedCursor: snapshot.cursor,
      };
    }

    // Check late resource version protection (even if seq advanced, never regress resource version)
    const currentResVersion =
      this.appliedResourceVersions.get(outcome.frame.resourceId) ?? 0;
    if (outcome.frame.resourceVersion < currentResVersion) {
      return {
        kind: 'deduplicated_or_late',
        reason: 'stale_resource_version',
        seq: outcome.frame.seq,
        resourceId: outcome.frame.resourceId,
        gapDetected: false,
        fullSnapshotReloaded: false,
      };
    }

    this.appliedResourceVersions.set(
      outcome.frame.resourceId,
      outcome.frame.resourceVersion,
    );
    return {
      kind: 'applied',
      frame: outcome.frame,
      gapDetected: false,
      fullSnapshotReloaded: false,
    };
  }

  /**
   * Gates every client mutation / approval attempt:
   * - Offline approval -> HARD-BLOCKED (zero fake local receipts, zero auto-submit queue)
   * - Host unreachable -> HARD-BLOCKED (US-047)
   * - Same operationId with mutated paramsHash -> PARAMS_MUTATION_REJECTED
   * - Same operationId already pending -> IDEMPOTENT_REPLAY_ALREADY_PENDING
   * - Any prior pending/unknown operationId on the same (resourceId, intent) ->
   *   PRIOR_OPERATION_PENDING (even if caller minted a brand-new idempotencyKey!)
   */
  beginAction(input: SubmitClientActionInput): SubmitClientActionOutcome {
    const now = input.now ?? new Date();

    if (this.networkState === 'offline') {
      return {
        allowed: false,
        code: input.isApprovalAction
          ? 'OFFLINE_APPROVAL_HARD_BLOCKED'
          : 'OFFLINE_MUTATION_BLOCKED',
        message: input.isApprovalAction
          ? '断网状态下严禁批准或生成本地假回执，恢复联网后请先重读最新状态再重新确认。'
          : '当前处于离线状态，已阻止提交且不会静默排队自动补交。',
        blockingOperationId: null,
        fakeLocalReceiptIssued: false,
        queuedForAutoSubmit: false,
      };
    }

    if (this.networkState === 'host_unreachable') {
      return {
        allowed: false,
        code: 'HOST_UNREACHABLE_BLOCKED',
        message: '主机休眠或服务不可达，禁止提交或自动切换执行通道。',
        blockingOperationId: null,
        fakeLocalReceiptIssued: false,
        queuedForAutoSubmit: false,
      };
    }

    const existingSameOp = this.pendingByOperationId.get(input.operationId);
    if (existingSameOp) {
      if (existingSameOp.paramsHash !== input.paramsHash) {
        return {
          allowed: false,
          code: 'PARAMS_MUTATION_REJECTED',
          message: `Operation "${input.operationId}" cannot be retried with modified parameters`,
          blockingOperationId: existingSameOp.operationId,
          fakeLocalReceiptIssued: false,
          queuedForAutoSubmit: false,
        };
      }
      return {
        allowed: false,
        code: 'IDEMPOTENT_REPLAY_ALREADY_PENDING',
        message: `Operation "${input.operationId}" is already pending reconciliation`,
        blockingOperationId: existingSameOp.operationId,
        fakeLocalReceiptIssued: false,
        queuedForAutoSubmit: false,
      };
    }

    const riKey = this.resourceIntentKey(input.resourceId, input.intent);
    const blockingOpId = this.pendingByResourceIntent.get(riKey);
    if (blockingOpId) {
      return {
        allowed: false,
        code: 'PRIOR_OPERATION_PENDING',
        message: `Cannot create duplicate action for ${input.resourceId} (${input.intent}) while prior operationId "${blockingOpId}" is still pending/unknown`,
        blockingOperationId: blockingOpId,
        fakeLocalReceiptIssued: false,
        queuedForAutoSubmit: false,
      };
    }

    const record: PendingOperationRecord = {
      operationId: input.operationId,
      idempotencyKey: input.idempotencyKey,
      resourceId: input.resourceId,
      intent: input.intent,
      paramsHash: input.paramsHash,
      ifMatchVersion: input.ifMatchVersion,
      status: 'pending',
      reservedCents: input.reservedCents ?? 0,
      createdAt: now.toISOString(),
    };

    this.pendingByOperationId.set(record.operationId, record);
    this.pendingByResourceIntent.set(riKey, record.operationId);

    return {
      allowed: true,
      status: 'registered_pending',
      operation: record,
      fakeLocalReceiptIssued: false,
    };
  }

  /**
   * Reconciles pending/unknown operations after network recovery by querying
   * original operationId receipts from the server (US-046):
   * - `committed`: converges to single decision, clears pending lock, updates resource version.
   * - `still_pending_unknown`: keeps lock active & preserves unknown reservation cents.
   * - `rejected` / `not_found`: releases pending lock only after explicit server confirmation.
   */
  async reconcilePendingOperations(
    queryReceipt: (operationId: string) => Promise<ReconciledOperationReceipt>,
  ): Promise<{
    committed: ReconciledOperationReceipt[];
    stillPendingUnknown: PendingOperationRecord[];
    clearedRejectedOrNotFound: string[];
  }> {
    const committed: ReconciledOperationReceipt[] = [];
    const stillPendingUnknown: PendingOperationRecord[] = [];
    const clearedRejectedOrNotFound: string[] = [];

    for (const record of Array.from(this.pendingByOperationId.values())) {
      const receipt = await queryReceipt(record.operationId);
      const riKey = this.resourceIntentKey(record.resourceId, record.intent);

      if (receipt.status === 'committed') {
        this.pendingByOperationId.delete(record.operationId);
        this.pendingByResourceIntent.delete(riKey);
        const committedVersion =
          receipt.committedVersion ?? record.ifMatchVersion + 1;
        const prevVersion =
          this.appliedResourceVersions.get(record.resourceId) ?? 0;
        this.appliedResourceVersions.set(
          record.resourceId,
          Math.max(prevVersion, committedVersion),
        );
        if (receipt.decisionId) {
          this.committedDecisions.set(record.operationId, {
            decisionId: receipt.decisionId,
            committedVersion,
          });
        }
        committed.push(receipt);
      } else if (receipt.status === 'still_pending_unknown') {
        const updated: PendingOperationRecord = {
          ...record,
          status: 'unknown_pending_reconcile',
          reservedCents:
            receipt.reservedCentsPreserved ?? record.reservedCents,
        };
        this.pendingByOperationId.set(record.operationId, updated);
        stillPendingUnknown.push(updated);
      } else {
        this.pendingByOperationId.delete(record.operationId);
        this.pendingByResourceIntent.delete(riKey);
        clearedRejectedOrNotFound.push(record.operationId);
      }
    }

    return { committed, stillPendingUnknown, clearedRejectedOrNotFound };
  }

  getCommittedDecision(
    operationId: string,
  ): { decisionId: string; committedVersion: number } | undefined {
    return this.committedDecisions.get(operationId);
  }
}
