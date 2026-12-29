import { createHash, randomUUID } from 'node:crypto';
import {
  ExtendedLifecycleOptRecordSchema,
  type ExtendedLifecycleOptRecord,
} from '@contracts/extended-w3';

export class CrossToolReconcileError extends Error {
  readonly code:
    | 'EXCHANGE_NOT_FOUND'
    | 'SYNTHETIC_ONLY_REQUIRED'
    | 'RESIGN_PRECONDITION_UNMET'
    | 'REPLY_GENERATION_NOT_ACTIVE'
    | 'REVOKED_BODY_READ_BLOCKED'
    | 'EXCHANGE_ALREADY_REVOKED'
    | 'OLD_CLIENT_NOT_STOPPED_TAKEOVER_BLOCKED'
    | 'INVALID_DIRECTION';
  readonly httpStatus: 403 | 404 | 409 | 422;

  constructor(
    code: CrossToolReconcileError['code'],
    message: string,
    httpStatus: 403 | 404 | 409 | 422 = 409,
  ) {
    super(message);
    this.name = 'CrossToolReconcileError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export type CrossToolDirection =
  | 'workbench_to_external'
  | 'external_to_workbench';

export type CrossToolExchangeStatus =
  | 'dispatched'
  | 'timeout_pending_verification'
  | 'resigned_active'
  | 'accepted_completed'
  | 'revoked';

export interface CrossToolAcceptedReply {
  replyId: string;
  generation: number;
  direction: CrossToolDirection;
  senderClientId: string;
  replyDigestSha256: string;
  /** Stored only while unrevoked; wiped immediately upon revocation! */
  bodyText: string | null;
  acceptedAt: string;
}

export interface CrossToolIsolatedReply {
  replyId: string;
  generation: number;
  direction: CrossToolDirection;
  senderClientId: string;
  replyDigestSha256: string;
  isolationReason:
    | 'stale_generation_late_reply'
    | 'expired_window_late_reply';
  status: 'isolated_pending_review';
  overwroteActiveDecision: false;
  observedAt: string;
}

export interface DeliveredScopeRecord {
  deliveredToClientId: string;
  deliveredAt: string | null;
  deliveredBodyDigestSha256: string;
  factualScopeSummary: string;
  deliveredBeforeRevocation: boolean;
}

export interface CrossToolExchangeRecord {
  dispatchId: string;
  tenantId: string;
  projectId: string;
  correlationId: string;
  direction: CrossToolDirection;
  sourceClientId: string;
  targetClientId: string;
  activeOwnerClientId: string;
  syntheticOnly: true;
  activeGeneration: number;
  supersededGenerations: number[];
  sourceVersion: number;
  expiresAt: string;
  status: CrossToolExchangeStatus;
  /** Original payload body — wiped to null upon revocation so body is unreadable! */
  payloadBody: string | null;
  payloadDigestSha256: string;
  /** Active accepted reply for the current generation (accepted strictly once!). */
  acceptedReply: CrossToolAcceptedReply | null;
  acceptedCount: number;
  duplicateIgnoredCount: number;
  seenReplyKeys: string[];
  isolatedLateReplies: CrossToolIsolatedReply[];
  /** Timeout & Re-sign verification tracking */
  timeoutObservedAt: string | null;
  resignHistory: Array<{
    fromGeneration: number;
    toGeneration: number;
    confirmedUnacceptedByTarget: true;
    ledgerReconciledCleared: true;
    resignedByActorId: string;
    newExpiresAt: string;
    resignedAt: string;
  }>;
  /** Revocation state + factual delivered scope */
  revoked: boolean;
  revokedAt: string | null;
  revokedByActorId: string | null;
  revocationReason: string | null;
  controlEpoch: number;
  bodyRedacted: boolean;
  deliveredScopeRecord: DeliveredScopeRecord;
  /** Old client stop & takeover gate */
  oldClientStoppedConfirmed: boolean;
  inFlightClearedConfirmed: boolean;
  oldClientStoppedAt: string | null;
  takeoverHistory: Array<{
    fromClientId: string;
    toClientId: string;
    generationAtTakeover: number;
    approvedByActorId: string;
    takenOverAt: string;
  }>;
  blockedTakeoverAttempts: Array<{
    requestingClientId: string;
    reason: string;
    attemptedAt: string;
  }>;
  lifecycleContract: ExtendedLifecycleOptRecord;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterCrossToolDispatchInput {
  tenantId: string;
  projectId: string;
  actorId: string;
  correlationId: string;
  direction: CrossToolDirection;
  sourceClientId: string;
  targetClientId: string;
  sourceVersion: number;
  payloadBody: string;
  expiresAt: string;
  deliveredAt?: string | null;
  factualScopeSummary?: string;
  syntheticOnly: true;
  now?: string;
}

export interface IngestCrossToolReplyInput {
  tenantId: string;
  dispatchId: string;
  replyId: string;
  generation: number;
  direction: CrossToolDirection;
  senderClientId: string;
  replyBody: string;
  observedAt?: string;
}

export interface IngestCrossToolReplyResult {
  outcome:
    | 'accepted_once'
    | 'duplicate_ignored'
    | 'stale_late_reply_isolated'
    | 'expired_reply_isolated_pending_review'
    | 'rejected_revoked';
  acceptedCount: number;
  duplicateIgnoredCount: number;
  isolatedLateReplyCount: number;
  overwroteActiveDecision: boolean;
  exchange: CrossToolExchangeRecord;
  version: number;
}

export interface ReadExchangeBodyResult {
  dispatchId: string;
  bodyAccessible: true;
  payloadBody: string | null;
  acceptedReplyBody: string | null;
  deliveredScopeRecord: DeliveredScopeRecord;
}

/**
 * US-154 (L2): 4-Way Bidirectional Cross-Tool Exception Reconciliation Engine.
 * Handles BOTH directions (`workbench_to_external` and `external_to_workbench`) across:
 * 1. Timeout -> stays `timeout_pending_verification`; re-sign hard-blocked until
 *    `confirmedUnacceptedByTarget && ledgerReconciledCleared`.
 * 2. Duplicate reply -> within active window, accepted strictly ONCE (`acceptedCount === 1`).
 * 3. Out-of-order / stale late reply -> isolated in `isolatedLateReplies` (`isolated_pending_review`),
 *    NEVER adopted or overwriting the active generation's decision.
 * 4. Revocation -> wipes readable body, hard-blocks body reads (`REVOKED_BODY_READ_BLOCKED`),
 *    preserves factual `deliveredScopeRecord`, and rejects subsequent replies.
 * 5. Old client takeover guard -> hard-blocks takeover if old client is not stopped & in-flight cleared.
 */
export class CrossToolReconcile154Engine {
  private readonly exchanges = new Map<string, CrossToolExchangeRecord>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  private requireExchange(
    tenantId: string,
    dispatchId: string,
  ): CrossToolExchangeRecord {
    const rec = this.exchanges.get(dispatchId);
    if (!rec || rec.tenantId !== tenantId) {
      throw new CrossToolReconcileError(
        'EXCHANGE_NOT_FOUND',
        'Cross-tool exchange not found',
        404,
      );
    }
    return rec;
  }

  registerDispatch(
    input: RegisterCrossToolDispatchInput,
  ): { exchange: CrossToolExchangeRecord; version: number } {
    if (input.syntheticOnly !== true) {
      throw new CrossToolReconcileError(
        'SYNTHETIC_ONLY_REQUIRED',
        'US-154 reconciliation requires syntheticOnly=true (simulated receipts only)',
        422,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const dispatchId = `ctd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const payloadDigestSha256 = sha256Hex(input.payloadBody);

    const lifecycleContract = ExtendedLifecycleOptRecordSchema.parse({
      recordId: `l2_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: input.tenantId,
      usId: 'US-154',
      category: 'l2_lifecycle',
      explicitOptIn: true,
      nonDestructive: true,
      auditSummary: `跨工具交换已登记 (${input.direction})：${input.sourceClientId} -> ${input.targetClientId}，代次 v1`,
      recordedAt: now,
    });

    const deliveredBeforeRevocation = input.deliveredAt !== null && input.deliveredAt !== undefined;

    const exchange: CrossToolExchangeRecord = {
      dispatchId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      correlationId: input.correlationId,
      direction: input.direction,
      sourceClientId: input.sourceClientId,
      targetClientId: input.targetClientId,
      activeOwnerClientId: input.sourceClientId,
      syntheticOnly: true,
      activeGeneration: 1,
      supersededGenerations: [],
      sourceVersion: input.sourceVersion,
      expiresAt: input.expiresAt,
      status: 'dispatched',
      payloadBody: input.payloadBody,
      payloadDigestSha256,
      acceptedReply: null,
      acceptedCount: 0,
      duplicateIgnoredCount: 0,
      seenReplyKeys: [],
      isolatedLateReplies: [],
      timeoutObservedAt: null,
      resignHistory: [],
      revoked: false,
      revokedAt: null,
      revokedByActorId: null,
      revocationReason: null,
      controlEpoch: 1,
      bodyRedacted: false,
      deliveredScopeRecord: {
        deliveredToClientId: input.targetClientId,
        deliveredAt: input.deliveredAt ?? null,
        deliveredBodyDigestSha256: payloadDigestSha256,
        factualScopeSummary:
          input.factualScopeSummary ??
          (deliveredBeforeRevocation
            ? `已送达 ${input.targetClientId}（摘要 ${payloadDigestSha256.slice(0, 12)}）`
            : `尚未确认送达 ${input.targetClientId}`),
        deliveredBeforeRevocation,
      },
      oldClientStoppedConfirmed: false,
      inFlightClearedConfirmed: false,
      oldClientStoppedAt: null,
      takeoverHistory: [],
      blockedTakeoverAttempts: [],
      lifecycleContract,
      createdAt: now,
      updatedAt: now,
    };

    this.exchanges.set(dispatchId, exchange);
    const version = this.bumpTenantVersion(input.tenantId);
    return { exchange: structuredClone(exchange), version };
  }

  /**
   * Exception 1a: Record the timeout once the active window closes.
   */
  markTimeoutPendingCheck(params: {
    tenantId: string;
    dispatchId: string;
    observedAt?: string;
  }): { exchange: CrossToolExchangeRecord; version: number } {
    const exchange = this.requireExchange(params.tenantId, params.dispatchId);
    if (exchange.revoked) {
      throw new CrossToolReconcileError(
        'EXCHANGE_ALREADY_REVOKED',
        'Cannot mark timeout on an already revoked cross-tool exchange',
        409,
      );
    }
    const now = params.observedAt ?? new Date().toISOString();
    const activeWindowExpired = Date.parse(now) > Date.parse(exchange.expiresAt);
    if (
      exchange.status === 'accepted_completed' ||
      exchange.status === 'timeout_pending_verification' ||
      !activeWindowExpired
    ) {
      return {
        exchange: structuredClone(exchange),
        version: this.getTenantVersion(params.tenantId),
      };
    }

    exchange.status = 'timeout_pending_verification';
    exchange.timeoutObservedAt = now;
    exchange.updatedAt = now;
    const version = this.bumpTenantVersion(params.tenantId);
    return { exchange: structuredClone(exchange), version };
  }

  /**
   * Exception 1b: Re-sign consumes a pending timeout after both confirmations.
   */
  resignAfterTimeout(params: {
    tenantId: string;
    dispatchId: string;
    actorId: string;
    confirmedUnacceptedByTarget: boolean;
    ledgerReconciledCleared: boolean;
    newExpiresAt: string;
    now?: string;
  }): { exchange: CrossToolExchangeRecord; version: number } {
    const exchange = this.requireExchange(params.tenantId, params.dispatchId);
    if (exchange.revoked) {
      throw new CrossToolReconcileError(
        'EXCHANGE_ALREADY_REVOKED',
        'Cannot re-sign a revoked cross-tool exchange',
        409,
      );
    }
    if (
      exchange.status !== 'timeout_pending_verification' ||
      !params.confirmedUnacceptedByTarget ||
      !params.ledgerReconciledCleared
    ) {
      throw new CrossToolReconcileError(
        'RESIGN_PRECONDITION_UNMET',
        'Re-sign requires a pending timeout and both confirmations: target non-acceptance and cleared ledger reconciliation',
        409,
      );
    }

    const now = params.now ?? new Date().toISOString();
    const prevGen = exchange.activeGeneration;
    const nextGen = prevGen + 1;

    exchange.supersededGenerations.push(prevGen);
    exchange.activeGeneration = nextGen;
    exchange.expiresAt = params.newExpiresAt;
    exchange.status = 'resigned_active';
    exchange.resignHistory.push({
      fromGeneration: prevGen,
      toGeneration: nextGen,
      confirmedUnacceptedByTarget: true,
      ledgerReconciledCleared: true,
      resignedByActorId: params.actorId,
      newExpiresAt: params.newExpiresAt,
      resignedAt: now,
    });
    exchange.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { exchange: structuredClone(exchange), version };
  }

  /**
   * Exceptions 2, 3 & 4 (Reply Ingestion — BOTH directions):
   * - Revoked exchange -> `rejected_revoked`
   * - Stale generation reply (even if it arrives BEFORE the new generation replies!) ->
   *   `stale_late_reply_isolated` (isolated into `isolatedLateReplies`, never overwrites active decision)
   * - Expired reply (`observedAt > expiresAt`) -> `expired_reply_isolated_pending_review`
   * - Duplicate reply (same replyId, same digest, or active generation already accepted) ->
   *   `duplicate_ignored` (acceptedCount stays strictly 1)
   * - Valid active generation first reply -> `accepted_once`
   */
  ingestReply(input: IngestCrossToolReplyInput): IngestCrossToolReplyResult {
    const exchange = this.requireExchange(input.tenantId, input.dispatchId);
    const observedAt = input.observedAt ?? new Date().toISOString();
    const replyDigestSha256 = sha256Hex(input.replyBody);

    if (exchange.revoked) {
      return this.finishReplyIngestion(exchange, 'rejected_revoked', observedAt);
    }

    // 1. Out-of-order / stale generation late reply -> ISOLATE!
    // Even when a stale generation's late reply arrives BEFORE the new generation replies,
    // it MUST be isolated and NEVER accepted or allowed to overwrite the active decision.
    if (
      input.generation < exchange.activeGeneration ||
      exchange.supersededGenerations.includes(input.generation)
    ) {
      exchange.isolatedLateReplies.push({
        replyId: input.replyId,
        generation: input.generation,
        direction: input.direction,
        senderClientId: input.senderClientId,
        replyDigestSha256,
        isolationReason: 'stale_generation_late_reply',
        status: 'isolated_pending_review',
        overwroteActiveDecision: false,
        observedAt,
      });
      return this.finishReplyIngestion(exchange, 'stale_late_reply_isolated', observedAt);
    }

    // 2. Duplicate check within active generation (before expiry check so retries of an already-accepted reply stay deduplicated)
    const replyKey = `${input.generation}:${input.replyId}:${replyDigestSha256}`;
    const activeGenerationAlreadyHasDecision =
      input.generation === exchange.activeGeneration &&
      exchange.acceptedReply !== null;

    if (
      exchange.seenReplyKeys.includes(replyKey) ||
      activeGenerationAlreadyHasDecision
    ) {
      exchange.duplicateIgnoredCount += 1;
      return this.finishReplyIngestion(exchange, 'duplicate_ignored', observedAt);
    }

    // 3. Expired reply past valid window -> ISOLATE pending review, NEVER overwrite!
    if (Date.parse(observedAt) > Date.parse(exchange.expiresAt)) {
      exchange.isolatedLateReplies.push({
        replyId: input.replyId,
        generation: input.generation,
        direction: input.direction,
        senderClientId: input.senderClientId,
        replyDigestSha256,
        isolationReason: 'expired_window_late_reply',
        status: 'isolated_pending_review',
        overwroteActiveDecision: false,
        observedAt,
      });
      return this.finishReplyIngestion(exchange, 'expired_reply_isolated_pending_review', observedAt);
    }

    if (input.generation !== exchange.activeGeneration) {
      throw new CrossToolReconcileError(
        'REPLY_GENERATION_NOT_ACTIVE',
        'Cannot accept a reply from a generation that has not been issued',
        409,
      );
    }

    // 4. Valid active-generation first arrival -> accept strictly ONCE!
    exchange.seenReplyKeys.push(replyKey);
    exchange.acceptedReply = {
      replyId: input.replyId,
      generation: input.generation,
      direction: input.direction,
      senderClientId: input.senderClientId,
      replyDigestSha256,
      bodyText: input.replyBody,
      acceptedAt: observedAt,
    };
    exchange.acceptedCount += 1;
    exchange.status = 'accepted_completed';
    return this.finishReplyIngestion(exchange, 'accepted_once', observedAt);
  }

  private finishReplyIngestion(
    exchange: CrossToolExchangeRecord,
    outcome: IngestCrossToolReplyResult['outcome'],
    observedAt: string,
  ): IngestCrossToolReplyResult {
    exchange.updatedAt = observedAt;
    const version = this.bumpTenantVersion(exchange.tenantId);
    return {
      outcome,
      acceptedCount: exchange.acceptedCount,
      duplicateIgnoredCount: exchange.duplicateIgnoredCount,
      isolatedLateReplyCount: exchange.isolatedLateReplies.length,
      overwroteActiveDecision: false,
      exchange: structuredClone(exchange),
      version,
    };
  }

  /**
   * Exception 4a: Revoke exchange -> redacts readable body immediately, bumps controlEpoch,
   * while preserving factual `deliveredScopeRecord` ("已送达的范围据实记录").
   */
  revokeExchange(params: {
    tenantId: string;
    dispatchId: string;
    actorId: string;
    reason: string;
    deliveredScopeOverride?: string;
    now?: string;
  }): { exchange: CrossToolExchangeRecord; version: number } {
    const exchange = this.requireExchange(params.tenantId, params.dispatchId);
    const now = params.now ?? new Date().toISOString();

    exchange.revoked = true;
    exchange.revokedAt = now;
    exchange.revokedByActorId = params.actorId;
    exchange.revocationReason = params.reason;
    exchange.controlEpoch += 1;
    exchange.status = 'revoked';
    exchange.bodyRedacted = true;
    // Wipe readable body content from active record
    exchange.payloadBody = null;
    if (exchange.acceptedReply) {
      exchange.acceptedReply = {
        ...exchange.acceptedReply,
        bodyText: null,
      };
    }
    if (params.deliveredScopeOverride) {
      exchange.deliveredScopeRecord = {
        ...exchange.deliveredScopeRecord,
        factualScopeSummary: params.deliveredScopeOverride,
      };
    }
    exchange.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { exchange: structuredClone(exchange), version };
  }

  /**
   * Exception 4b: Reading body after revocation is HARD-BLOCKED (`REVOKED_BODY_READ_BLOCKED`).
   */
  readExchangeBody(
    tenantId: string,
    dispatchId: string,
  ): ReadExchangeBodyResult {
    const exchange = this.requireExchange(tenantId, dispatchId);
    if (exchange.revoked || exchange.bodyRedacted) {
      throw new CrossToolReconcileError(
        'REVOKED_BODY_READ_BLOCKED',
        `Body read hard-blocked after revocation (controlEpoch=${exchange.controlEpoch}); factual delivery scope: ${exchange.deliveredScopeRecord.factualScopeSummary}`,
        403,
      );
    }

    return {
      dispatchId: exchange.dispatchId,
      bodyAccessible: true,
      payloadBody: exchange.payloadBody,
      acceptedReplyBody: exchange.acceptedReply?.bodyText ?? null,
      deliveredScopeRecord: structuredClone(exchange.deliveredScopeRecord),
    };
  }

  /**
   * Takeover precondition: confirm old client stopped AND in-flight cleared.
   */
  confirmOldClientStopped(params: {
    tenantId: string;
    dispatchId: string;
    oldClientStoppedConfirmed: boolean;
    inFlightClearedConfirmed: boolean;
    now?: string;
  }): { exchange: CrossToolExchangeRecord; version: number } {
    const exchange = this.requireExchange(params.tenantId, params.dispatchId);
    const now = params.now ?? new Date().toISOString();
    exchange.oldClientStoppedConfirmed = params.oldClientStoppedConfirmed;
    exchange.inFlightClearedConfirmed = params.inFlightClearedConfirmed;
    exchange.oldClientStoppedAt =
      params.oldClientStoppedConfirmed && params.inFlightClearedConfirmed
        ? now
        : null;
    exchange.updatedAt = now;
    const version = this.bumpTenantVersion(params.tenantId);
    return { exchange: structuredClone(exchange), version };
  }

  /**
   * Old client takeover guard: HARD-BLOCKS takeover if old client is NOT confirmed stopped
   * and in-flight work is NOT confirmed cleared!
   */
  attemptClientTakeover(params: {
    tenantId: string;
    dispatchId: string;
    actorId: string;
    requestingClientId: string;
    now?: string;
  }): {
    allowed: true;
    newActiveOwnerClientId: string;
    generationAtTakeover: number;
    exchange: CrossToolExchangeRecord;
    version: number;
  } {
    const exchange = this.requireExchange(params.tenantId, params.dispatchId);
    const now = params.now ?? new Date().toISOString();

    if (exchange.revoked) {
      throw new CrossToolReconcileError(
        'EXCHANGE_ALREADY_REVOKED',
        'Cannot take over a revoked cross-tool exchange',
        409,
      );
    }

    if (
      !exchange.oldClientStoppedConfirmed ||
      !exchange.inFlightClearedConfirmed
    ) {
      const reason = `Client takeover hard-blocked: previous client "${exchange.activeOwnerClientId}" is not confirmed stopped or in-flight work is uncleared (oldClientStoppedConfirmed=${exchange.oldClientStoppedConfirmed}, inFlightClearedConfirmed=${exchange.inFlightClearedConfirmed})`;
      exchange.blockedTakeoverAttempts.push({
        requestingClientId: params.requestingClientId,
        reason,
        attemptedAt: now,
      });
      exchange.updatedAt = now;
      throw new CrossToolReconcileError(
        'OLD_CLIENT_NOT_STOPPED_TAKEOVER_BLOCKED',
        reason,
        409,
      );
    }

    const fromClientId = exchange.activeOwnerClientId;
    const nextGen = exchange.activeGeneration + 1;
    exchange.supersededGenerations.push(exchange.activeGeneration);
    exchange.activeGeneration = nextGen;
    exchange.activeOwnerClientId = params.requestingClientId;
    // Reset stop confirmation for the newly active owner so a subsequent takeover also requires explicit stop
    exchange.oldClientStoppedConfirmed = false;
    exchange.inFlightClearedConfirmed = false;
    exchange.oldClientStoppedAt = null;
    exchange.takeoverHistory.push({
      fromClientId,
      toClientId: params.requestingClientId,
      generationAtTakeover: nextGen,
      approvedByActorId: params.actorId,
      takenOverAt: now,
    });
    exchange.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return {
      allowed: true,
      newActiveOwnerClientId: params.requestingClientId,
      generationAtTakeover: nextGen,
      exchange: structuredClone(exchange),
      version,
    };
  }

  getExchange(
    tenantId: string,
    dispatchId: string,
  ): CrossToolExchangeRecord | null {
    const rec = this.exchanges.get(dispatchId);
    if (!rec || rec.tenantId !== tenantId) return null;
    return structuredClone(rec);
  }

  listExchanges(tenantId: string): CrossToolExchangeRecord[] {
    return Array.from(this.exchanges.values())
      .filter((exchange) => exchange.tenantId === tenantId)
      .map((exchange) => structuredClone(exchange));
  }
}

declare global {
  var __opcorbitCrossToolReconcile154Engine:
    | CrossToolReconcile154Engine
    | undefined;
}

export function getCrossToolReconcile154Engine(): CrossToolReconcile154Engine {
  if (!globalThis.__opcorbitCrossToolReconcile154Engine) {
    globalThis.__opcorbitCrossToolReconcile154Engine =
      new CrossToolReconcile154Engine();
  }
  return globalThis.__opcorbitCrossToolReconcile154Engine;
}

export function resetCrossToolReconcile154Engine(): CrossToolReconcile154Engine {
  globalThis.__opcorbitCrossToolReconcile154Engine =
    new CrossToolReconcile154Engine();
  return globalThis.__opcorbitCrossToolReconcile154Engine;
}
