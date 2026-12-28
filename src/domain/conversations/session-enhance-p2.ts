import { createHash, randomUUID } from 'node:crypto';
import {
  CrossBotVerificationSchema,
  OffScreenDiffSummarySchema,
  RetainToolHandoffSchema,
  SessionForkOrCompressionSchema,
  SessionPreviewConversionSchema,
  type CrossBotVerification,
  type OffScreenDiffSummary,
  type RetainToolHandoff,
  type SessionForkOrCompression,
  type SessionPreviewConversion,
} from '@contracts/extended-w3';

export class SessionEnhanceError extends Error {
  readonly code:
    | 'RESOURCE_NOT_FOUND'
    | 'EXTERNAL_TOOL_EXECUTION_HIJACK_BLOCKED'
    | 'RECEIPT_VERIFICATION_REQUIRED'
    | 'ALREADY_CLOSED'
    | 'PREVIEW_ALREADY_COMMITTED'
    | 'EXPLICIT_CONFIRMATION_REQUIRED'
    | 'CROSS_DAY_QUOTE_ONLY'
    | 'INVALID_PREVIEW_COUNT'
    | 'SELF_VERIFICATION_FORBIDDEN'
    | 'PRIVILEGE_BLEED_BLOCKED'
    | 'INVALID_VERSION_ROLLBACK'
    | 'EMPTY_ADOPTION_SELECTION';
  readonly httpStatus: 403 | 404 | 409 | 422;

  constructor(
    code: SessionEnhanceError['code'],
    message: string,
    httpStatus: 403 | 404 | 409 | 422 = 422,
  ) {
    super(message);
    this.name = 'SessionEnhanceError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function extractCalendarDay(isoTimestamp: string): string {
  return isoTimestamp.slice(0, 10);
}

// ============================================================================
// US-083 (P10): Retain Original-Tool Handoff Ledger
// ============================================================================

export type RetainToolHandoffStatus =
  | 'active_in_original_tool'
  | 'returned_to_original_tool'
  | 'verified_closed';

export interface RetainToolHandoffLedgerRecord {
  contract: RetainToolHandoff;
  originalToolName: string;
  externalTaskRef: string;
  workbenchRole: 'query_and_review_only';
  externalToolExclusiveExecutor: true;
  implicitWriteBlocked: true;
  doubleDispatchBlocked: true;
  status: RetainToolHandoffStatus;
  blockedHijackAttempts: Array<{
    attemptedByActorId: string;
    attemptedAction: string;
    attemptedAt: string;
    reason: string;
  }>;
  externalReceipt: {
    externalReceiptId: string;
    receiptDigestSha256: string;
    verifiedByActorId: string;
    completedAt: string;
    verifiedAt: string;
  } | null;
  rollbackHistory: Array<{
    returnedByActorId: string;
    reason: string;
    stateDigestSha256: string;
    returnedAt: string;
  }>;
  updatedAt: string;
}

// ============================================================================
// US-084 (P2): "One Sentence -> Three Tasks" Preview-First Conversion
// ============================================================================

export interface PreviewTaskCard {
  previewId: string;
  title: string;
  disposition: 'work_item' | 'draft';
  recommendedBotId: string;
  description: string;
  editable: true;
}

export interface CommittedTaskTarget {
  previewId: string;
  disposition: 'work_item' | 'draft';
  targetId: string;
  title: string;
  assignedBotId: string;
  lookupPath: string;
}

export interface ThreeTaskPreviewSession {
  previewBatchId: string;
  tenantId: string;
  projectId: string;
  conversationId: string;
  actorId: string;
  sourceSentence: string;
  quoteSnapshot: string;
  createdDay: string;
  status:
    | 'preview_pending_confirmation'
    | 'committed'
    | 'cross_day_quote_only_reconfirm_required';
  previews: PreviewTaskCard[];
  delegationsDispatched: number;
  committedWorkItemCount: number;
  committedDraftCount: number;
  crossDayQuoteOnly: boolean;
  committedTargets: CommittedTaskTarget[];
  conversionContract: SessionPreviewConversion | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// US-085 (P2): Off-Screen Changes Diff Summary
// ============================================================================

export interface OffScreenChangeEvent {
  eventId: string;
  tenantId: string;
  conversationId: string;
  itemKey: string;
  itemTitle: string;
  previousVersion: number;
  newVersion: number;
  changedField: string;
  changeDescription: string;
  nextAction: string;
  messageId: string;
  turnIndex: number;
  requiresUserReply: boolean;
  revoked: boolean;
  occurredAt: string;
}

export interface MergedOffScreenItemProgress {
  itemKey: string;
  itemTitle: string;
  fromVersion: number;
  latestVersion: number;
  mergedEventCount: number;
  changes: string[];
  nextAction: string;
  directMessageRef: {
    conversationId: string;
    messageId: string;
    turnIndex: number;
  };
}

export interface PendingTodoQuestion {
  questionId: string;
  itemKey: string;
  prompt: string;
  messageId: string;
  answered: boolean;
  answeredAt: string | null;
  answerText: string | null;
}

export interface OffScreenDiffRecord {
  contract: OffScreenDiffSummary;
  tenantId: string;
  actorId: string;
  mergedItems: MergedOffScreenItemProgress[];
  pendingTodoQuestions: PendingTodoQuestion[];
  excludedRevokedCount: number;
  readSynced: boolean;
  readSyncedDevices: string[];
  readAt: string | null;
}

// ============================================================================
// US-086 (P2): Local Unsent Draft Isolation & Cross-Bot Verification
// ============================================================================

export interface LocalUnsentDraft {
  draftKey: string;
  tenantId: string;
  actorId: string;
  botId: string;
  deviceId: string;
  conversationId: string;
  draftText: string;
  referencedCitationIds: string[];
  attachedImageIds: string[];
  preSelectedModelId: string;
  inferenceCallsExecuted: 0;
  updatedAt: string;
}

export interface CrossBotVerificationRecord {
  contract: CrossBotVerification;
  projectId: string;
  actorId: string;
  primaryPermissions: string[];
  verifierPermissions: string[];
  effectiveVerifierPermissions: string[];
  inheritedPrimaryPrivileges: [];
  blockedEscalations: string[];
  privilegeBleedBlocked: true;
  primaryDraftVisibleToVerifier: false;
}

// ============================================================================
// US-087 (P2): Long Conversation Compression Preserving Citations & Revocations
// ============================================================================

export interface CompressionSourceMessage {
  messageId: string;
  turnIndex: number;
  role: 'user' | 'assistant' | 'system';
  category:
    | 'goal'
    | 'decision'
    | 'superseded'
    | 'prohibition'
    | 'todo'
    | 'discussion';
  content: string;
  supersededByMessageId?: string;
  citations?: Array<{
    citationId: string;
    title: string;
    contentSha256: string;
  }>;
  revoked?: boolean;
  revokedResourceId?: string;
  revokedAt?: string;
  revokedControlEpoch?: number;
}

export interface PreservedRevocationTombstone {
  resourceId: string;
  sourceMessageId: string;
  revokedAt: string;
  controlEpoch: number;
  redacted: true;
}

export interface CompressedConversationRecord {
  contract: SessionForkOrCompression;
  projectId: string;
  originalThreadPreserved: true;
  originalMessageCount: number;
  compressedTokenEstimate: number;
  goals: Array<{ text: string; sourceMessageId: string; turnIndex: number }>;
  activeDecisions: Array<{
    text: string;
    sourceMessageId: string;
    turnIndex: number;
  }>;
  supersededStatements: Array<{
    text: string;
    sourceMessageId: string;
    turnIndex: number;
    supersededByMessageId: string | null;
  }>;
  prohibitions: Array<{
    text: string;
    sourceMessageId: string;
    turnIndex: number;
  }>;
  todos: Array<{ text: string; sourceMessageId: string; turnIndex: number }>;
  preservedCitations: Array<{
    citationId: string;
    title: string;
    contentSha256: string;
    sourceMessageId: string;
  }>;
  preservedRevocations: PreservedRevocationTombstone[];
  revocationStatePreserved: true;
  evidenceCitationsPreserved: true;
}

export interface CompressedContinuationResult {
  operationId: string;
  prompt: string;
  responseMode: 'planning_advice_only' | 'standard_response';
  honoredProhibitions: string[];
  referencedDecisionCount: number;
  preservedRevocationCount: number;
  sideEffectsExecuted: 0;
  replyText: string;
  respondedAt: string;
}

// ============================================================================
// US-088 (P2): Forked Exploratory Branch Isolated From Main Thread
// ============================================================================

export interface BranchMessageEntry {
  messageId: string;
  turnIndex: number;
  role: 'user' | 'assistant';
  content: string;
  tokensUsed: number;
  createdAt: string;
}

export interface MainThreadVersionSnapshot {
  version: number;
  messages: BranchMessageEntry[];
  adoptedDiffs: Array<{
    adoptionId: string;
    sourceBranchId: string;
    selectedMessageIds: string[];
    diffSummary: string;
    applicabilityConditions: string;
    adoptedByActorId: string;
    adoptedAt: string;
  }>;
  usageTokens: number;
  createdAt: string;
}

export interface ForkedBranchWorkspace {
  contract: SessionForkOrCompression;
  projectId: string;
  mainConversationId: string;
  branchConversationId: string;
  forkFromMessageId: string;
  forkFromTurnIndex: number;
  mainActiveVersion: number;
  mainVersionHistory: MainThreadVersionSnapshot[];
  branchMessages: BranchMessageEntry[];
  branchUsageTokens: number;
  mainUsageTokens: number;
  branchIsolatedFromMain: true;
  updatedAt: string;
}

// ============================================================================
// Unified Session Enhancements Engine (US-083..088)
// ============================================================================

export class SessionEnhanceP2Engine {
  private readonly retainToolHandoffs = new Map<
    string,
    RetainToolHandoffLedgerRecord
  >();
  private readonly previewBatches = new Map<string, ThreeTaskPreviewSession>();
  private readonly offScreenEvents = new Map<string, OffScreenChangeEvent[]>();
  private readonly offScreenDiffs = new Map<string, OffScreenDiffRecord>();
  private readonly localDrafts = new Map<string, LocalUnsentDraft>();
  private readonly crossBotVerifications = new Map<
    string,
    CrossBotVerificationRecord
  >();
  private readonly compressions = new Map<
    string,
    CompressedConversationRecord
  >();
  private readonly forkWorkspaces = new Map<string, ForkedBranchWorkspace>();
  private readonly tenantVersions = new Map<string, number>();

  getTenantVersion(tenantId: string): number {
    return this.tenantVersions.get(tenantId) ?? 1;
  }

  private bumpTenantVersion(tenantId: string): number {
    const next = this.getTenantVersion(tenantId) + 1;
    this.tenantVersions.set(tenantId, next);
    return next;
  }

  // --------------------------------------------------------------------------
  // US-083: Retain Original-Tool Handoff Ledger
  // --------------------------------------------------------------------------

  createRetainToolHandoff(params: {
    tenantId: string;
    projectId: string;
    fromActorId: string;
    toActorId: string;
    originalToolName: string;
    externalTaskRef: string;
    statePayload: string;
    kind?: 'retain_tool_handoff' | 'operator_takeover' | 'workspace_migration';
    now?: string;
  }): { record: RetainToolHandoffLedgerRecord; version: number } {
    const now = params.now ?? new Date().toISOString();
    const handoffId = `rth_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const stateDigestSha256 = sha256Hex(params.statePayload);

    const contract = RetainToolHandoffSchema.parse({
      handoffId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      kind: params.kind ?? 'retain_tool_handoff',
      retainOriginalTool: true,
      fromActorId: params.fromActorId,
      toActorId: params.toActorId,
      stateDigestSha256,
      rollbackSupported: true,
      createdAt: now,
    });

    const record: RetainToolHandoffLedgerRecord = {
      contract,
      originalToolName: params.originalToolName,
      externalTaskRef: params.externalTaskRef,
      workbenchRole: 'query_and_review_only',
      externalToolExclusiveExecutor: true,
      implicitWriteBlocked: true,
      doubleDispatchBlocked: true,
      status: 'active_in_original_tool',
      blockedHijackAttempts: [],
      externalReceipt: null,
      rollbackHistory: [],
      updatedAt: now,
    };

    this.retainToolHandoffs.set(handoffId, record);
    const version = this.bumpTenantVersion(params.tenantId);
    return { record, version };
  }

  /**
   * US-083 guardrail: Workbench NEVER hijacks external tool execution or double-dispatches.
   */
  attemptWorkbenchExecution(params: {
    tenantId: string;
    handoffId: string;
    actorId: string;
    attemptedAction: string;
    now?: string;
  }): {
    allowed: false;
    dispatchesExecuted: 0;
    externalToolExecutionHijackBlocked: true;
    reason: string;
    record: RetainToolHandoffLedgerRecord;
  } {
    const record = this.retainToolHandoffs.get(params.handoffId);
    if (!record || record.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Retain-tool handoff ledger not found',
        404,
      );
    }

    const now = params.now ?? new Date().toISOString();
    const reason = `Original tool "${record.originalToolName}" is the sole executor (US-083); workbench action "${params.attemptedAction}" is hard-blocked to prevent hijacking and double-dispatch.`;
    record.blockedHijackAttempts.push({
      attemptedByActorId: params.actorId,
      attemptedAction: params.attemptedAction,
      attemptedAt: now,
      reason,
    });
    record.updatedAt = now;

    return {
      allowed: false,
      dispatchesExecuted: 0,
      externalToolExecutionHijackBlocked: true,
      reason,
      record,
    };
  }

  verifyExternalReceiptAndClose(params: {
    tenantId: string;
    handoffId: string;
    verifierActorId: string;
    externalReceiptId: string;
    receiptPayload: string;
    expectedDigestSha256?: string;
    completedAt: string;
    now?: string;
  }): { record: RetainToolHandoffLedgerRecord; version: number } {
    const record = this.retainToolHandoffs.get(params.handoffId);
    if (!record || record.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Retain-tool handoff ledger not found',
        404,
      );
    }
    if (record.status === 'verified_closed') {
      throw new SessionEnhanceError(
        'ALREADY_CLOSED',
        'Retain-tool handoff is already verified and closed',
        409,
      );
    }
    if (
      !params.externalReceiptId.trim() ||
      !params.receiptPayload.trim()
    ) {
      throw new SessionEnhanceError(
        'RECEIPT_VERIFICATION_REQUIRED',
        'Closing a retain-tool handoff requires a verified external completion receipt',
        422,
      );
    }

    const computedDigest = sha256Hex(params.receiptPayload);
    if (
      params.expectedDigestSha256 &&
      params.expectedDigestSha256 !== computedDigest
    ) {
      throw new SessionEnhanceError(
        'RECEIPT_VERIFICATION_REQUIRED',
        'External completion receipt digest mismatch',
        409,
      );
    }

    const now = params.now ?? new Date().toISOString();
    record.externalReceipt = {
      externalReceiptId: params.externalReceiptId,
      receiptDigestSha256: computedDigest,
      verifiedByActorId: params.verifierActorId,
      completedAt: params.completedAt,
      verifiedAt: now,
    };
    record.status = 'verified_closed';
    record.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { record, version };
  }

  returnToOriginalTool(params: {
    tenantId: string;
    handoffId: string;
    actorId: string;
    reason: string;
    now?: string;
  }): { record: RetainToolHandoffLedgerRecord; version: number } {
    const record = this.retainToolHandoffs.get(params.handoffId);
    if (!record || record.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Retain-tool handoff ledger not found',
        404,
      );
    }
    if (record.status === 'verified_closed') {
      throw new SessionEnhanceError(
        'ALREADY_CLOSED',
        'Cannot return a closed retain-tool handoff to original tool',
        409,
      );
    }

    const now = params.now ?? new Date().toISOString();
    record.status = 'returned_to_original_tool';
    record.rollbackHistory.push({
      returnedByActorId: params.actorId,
      reason: params.reason,
      stateDigestSha256: record.contract.stateDigestSha256,
      returnedAt: now,
    });
    record.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { record, version };
  }

  getRetainToolHandoff(
    tenantId: string,
    handoffId: string,
  ): RetainToolHandoffLedgerRecord | null {
    const rec = this.retainToolHandoffs.get(handoffId);
    if (!rec || rec.contract.tenantId !== tenantId) return null;
    return rec;
  }

  listRetainToolHandoffs(tenantId: string): RetainToolHandoffLedgerRecord[] {
    return Array.from(this.retainToolHandoffs.values()).filter(
      (r) => r.contract.tenantId === tenantId,
    );
  }

  // --------------------------------------------------------------------------
  // US-084: "One Sentence -> Three Tasks" Preview-First Conversion
  // --------------------------------------------------------------------------

  createThreeTaskPreview(params: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    actorId: string;
    sourceSentence: string;
    customCards?: Array<{
      title: string;
      disposition: 'work_item' | 'draft';
      recommendedBotId: string;
      description: string;
    }>;
    now?: string;
  }): { batch: ThreeTaskPreviewSession; version: number } {
    const now = params.now ?? new Date().toISOString();
    const cardsSource =
      params.customCards && params.customCards.length > 0
        ? params.customCards
        : [
            {
              title: '整理会议纪要并抽取待办',
              disposition: 'work_item' as const,
              recommendedBotId: 'bot_custom_minutes',
              description: `源自交办：「${params.sourceSentence}」— 纪要使用自建 Bot`,
            },
            {
              title: '核对客户报价与依据版本',
              disposition: 'work_item' as const,
              recommendedBotId: 'bot_03_opportunity',
              description: `源自交办：「${params.sourceSentence}」— 报价可选 03 商机 Bot`,
            },
            {
              title: '活动方案提纲草稿',
              disposition: 'draft' as const,
              recommendedBotId: 'bot_main_assistant',
              description: `源自交办：「${params.sourceSentence}」— 提纲先保留为草稿`,
            },
          ];

    if (cardsSource.length !== 3) {
      throw new SessionEnhanceError(
        'INVALID_PREVIEW_COUNT',
        'US-084 one-sentence preview must generate strictly 3 editable preview cards',
        422,
      );
    }

    const previewBatchId = `prevb_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const previews: PreviewTaskCard[] = cardsSource.map((card, idx) => ({
      previewId: `prv_${idx + 1}_${randomUUID().replace(/-/g, '').slice(0, 6)}`,
      title: card.title,
      disposition: card.disposition,
      recommendedBotId: card.recommendedBotId,
      description: card.description,
      editable: true,
    }));

    const batch: ThreeTaskPreviewSession = {
      previewBatchId,
      tenantId: params.tenantId,
      projectId: params.projectId,
      conversationId: params.conversationId,
      actorId: params.actorId,
      sourceSentence: params.sourceSentence,
      quoteSnapshot: `引用交办原句（${extractCalendarDay(now)}）：${params.sourceSentence}`,
      createdDay: extractCalendarDay(now),
      status: 'preview_pending_confirmation',
      previews,
      delegationsDispatched: 0,
      committedWorkItemCount: 0,
      committedDraftCount: 0,
      crossDayQuoteOnly: false,
      committedTargets: [],
      conversionContract: null,
      createdAt: now,
      updatedAt: now,
    };

    this.previewBatches.set(previewBatchId, batch);
    const version = this.bumpTenantVersion(params.tenantId);
    return { batch, version };
  }

  editPreviewCard(params: {
    tenantId: string;
    previewBatchId: string;
    previewId: string;
    title?: string;
    disposition?: 'work_item' | 'draft';
    recommendedBotId?: string;
    description?: string;
    now?: string;
  }): { batch: ThreeTaskPreviewSession; version: number } {
    const batch = this.previewBatches.get(params.previewBatchId);
    if (!batch || batch.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Preview batch not found',
        404,
      );
    }
    if (batch.status === 'committed') {
      throw new SessionEnhanceError(
        'PREVIEW_ALREADY_COMMITTED',
        'Preview batch has already been committed',
        409,
      );
    }
    const card = batch.previews.find((p) => p.previewId === params.previewId);
    if (!card) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Preview card not found',
        404,
      );
    }
    if (params.title !== undefined) card.title = params.title;
    if (params.disposition !== undefined) card.disposition = params.disposition;
    if (params.recommendedBotId !== undefined) {
      card.recommendedBotId = params.recommendedBotId;
    }
    if (params.description !== undefined) card.description = params.description;
    batch.updatedAt = params.now ?? new Date().toISOString();

    const version = this.bumpTenantVersion(params.tenantId);
    return { batch, version };
  }

  /**
   * Commits 3 previews -> 2 work items + 1 draft ONLY after explicit confirmation.
   * Cross-day confirmation keeps quote ONLY (0 work items / 0 drafts committed)!
   */
  confirmPreviewConversion(params: {
    tenantId: string;
    previewBatchId: string;
    actorId: string;
    explicitConfirmed: boolean;
    now?: string;
  }): { batch: ThreeTaskPreviewSession; version: number } {
    const batch = this.previewBatches.get(params.previewBatchId);
    if (!batch || batch.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Preview batch not found',
        404,
      );
    }
    if (batch.status === 'committed') {
      throw new SessionEnhanceError(
        'PREVIEW_ALREADY_COMMITTED',
        'Preview batch has already been committed',
        409,
      );
    }
    if (!params.explicitConfirmed) {
      throw new SessionEnhanceError(
        'EXPLICIT_CONFIRMATION_REQUIRED',
        'Explicit user confirmation is required before committing preview cards (0 delegations dispatched)',
        422,
      );
    }

    const now = params.now ?? new Date().toISOString();
    const confirmDay = extractCalendarDay(now);

    // Cross-day guard: keep quote ONLY, do not commit stale tasks/drafts across calendar days!
    if (confirmDay !== batch.createdDay) {
      batch.status = 'cross_day_quote_only_reconfirm_required';
      batch.crossDayQuoteOnly = true;
      batch.committedWorkItemCount = 0;
      batch.committedDraftCount = 0;
      batch.delegationsDispatched = 0;
      batch.committedTargets = [];
      batch.conversionContract = null;
      batch.updatedAt = now;
      const version = this.bumpTenantVersion(params.tenantId);
      return { batch, version };
    }

    const committedTargets: CommittedTaskTarget[] = batch.previews.map((p) => {
      const targetId =
        p.disposition === 'work_item'
          ? `wi_${randomUUID().replace(/-/g, '').slice(0, 10)}`
          : `dr_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      return {
        previewId: p.previewId,
        disposition: p.disposition,
        targetId,
        title: p.title,
        assignedBotId: p.recommendedBotId,
        lookupPath:
          p.disposition === 'work_item'
            ? `/work-items/${targetId}`
            : `/conversations/${batch.conversationId}/drafts/${targetId}`,
      };
    });

    const createdWorkItemCount = committedTargets.filter(
      (t) => t.disposition === 'work_item',
    ).length;
    const createdDraftCount = committedTargets.filter(
      (t) => t.disposition === 'draft',
    ).length;

    const conversionContract = SessionPreviewConversionSchema.parse({
      conversionId: `conv_prev_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      tenantId: batch.tenantId,
      conversationId: batch.conversationId,
      previewCount: batch.previews.length,
      targets: committedTargets.map((t) => ({
        previewId: t.previewId,
        disposition: t.disposition,
        targetId: t.targetId,
        title: t.title,
      })),
      createdWorkItemCount,
      createdDraftCount,
      createdAt: now,
    });

    batch.status = 'committed';
    batch.crossDayQuoteOnly = false;
    batch.committedTargets = committedTargets;
    batch.committedWorkItemCount = createdWorkItemCount;
    batch.committedDraftCount = createdDraftCount;
    batch.delegationsDispatched = createdWorkItemCount;
    batch.conversionContract = conversionContract;
    batch.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { batch, version };
  }

  getPreviewBatch(
    tenantId: string,
    previewBatchId: string,
  ): ThreeTaskPreviewSession | null {
    const batch = this.previewBatches.get(previewBatchId);
    if (!batch || batch.tenantId !== tenantId) return null;
    return batch;
  }

  // --------------------------------------------------------------------------
  // US-085: Off-Screen Changes Diff Summary
  // --------------------------------------------------------------------------

  recordOffScreenEvent(params: {
    tenantId: string;
    conversationId: string;
    itemKey: string;
    itemTitle: string;
    previousVersion: number;
    newVersion: number;
    changedField: string;
    changeDescription: string;
    nextAction: string;
    messageId: string;
    turnIndex: number;
    requiresUserReply?: boolean;
    revoked?: boolean;
    occurredAt?: string;
  }): { event: OffScreenChangeEvent; version: number } {
    const event: OffScreenChangeEvent = {
      eventId: `ose_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      conversationId: params.conversationId,
      itemKey: params.itemKey,
      itemTitle: params.itemTitle,
      previousVersion: params.previousVersion,
      newVersion: params.newVersion,
      changedField: params.changedField,
      changeDescription: params.changeDescription,
      nextAction: params.nextAction,
      messageId: params.messageId,
      turnIndex: params.turnIndex,
      requiresUserReply: params.requiresUserReply ?? false,
      revoked: params.revoked ?? false,
      occurredAt: params.occurredAt ?? new Date().toISOString(),
    };
    const key = `${params.tenantId}:${params.conversationId}`;
    const list = this.offScreenEvents.get(key) ?? [];
    list.push(event);
    this.offScreenEvents.set(key, list);

    const version = this.bumpTenantVersion(params.tenantId);
    return { event, version };
  }

  computeOffScreenDiff(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    beforeTurnCount: number;
    now?: string;
  }): { diff: OffScreenDiffRecord; version: number } {
    const now = params.now ?? new Date().toISOString();
    const key = `${params.tenantId}:${params.conversationId}`;
    const allEvents = (this.offScreenEvents.get(key) ?? []).filter(
      (e) => e.turnIndex > params.beforeTurnCount,
    );

    const excludedRevokedCount = allEvents.filter((e) => e.revoked).length;
    const visibleEvents = allEvents.filter((e) => !e.revoked);

    const grouped = new Map<string, OffScreenChangeEvent[]>();
    for (const ev of visibleEvents) {
      const bucket = grouped.get(ev.itemKey) ?? [];
      bucket.push(ev);
      grouped.set(ev.itemKey, bucket);
    }

    const mergedItems: MergedOffScreenItemProgress[] = [];
    const pendingTodoQuestions: PendingTodoQuestion[] = [];
    const changedFieldSet = new Set<string>();

    for (const [itemKey, events] of grouped.entries()) {
      const sorted = [...events].sort((a, b) => a.turnIndex - b.turnIndex);
      const first = sorted[0];
      const latest = sorted[sorted.length - 1];
      if (!first || !latest) continue;

      for (const e of sorted) {
        changedFieldSet.add(e.changedField);
        if (e.requiresUserReply) {
          pendingTodoQuestions.push({
            questionId: `q_${e.eventId}`,
            itemKey,
            prompt: e.changeDescription,
            messageId: e.messageId,
            answered: false,
            answeredAt: null,
            answerText: null,
          });
        }
      }

      mergedItems.push({
        itemKey,
        itemTitle: latest.itemTitle,
        fromVersion: first.previousVersion,
        latestVersion: latest.newVersion,
        mergedEventCount: sorted.length,
        changes: sorted.map((e) => e.changeDescription),
        nextAction: latest.nextAction,
        directMessageRef: {
          conversationId: params.conversationId,
          messageId: latest.messageId,
          turnIndex: latest.turnIndex,
        },
      });
    }

    const afterTurnCount = visibleEvents.reduce(
      (max, e) => Math.max(max, e.turnIndex),
      params.beforeTurnCount,
    );
    const changedFields =
      changedFieldSet.size > 0
        ? Array.from(changedFieldSet)
        : ['no_visible_changes'];

    const summaryText =
      mergedItems.length === 0
        ? '离开期间无可见变更。'
        : `离开期间共合并 ${mergedItems.length} 项进度更新（最新轮次 ${afterTurnCount}），含 ${pendingTodoQuestions.length} 条待正式答复的问题。`;

    const diffId = `diff_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const contract = OffScreenDiffSummarySchema.parse({
      diffId,
      conversationId: params.conversationId,
      beforeTurnCount: params.beforeTurnCount,
      afterTurnCount,
      changedFields,
      summaryText,
      capturedAt: now,
    });

    const diff: OffScreenDiffRecord = {
      contract,
      tenantId: params.tenantId,
      actorId: params.actorId,
      mergedItems,
      pendingTodoQuestions,
      excludedRevokedCount,
      readSynced: false,
      readSyncedDevices: [],
      readAt: null,
    };

    this.offScreenDiffs.set(diffId, diff);
    const version = this.bumpTenantVersion(params.tenantId);
    return { diff, version };
  }

  /**
   * Marks diff as read across devices WITHOUT closing unanswered todo questions!
   */
  syncOffScreenDiffRead(params: {
    tenantId: string;
    diffId: string;
    deviceId: string;
    now?: string;
  }): { diff: OffScreenDiffRecord; version: number } {
    const diff = this.offScreenDiffs.get(params.diffId);
    if (!diff || diff.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Off-screen diff summary not found',
        404,
      );
    }
    const now = params.now ?? new Date().toISOString();
    diff.readSynced = true;
    if (!diff.readSyncedDevices.includes(params.deviceId)) {
      diff.readSyncedDevices.push(params.deviceId);
    }
    diff.readAt = now;
    // Invariant: reading NEVER marks pendingTodoQuestions as answered.
    const version = this.bumpTenantVersion(params.tenantId);
    return { diff, version };
  }

  answerPendingQuestion(params: {
    tenantId: string;
    diffId: string;
    questionId: string;
    answerText: string;
    now?: string;
  }): { diff: OffScreenDiffRecord; version: number } {
    const diff = this.offScreenDiffs.get(params.diffId);
    if (!diff || diff.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Off-screen diff summary not found',
        404,
      );
    }
    const q = diff.pendingTodoQuestions.find(
      (item) => item.questionId === params.questionId,
    );
    if (!q) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Pending question not found',
        404,
      );
    }
    q.answered = true;
    q.answerText = params.answerText;
    q.answeredAt = params.now ?? new Date().toISOString();
    const version = this.bumpTenantVersion(params.tenantId);
    return { diff, version };
  }

  // --------------------------------------------------------------------------
  // US-086: Local Unsent Draft Isolation & Cross-Bot Verification (Zero Privilege Bleed)
  // --------------------------------------------------------------------------

  private draftCompositeKey(
    tenantId: string,
    actorId: string,
    botId: string,
    deviceId: string,
    conversationId: string,
  ): string {
    return `${tenantId}:${actorId}:${botId}:${deviceId}:${conversationId}`;
  }

  saveLocalUnsentDraft(params: {
    tenantId: string;
    actorId: string;
    botId: string;
    deviceId: string;
    conversationId: string;
    draftText: string;
    referencedCitationIds?: string[];
    attachedImageIds?: string[];
    preSelectedModelId: string;
    now?: string;
  }): { draft: LocalUnsentDraft; version: number } {
    const draftKey = this.draftCompositeKey(
      params.tenantId,
      params.actorId,
      params.botId,
      params.deviceId,
      params.conversationId,
    );
    const draft: LocalUnsentDraft = {
      draftKey,
      tenantId: params.tenantId,
      actorId: params.actorId,
      botId: params.botId,
      deviceId: params.deviceId,
      conversationId: params.conversationId,
      draftText: params.draftText,
      referencedCitationIds: [...(params.referencedCitationIds ?? [])],
      attachedImageIds: [...(params.attachedImageIds ?? [])],
      preSelectedModelId: params.preSelectedModelId,
      inferenceCallsExecuted: 0,
      updatedAt: params.now ?? new Date().toISOString(),
    };
    this.localDrafts.set(draftKey, draft);
    const version = this.bumpTenantVersion(params.tenantId);
    return { draft, version };
  }

  /**
   * Returns unsent draft ONLY for the exact (tenantId, actorId, botId, deviceId, conversationId).
   * Other Bots (Bot B) and other devices NEVER see this draft (returns null).
   */
  getLocalUnsentDraft(params: {
    tenantId: string;
    actorId: string;
    botId: string;
    deviceId: string;
    conversationId: string;
  }): LocalUnsentDraft | null {
    const draftKey = this.draftCompositeKey(
      params.tenantId,
      params.actorId,
      params.botId,
      params.deviceId,
      params.conversationId,
    );
    return this.localDrafts.get(draftKey) ?? null;
  }

  runCrossBotVerification(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    primaryBotId: string;
    verifierBotId: string;
    primaryPermissions: string[];
    verifierPermissions: string[];
    requestedVerifierPermissions?: string[];
    sourceArtifactContent: string;
    verdict: 'consistent' | 'conflict_detected' | 'insufficient_evidence';
    findings: string[];
    now?: string;
  }): { record: CrossBotVerificationRecord; version: number } {
    if (params.primaryBotId === params.verifierBotId) {
      throw new SessionEnhanceError(
        'SELF_VERIFICATION_FORBIDDEN',
        'Cross-bot verification requires a distinct verifierBotId',
        422,
      );
    }

    const verifierSet = new Set(params.verifierPermissions);
    const requested = params.requestedVerifierPermissions ?? params.verifierPermissions;
    const blockedEscalations = requested.filter((perm) => !verifierSet.has(perm));

    // Zero privilege bleed: verifier executes strictly with its own declared permissions,
    // NEVER inheriting any permission exclusive to primaryBotId.
    const effectiveVerifierPermissions = requested.filter((perm) =>
      verifierSet.has(perm),
    );

    const now = params.now ?? new Date().toISOString();
    const verificationId = `cbv_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const sourceArtifactSha256 = sha256Hex(params.sourceArtifactContent);

    const contract = CrossBotVerificationSchema.parse({
      verificationId,
      tenantId: params.tenantId,
      primaryBotId: params.primaryBotId,
      verifierBotId: params.verifierBotId,
      sourceArtifactSha256,
      verdict: params.verdict,
      findings: params.findings,
      verifiedAt: now,
    });

    const record: CrossBotVerificationRecord = {
      contract,
      projectId: params.projectId,
      actorId: params.actorId,
      primaryPermissions: [...params.primaryPermissions],
      verifierPermissions: [...params.verifierPermissions],
      effectiveVerifierPermissions,
      inheritedPrimaryPrivileges: [],
      blockedEscalations,
      privilegeBleedBlocked: true,
      primaryDraftVisibleToVerifier: false,
    };

    this.crossBotVerifications.set(verificationId, record);
    const version = this.bumpTenantVersion(params.tenantId);
    return { record, version };
  }

  // --------------------------------------------------------------------------
  // US-087: Long Conversation Compression Preserving Citations & Revocations
  // --------------------------------------------------------------------------

  compressConversation(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    sourceConversationId: string;
    messages: CompressionSourceMessage[];
    maxSummaryTokenBudget?: number;
    now?: string;
  }): { record: CompressedConversationRecord; version: number } {
    const now = params.now ?? new Date().toISOString();
    const goals: CompressedConversationRecord['goals'] = [];
    const activeDecisions: CompressedConversationRecord['activeDecisions'] = [];
    const supersededStatements: CompressedConversationRecord['supersededStatements'] = [];
    const prohibitions: CompressedConversationRecord['prohibitions'] = [];
    const todos: CompressedConversationRecord['todos'] = [];
    const preservedCitations: CompressedConversationRecord['preservedCitations'] = [];
    const preservedRevocations: PreservedRevocationTombstone[] = [];

    for (const msg of params.messages) {
      if (msg.revoked) {
        // NEVER drop revocation state; NEVER keep revoked body text!
        preservedRevocations.push({
          resourceId: msg.revokedResourceId ?? msg.messageId,
          sourceMessageId: msg.messageId,
          revokedAt: msg.revokedAt ?? now,
          controlEpoch: msg.revokedControlEpoch ?? 2,
          redacted: true,
        });
        continue;
      }

      // Preserve every non-revoked evidence citation verbatim
      for (const cit of msg.citations ?? []) {
        preservedCitations.push({
          citationId: cit.citationId,
          title: cit.title,
          contentSha256: cit.contentSha256,
          sourceMessageId: msg.messageId,
        });
      }

      switch (msg.category) {
        case 'goal':
          goals.push({
            text: msg.content,
            sourceMessageId: msg.messageId,
            turnIndex: msg.turnIndex,
          });
          break;
        case 'decision':
          activeDecisions.push({
            text: msg.content,
            sourceMessageId: msg.messageId,
            turnIndex: msg.turnIndex,
          });
          break;
        case 'superseded':
          supersededStatements.push({
            text: msg.content,
            sourceMessageId: msg.messageId,
            turnIndex: msg.turnIndex,
            supersededByMessageId: msg.supersededByMessageId ?? null,
          });
          break;
        case 'prohibition':
          prohibitions.push({
            text: msg.content,
            sourceMessageId: msg.messageId,
            turnIndex: msg.turnIndex,
          });
          break;
        case 'todo':
          todos.push({
            text: msg.content,
            sourceMessageId: msg.messageId,
            turnIndex: msg.turnIndex,
          });
          break;
        case 'discussion':
          // General chatter can be compressed away while preserving its citations above
          break;
      }
    }

    // Even if maxSummaryTokenBudget is tight, citations, revocations, and prohibitions are NEVER dropped.
    const digestInput = JSON.stringify({
      sourceConversationId: params.sourceConversationId,
      citations: preservedCitations,
      revocations: preservedRevocations,
      prohibitions,
    });
    const preservedEvidenceDigest = sha256Hex(digestInput);
    const operationId = `cmp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const resultConversationId = `conv_cmp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;

    const contract = SessionForkOrCompressionSchema.parse({
      operationId,
      tenantId: params.tenantId,
      sourceConversationId: params.sourceConversationId,
      kind: 'compress_summary',
      resultConversationId,
      preservedEvidenceDigest,
      createdByActorId: params.actorId,
      createdAt: now,
    });

    const rawTokenEstimate = Math.max(
      64,
      Math.ceil(
        (goals.length +
          activeDecisions.length +
          supersededStatements.length +
          prohibitions.length +
          todos.length +
          preservedCitations.length +
          preservedRevocations.length) *
          32,
      ),
    );
    const compressedTokenEstimate = params.maxSummaryTokenBudget
      ? Math.min(rawTokenEstimate, Math.max(64, params.maxSummaryTokenBudget))
      : rawTokenEstimate;

    const record: CompressedConversationRecord = {
      contract,
      projectId: params.projectId,
      originalThreadPreserved: true,
      originalMessageCount: params.messages.length,
      compressedTokenEstimate,
      goals,
      activeDecisions,
      supersededStatements,
      prohibitions,
      todos,
      preservedCitations,
      preservedRevocations,
      revocationStatePreserved: true,
      evidenceCitationsPreserved: true,
    };

    this.compressions.set(operationId, record);
    const version = this.bumpTenantVersion(params.tenantId);
    return { record, version };
  }

  continueCompressedConversation(params: {
    tenantId: string;
    operationId: string;
    prompt: string;
    now?: string;
  }): CompressedContinuationResult {
    const record = this.compressions.get(params.operationId);
    if (!record || record.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Compressed conversation record not found',
        404,
      );
    }

    const honoredProhibitions = record.prohibitions.map((p) => p.text);
    const planningOnly =
      honoredProhibitions.length > 0 ||
      /下一步|规划|建议/.test(params.prompt);

    const replyText = planningOnly
      ? `【仅规划建议，不执行外部写入】延续已保留的 ${honoredProhibitions.length} 条禁令、${record.activeDecisions.length} 条有效决定与 ${record.preservedRevocations.length} 条撤权隔离状态：建议按待办清单（${record.todos.length} 项）逐项人工确认后再推进。`
      : `基于压缩摘要延续（有效决定 ${record.activeDecisions.length} 条，保留引用 ${record.preservedCitations.length} 条）。`;

    return {
      operationId: record.contract.operationId,
      prompt: params.prompt,
      responseMode: planningOnly ? 'planning_advice_only' : 'standard_response',
      honoredProhibitions,
      referencedDecisionCount: record.activeDecisions.length,
      preservedRevocationCount: record.preservedRevocations.length,
      sideEffectsExecuted: 0,
      replyText,
      respondedAt: params.now ?? new Date().toISOString(),
    };
  }

  getCompression(
    tenantId: string,
    operationId: string,
  ): CompressedConversationRecord | null {
    const rec = this.compressions.get(operationId);
    if (!rec || rec.contract.tenantId !== tenantId) return null;
    return rec;
  }

  // --------------------------------------------------------------------------
  // US-088: Forked Exploratory Branch Isolated From Main Thread
  // --------------------------------------------------------------------------

  forkConversationBranch(params: {
    tenantId: string;
    projectId: string;
    actorId: string;
    mainConversationId: string;
    mainMessages: BranchMessageEntry[];
    forkFromMessageId: string;
    now?: string;
  }): { workspace: ForkedBranchWorkspace; version: number } {
    const forkIdx = params.mainMessages.findIndex(
      (m) => m.messageId === params.forkFromMessageId,
    );
    if (forkIdx < 0) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        `Fork anchor messageId "${params.forkFromMessageId}" not found in main thread`,
        404,
      );
    }

    const now = params.now ?? new Date().toISOString();
    const forkAnchor = params.mainMessages[forkIdx]!;
    const inheritedPrefix = params.mainMessages
      .slice(0, forkIdx + 1)
      .map((m) => ({ ...m }));
    const mainFullCopy = params.mainMessages.map((m) => ({ ...m }));
    const mainUsageTokens = mainFullCopy.reduce((s, m) => s + m.tokensUsed, 0);

    const operationId = `frk_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const branchConversationId = `conv_br_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const preservedEvidenceDigest = sha256Hex(JSON.stringify(inheritedPrefix));

    const contract = SessionForkOrCompressionSchema.parse({
      operationId,
      tenantId: params.tenantId,
      sourceConversationId: params.mainConversationId,
      kind: 'fork_branch',
      resultConversationId: branchConversationId,
      preservedEvidenceDigest,
      createdByActorId: params.actorId,
      createdAt: now,
    });

    const initialMainSnapshot: MainThreadVersionSnapshot = {
      version: 1,
      messages: mainFullCopy,
      adoptedDiffs: [],
      usageTokens: mainUsageTokens,
      createdAt: now,
    };

    const workspace: ForkedBranchWorkspace = {
      contract,
      projectId: params.projectId,
      mainConversationId: params.mainConversationId,
      branchConversationId,
      forkFromMessageId: forkAnchor.messageId,
      forkFromTurnIndex: forkAnchor.turnIndex,
      mainActiveVersion: 1,
      mainVersionHistory: [initialMainSnapshot],
      branchMessages: inheritedPrefix,
      branchUsageTokens: 0, // Branch tracks its OWN incremental exploratory usage separately
      mainUsageTokens,
      branchIsolatedFromMain: true,
      updatedAt: now,
    };

    this.forkWorkspaces.set(operationId, workspace);
    const version = this.bumpTenantVersion(params.tenantId);
    return { workspace, version };
  }

  /**
   * Appends exploratory messages ONLY to the forked branch; main thread remains 100% untouched.
   */
  appendBranchMessage(params: {
    tenantId: string;
    operationId: string;
    role: 'user' | 'assistant';
    content: string;
    tokensUsed: number;
    now?: string;
  }): { workspace: ForkedBranchWorkspace; message: BranchMessageEntry; version: number } {
    const workspace = this.forkWorkspaces.get(params.operationId);
    if (!workspace || workspace.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Fork workspace not found',
        404,
      );
    }
    const now = params.now ?? new Date().toISOString();
    const lastTurn =
      workspace.branchMessages[workspace.branchMessages.length - 1]?.turnIndex ??
      workspace.forkFromTurnIndex;
    const message: BranchMessageEntry = {
      messageId: `bmsg_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      turnIndex: lastTurn + 1,
      role: params.role,
      content: params.content,
      tokensUsed: Math.max(0, Math.trunc(params.tokensUsed)),
      createdAt: now,
    };
    workspace.branchMessages.push(message);
    workspace.branchUsageTokens += message.tokensUsed;
    workspace.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { workspace, message, version };
  }

  /**
   * Explicitly adopts ONLY selected branch diffs into the main thread, creating a new main version.
   */
  adoptBranchDiffToMain(params: {
    tenantId: string;
    operationId: string;
    actorId: string;
    selectedMessageIds: string[];
    diffSummary: string;
    applicabilityConditions: string;
    now?: string;
  }): { workspace: ForkedBranchWorkspace; newMainVersion: number; version: number } {
    const workspace = this.forkWorkspaces.get(params.operationId);
    if (!workspace || workspace.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Fork workspace not found',
        404,
      );
    }
    if (params.selectedMessageIds.length === 0) {
      throw new SessionEnhanceError(
        'EMPTY_ADOPTION_SELECTION',
        'Must explicitly select at least one branch message/diff to adopt into main',
        422,
      );
    }

    const selectedMessages = params.selectedMessageIds.map((id) => {
      const found = workspace.branchMessages.find((m) => m.messageId === id);
      if (!found) {
        throw new SessionEnhanceError(
          'RESOURCE_NOT_FOUND',
          `Selected branch messageId "${id}" does not exist in forked branch`,
          404,
        );
      }
      return found;
    });

    const currentSnapshot = workspace.mainVersionHistory.find(
      (v) => v.version === workspace.mainActiveVersion,
    );
    if (!currentSnapshot) {
      throw new SessionEnhanceError(
        'INVALID_VERSION_ROLLBACK',
        'Active main thread version snapshot missing',
        409,
      );
    }

    const now = params.now ?? new Date().toISOString();
    const newMainVersion = workspace.mainVersionHistory.length + 1;
    const adoptedMessage: BranchMessageEntry = {
      messageId: `adopt_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      turnIndex:
        (currentSnapshot.messages[currentSnapshot.messages.length - 1]
          ?.turnIndex ?? 0) + 1,
      role: 'assistant',
      content: `[采用备选分支 ${workspace.branchConversationId}] ${params.diffSummary}（适用条件：${params.applicabilityConditions}；来源消息：${selectedMessages.map((m) => m.messageId).join(', ')}）`,
      tokensUsed: 0,
      createdAt: now,
    };

    const nextSnapshot: MainThreadVersionSnapshot = {
      version: newMainVersion,
      messages: [...currentSnapshot.messages, adoptedMessage],
      adoptedDiffs: [
        ...currentSnapshot.adoptedDiffs,
        {
          adoptionId: `adp_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          sourceBranchId: workspace.branchConversationId,
          selectedMessageIds: selectedMessages.map((m) => m.messageId),
          diffSummary: params.diffSummary,
          applicabilityConditions: params.applicabilityConditions,
          adoptedByActorId: params.actorId,
          adoptedAt: now,
        },
      ],
      usageTokens: currentSnapshot.usageTokens,
      createdAt: now,
    };

    workspace.mainVersionHistory.push(nextSnapshot);
    workspace.mainActiveVersion = newMainVersion;
    workspace.updatedAt = now;

    const version = this.bumpTenantVersion(params.tenantId);
    return { workspace, newMainVersion, version };
  }

  rollbackMainThreadVersion(params: {
    tenantId: string;
    operationId: string;
    targetVersion: number;
    now?: string;
  }): { workspace: ForkedBranchWorkspace; activeSnapshot: MainThreadVersionSnapshot; version: number } {
    const workspace = this.forkWorkspaces.get(params.operationId);
    if (!workspace || workspace.contract.tenantId !== params.tenantId) {
      throw new SessionEnhanceError(
        'RESOURCE_NOT_FOUND',
        'Fork workspace not found',
        404,
      );
    }
    const targetSnapshot = workspace.mainVersionHistory.find(
      (v) => v.version === params.targetVersion,
    );
    if (!targetSnapshot) {
      throw new SessionEnhanceError(
        'INVALID_VERSION_ROLLBACK',
        `Target main version ${params.targetVersion} does not exist`,
        404,
      );
    }
    workspace.mainActiveVersion = targetSnapshot.version;
    workspace.updatedAt = params.now ?? new Date().toISOString();

    const version = this.bumpTenantVersion(params.tenantId);
    return { workspace, activeSnapshot: targetSnapshot, version };
  }

  getForkWorkspace(
    tenantId: string,
    operationId: string,
  ): ForkedBranchWorkspace | null {
    const ws = this.forkWorkspaces.get(operationId);
    if (!ws || ws.contract.tenantId !== tenantId) return null;
    return ws;
  }

  // --------------------------------------------------------------------------
  // Tenant Inspection Summary (for GET /api/v1/session-tools)
  // --------------------------------------------------------------------------

  getTenantSnapshot(tenantId: string) {
    return {
      retainToolHandoffs: this.listRetainToolHandoffs(tenantId),
      previewBatches: Array.from(this.previewBatches.values()).filter(
        (b) => b.tenantId === tenantId,
      ),
      offScreenDiffs: Array.from(this.offScreenDiffs.values()).filter(
        (d) => d.tenantId === tenantId,
      ),
      crossBotVerifications: Array.from(
        this.crossBotVerifications.values(),
      ).filter((v) => v.contract.tenantId === tenantId),
      compressions: Array.from(this.compressions.values()).filter(
        (c) => c.contract.tenantId === tenantId,
      ),
      forkWorkspaces: Array.from(this.forkWorkspaces.values()).filter(
        (f) => f.contract.tenantId === tenantId,
      ),
      version: this.getTenantVersion(tenantId),
    };
  }
}

declare global {
  var __opcorbitSessionEnhanceP2Engine: SessionEnhanceP2Engine | undefined;
}

export function getSessionEnhanceP2Engine(): SessionEnhanceP2Engine {
  if (!globalThis.__opcorbitSessionEnhanceP2Engine) {
    globalThis.__opcorbitSessionEnhanceP2Engine = new SessionEnhanceP2Engine();
  }
  return globalThis.__opcorbitSessionEnhanceP2Engine;
}

export function resetSessionEnhanceP2Engine(): SessionEnhanceP2Engine {
  globalThis.__opcorbitSessionEnhanceP2Engine = new SessionEnhanceP2Engine();
  return globalThis.__opcorbitSessionEnhanceP2Engine;
}
