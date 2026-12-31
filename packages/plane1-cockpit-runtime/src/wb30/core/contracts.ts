/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-I0 Frozen Core Contracts.
 * Immutable primitives, error taxonomy, Wave A (A1-A4) and Wave B (B1-B4) DTOs.
 */

export const WB30_CONTRACT_VERSION = 'wb30-be-v1' as const;
export const WB30_ROUTE_PREFIX = '/api/plane1/ip01/wb30' as const;
export const WB30_BASE_MAIN_SHA = '7f64e7d1486854ff2f9d43ec349cba99b03c4776' as const;
export const WB30_OFFLINE_EXECUTION_CHANNEL = 'offline-stub' as const;
export const WB30_DEFAULT_TIMEZONE = 'Asia/Shanghai' as const;
export const WB30_BYOS_INTERNAL_SELF_USE_BANNER =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

// ---------------------------------------------------------------------------
// 1. Common Security Primitives
// ---------------------------------------------------------------------------

/**
 * Explicitly distinguishes personal space from project space.
 * Never simulate personal space with an empty projectId.
 */
export type Wb30PersonalSpace = Readonly<{
  kind: 'personal';
}>;

export type Wb30ProjectSpace = Readonly<{
  kind: 'project';
  projectId: string;
}>;

export type Wb30Space = Wb30PersonalSpace | Wb30ProjectSpace;

export type Wb30Ref = Readonly<{
  space: Wb30Space;
  botId: string;
  conversationId: string;
  messageId: string;
  revision: string;
}>;

export type Wb30ActorRole = 'owner' | 'member' | 'reviewer' | 'readonly';

/**
 * Always derived from the server-verified session — never trusted from client payloads.
 */
export type Wb30ActorContext = Readonly<{
  tenantId: string;
  actorId: string;
  role: Wb30ActorRole;
  deploymentId: string;
  bootGeneration: number;
  policyEpoch: number;
  controlEpoch: number;
}>;

export type Wb30Cmd = Readonly<{
  operationId: string;
  space: Wb30Space;
  expectedRevision: string | null;
  expectedPolicyEpoch: number;
}>;

export type Wb30Receipt = Readonly<{
  operationId: string;
  resourceId: string;
  revision: string;
  receiptId: string;
  persistedAt: string;
  serverVerified: true;
}>;

export type Wb30OperationState = 'pending' | 'committed' | 'rejected' | 'unknown';

export type Wb30ErrorCode =
  | 'VALIDATION_ERROR'
  | 'CAPABILITY_UNSUPPORTED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'READ_ONLY_ROLE'
  | 'ACTOR_REVOKED'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  | 'DECISION_RECEIPT_UNVERIFIED'
  | 'OPERATION_PENDING'
  | 'LOCKED_PENDING_REVIEW';

export type Wb30ErrorHttpStatus = 400 | 401 | 403 | 404 | 409 | 422 | 423;
export type Wb30SuccessHttpStatus = 200 | 201 | 202;
export type Wb30HttpStatus = Wb30SuccessHttpStatus | Wb30ErrorHttpStatus;

export const WB30_ERROR_HTTP_STATUS = Object.freeze({
  VALIDATION_ERROR: 400,
  CAPABILITY_UNSUPPORTED: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  READ_ONLY_ROLE: 403,
  ACTOR_REVOKED: 403,
  NOT_FOUND: 404,
  REVISION_CONFLICT: 409,
  IDEMPOTENCY_PAYLOAD_MISMATCH: 409,
  DECISION_RECEIPT_UNVERIFIED: 409,
  OPERATION_PENDING: 409,
  LOCKED_PENDING_REVIEW: 423,
} as const satisfies Record<Wb30ErrorCode, Wb30ErrorHttpStatus>);

export type Wb30Error = Readonly<{
  code: Wb30ErrorCode;
  httpStatus: Wb30ErrorHttpStatus;
  message: string;
  retryable: boolean;
  details?: Readonly<Record<string, unknown>>;
  currentRevision?: string | null;
  operationId?: string;
}>;

export type Wb30Result<T> =
  | Readonly<{
      ok: true;
      httpStatus: Wb30SuccessHttpStatus;
      data: T;
      replayed?: boolean;
    }>
  | Readonly<{
      ok: false;
      httpStatus: Wb30ErrorHttpStatus;
      error: Wb30Error;
    }>;

export type Wb30OperationRecord =
  | Readonly<{
      operationId: string;
      state: 'pending';
      action?: string;
      resourceId?: string;
      revision?: string;
      updatedAt: string;
    }>
  | Readonly<{
      operationId: string;
      state: 'committed';
      action?: string;
      receipt: Wb30Receipt;
      resourceId: string;
      revision: string;
      updatedAt: string;
    }>
  | Readonly<{
      operationId: string;
      state: 'rejected';
      action?: string;
      errorCode: Wb30ErrorCode;
      httpStatus: Wb30ErrorHttpStatus;
      reason: string;
      retryable: boolean;
      resourceId?: string;
      revision?: string;
      updatedAt: string;
    }>
  | Readonly<{
      operationId: string;
      state: 'unknown';
      reason?: string;
      retryable?: boolean;
      updatedAt: string;
    }>;

export type Wb30AuditOutcome = 'committed' | 'rejected' | 'denied';

/**
 * Sanitized metadata-only audit entry.
 * Credentials and private chat message bodies are strictly forbidden here.
 */
export type Wb30AuditRecord = Readonly<{
  auditId: string;
  tenantId: string;
  actorId: string;
  actorRole: Wb30ActorRole;
  deploymentId: string;
  bootGeneration: number;
  policyEpoch: number;
  controlEpoch: number;
  operationId: string;
  action: string;
  space: Wb30Space;
  resourceId: string | null;
  revision: string | null;
  outcome: Wb30AuditOutcome;
  errorCode: Wb30ErrorCode | null;
  metadata: Readonly<Record<string, unknown>>;
  createdAt: string;
}>;

export type Wb30OutboxEvent = Readonly<{
  eventId: string;
  tenantId: string;
  actorId: string;
  operationId: string;
  seq: number;
  eventType: string;
  space: Wb30Space;
  resourceId: string;
  revision: string;
  dedupeKey: string;
  payload: Readonly<Record<string, unknown>>;
  createdAt: string;
}>;

export function wb30Ok<T>(
  data: T,
  httpStatus: Wb30SuccessHttpStatus = 200,
  replayed?: boolean,
): Wb30Result<T> {
  if (replayed === undefined) {
    return Object.freeze({ ok: true, httpStatus, data });
  }
  return Object.freeze({ ok: true, httpStatus, data, replayed });
}

export function wb30Err<T = never>(
  code: Wb30ErrorCode,
  message: string,
  options?: Readonly<{
    httpStatus?: Wb30ErrorHttpStatus;
    retryable?: boolean;
    details?: Readonly<Record<string, unknown>>;
    currentRevision?: string | null;
    operationId?: string;
  }>,
): Wb30Result<T> {
  const httpStatus = options?.httpStatus ?? WB30_ERROR_HTTP_STATUS[code];
  const retryable = options?.retryable ?? code === 'OPERATION_PENDING';
  const error: Wb30Error = Object.freeze({
    code,
    httpStatus,
    message,
    retryable,
    ...(options?.details !== undefined ? { details: options.details } : {}),
    ...(options?.currentRevision !== undefined ? { currentRevision: options.currentRevision } : {}),
    ...(options?.operationId !== undefined ? { operationId: options.operationId } : {}),
  });
  return Object.freeze({ ok: false, httpStatus, error });
}

// ---------------------------------------------------------------------------
// 2. Wave A1 · THREAD (C01 / C02 / C04 · closes F1 / F5 / F6)
// ---------------------------------------------------------------------------

/**
 * Separates configured model label from the actual execution channel (F6).
 */
export type Wb30ExecutionChannel =
  | 'offline-stub'
  | 'byok'
  | 'n1x_vllm'
  | 'byos_internal_self_use';

export type Wb30QuoteRef = Readonly<{
  ref: Wb30Ref;
  excerpt: string;
}>;

export type Wb30MessageInput = Readonly<{
  text: string;
  attachmentIds: readonly string[];
  contextRevision?: string | null;
  quoteRefs: readonly Wb30QuoteRef[];
}>;

export type CreateConversationCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    draftId: string;
    firstMessage: Wb30MessageInput;
    modelRevision: string;
  }>;

export type CreateConversationResult = Readonly<{
  receipt: Wb30Receipt;
  conversationId: string;
  messageId: string;
  runId: string;
  requestId: string;
  botRevision: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  executionModeBanner?: string;
}>;

export type CreateTurnCmd = Wb30Cmd &
  Readonly<{
    conversationId: string;
    botId: string;
    draftId?: string;
    message: Wb30MessageInput;
    modelRevision: string;
  }>;

export type CreateTurnResult = Readonly<{
  receipt: Wb30Receipt;
  conversationId: string;
  messageId: string;
  runId: string;
  requestId: string;
  botRevision: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
}>;

/**
 * Explicitly distinguishes linkKey, sourceMessageId, and replyMessageId (closes F3).
 */
export type Wb30SourceLink = Readonly<{
  linkKey: string;
  sourceMessageId: string;
  replyMessageId: string;
  targetRef: Wb30Ref;
}>;

export type Wb30ConversationMessage = Readonly<{
  ref: Wb30Ref;
  role: 'user' | 'assistant' | 'system';
  authorId: string;
  text: string;
  createdAt: string;
  requestId: string | null;
  runId: string | null;
  attachmentIds: readonly string[];
  contextRevision: string | null;
  quoteRefs: readonly Wb30QuoteRef[];
  bookmarked?: boolean;
}>;

export type Wb30BranchSummary = Readonly<{
  branchId: string;
  conversationId: string;
  label: string;
  parentConversationId: string;
  sourceRef: Wb30Ref;
  createdAt: string;
}>;

export type Wb30ArtifactVisibility =
  | 'project_members'
  | 'project_admins'
  | 'private_personal';

export type Wb30ArtifactLinkSummary = Readonly<{
  artifactId: string;
  revision: string;
  title: string;
  sourceMessageId: string;
  targetProjectId: string;
  visibility: Wb30ArtifactVisibility;
}>;

export type GetConversationResult = Readonly<{
  conversationId: string;
  space: Wb30Space;
  botId: string;
  botRevision: string;
  revision: string;
  title: string;
  messages: readonly Wb30ConversationMessage[];
  sourceLinks: readonly Wb30SourceLink[];
  branches: readonly Wb30BranchSummary[];
  artifactRefs: readonly Wb30ArtifactLinkSummary[];
  updatedAt: string;
}>;

export type CreateBranchCmd = Wb30Cmd &
  Readonly<{
    parentConversationId: string;
    sourceRef: Wb30Ref;
    sourceVersion: string;
    selectedMessageIds: readonly string[];
    label?: string;
  }>;

export type CreateBranchResult = Readonly<{
  receipt: Wb30Receipt;
  branchId: string;
  conversationId: string;
  parentConversationId: string;
  sourceRef: Wb30Ref;
  includedMessageIds: readonly string[];
}>;

export type Wb30RunState =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'stopping'
  | 'stopped'
  | 'stop_failed'
  | 'completed'
  | 'failed';

export type Wb30RunStep = Readonly<{
  id: string;
  title: string;
  detail?: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  startedAt?: string;
  endedAt?: string;
}>;

export type Wb30RunUsage =
  | Readonly<{
      state: 'pending' | 'unavailable';
      reason: string;
    }>
  | Readonly<{
      state: 'confirmed';
      requestId: string;
      receiptId: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costCents: number | null;
      currency: string | null;
    }>;

export type GetRunResult = Readonly<{
  runId: string;
  requestId: string;
  ref: Wb30Ref;
  revision: string;
  state: Wb30RunState;
  steps: readonly Wb30RunStep[];
  startedAt: string;
  endedAt: string | null;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  usage: Wb30RunUsage;
  stopReceiptId: string | null;
  failureReason?: string | null;
}>;

export type StopRunCmd = Wb30Cmd &
  Readonly<{
    runId: string;
    reason: string;
  }>;

export type StopRunResult = Readonly<{
  receipt: Wb30Receipt;
  runId: string;
  state: Wb30RunState;
  stopReceiptId: string | null;
  alreadyTerminal: boolean;
}>;

/**
 * Resolution contract for F1 (`resolveUnconfirmed`):
 * Must bind `operationId + resourceId + revision` — never unlock by matching message text.
 */
export type Wb30UnconfirmedSubmissionResolution =
  | Readonly<{
      operationId: string;
      state: 'committed';
      resourceId: string;
      revision: string;
      receipt: Wb30Receipt;
    }>
  | Readonly<{
      operationId: string;
      state: 'rejected';
      errorCode: Wb30ErrorCode;
      reason: string;
      retryable: boolean;
    }>
  | Readonly<{
      operationId: string;
      state: 'pending' | 'unknown';
      reason?: string;
    }>;

// ---------------------------------------------------------------------------
// 3. Wave A2 · HOME (H01 / H02 + 409 recovery · closes F2)
// ---------------------------------------------------------------------------

export type GetHomeQuery = Readonly<{
  day: string;
  tz: string;
}>;

export type Wb30HomeBrief = Readonly<{
  reportId: string;
  revision: string;
  updatedAt: string;
  authorId: string;
  title?: string;
}>;

export type Wb30HomeTaskItem = Readonly<{
  taskId: string;
  revision: string;
  space: Wb30Space;
  title: string;
  dueDay: string | null;
  dueTime?: string | null;
  done: boolean;
  sourceRef?: Wb30Ref | null;
  updatedAt: string;
}>;

export type Wb30HomeDecisionState =
  | 'pending'
  | 'needs_evidence'
  | 'deferred'
  | 'verifying'
  | 'resolved';

export type Wb30HomeDecisionItem = Readonly<{
  decisionId: string;
  botId: string;
  space: Wb30Space;
  decisionVersion: number;
  revision: string;
  policyEpoch: number;
  title: string;
  summary: string;
  state: Wb30HomeDecisionState;
  unread: boolean;
  deferred: boolean;
  deferredUntil?: string | null;
  dueDay?: string | null;
  hasVerifiedOriginalSource: boolean;
  updatedAt: string;
}>;

export type GetHomeResult = Readonly<{
  asOf: string;
  day: string;
  tz: string;
  brief: Wb30HomeBrief | null;
  unreadCount: number;
  pendingDecisions: number;
  todayDue: number;
  tasks: readonly Wb30HomeTaskItem[];
  decisions: readonly Wb30HomeDecisionItem[];
}>;

export type SetTaskCompletionCmd = Wb30Cmd &
  Readonly<{
    taskId: string;
    done: boolean;
  }>;

export type SetTaskCompletionResult = Readonly<{
  receipt: Wb30Receipt;
  taskId: string;
  done: boolean;
  revision: string;
}>;

/**
 * Discriminated union closing F2:
 * Only a server-verified original source may be displayed as the original request;
 * summaries must never masquerade as original requests.
 */
export type GetDecisionSourceResult =
  | Readonly<{
      status: 'verified';
      decisionId: string;
      decisionVersion: number;
      originalSource: Wb30Ref;
      authorId: string;
      createdAt: string;
      text: string;
    }>
  | Readonly<{
      status: 'unavailable';
      decisionId: string;
      reason: string;
    }>;

export type SetDecisionDeferralCmd = Wb30Cmd &
  Readonly<{
    decisionId: string;
    deferred: boolean;
    until?: string | null;
  }>;

export type SetDecisionDeferralResult = Readonly<{
  receipt: Wb30Receipt;
  decisionId: string;
  deferred: boolean;
  until: string | null;
  decisionStatePreserved: true;
}>;

/**
 * Reconciles 409 DECISION_RECEIPT_UNVERIFIED via GET /operations/:id + original decision.
 */
export type DecisionReconcileResult =
  | Readonly<{
      status: 'committed';
      operationId: string;
      decisionId: string;
      decisionVersion: number;
      selectedOptionIds: readonly string[];
      receipt: Wb30Receipt;
    }>
  | Readonly<{
      status: 'rejected';
      operationId: string;
      decisionId: string;
      decisionVersion: number;
      currentDecisionVersion: number;
      decisionStillAnswerable: boolean;
      versionChanged: boolean;
      canResetChallengeAndReconfirm: boolean;
      reason: string;
      retryable: boolean;
    }>
  | Readonly<{
      status: 'pending' | 'unknown';
      operationId: string;
      decisionId: string;
      currentDecisionVersion: number;
      versionChanged: boolean;
      keepLocked: true;
      reason: string;
    }>;

// ---------------------------------------------------------------------------
// 4. Wave A3 · EVIDENCE (C03 / C05 / C13 + C02 Artifacts · closes F3)
// ---------------------------------------------------------------------------

export type Wb30AttachmentRange =
  | Readonly<{ kind: 'rows'; from: number; to: number }>
  | Readonly<{ kind: 'cells'; a1: string }>;

export type Wb30AttachmentSelectionSpec = Readonly<{
  attachmentId: string;
  fileRevision: string;
  sheet: string;
  range: Wb30AttachmentRange;
}>;

export type Wb30AttachmentProcessingStatus =
  | 'ready'
  | 'processing'
  | 'failed'
  | 'unavailable';

export type CreateAttachmentCmd = Wb30Cmd &
  Readonly<{
    conversationId?: string | null;
    name: string;
    mimeType: string;
    sizeBytes: number;
    contentSha256: string;
    sheets?: readonly Readonly<{ sheet: string; totalRows: number }>[];
  }>;

export type CreateAttachmentResult = Readonly<{
  receipt: Wb30Receipt;
  attachmentId: string;
  fileRevision: string;
  name: string;
  availableSelections: readonly Wb30AttachmentSelectionSpec[];
  status: Wb30AttachmentProcessingStatus;
}>;

export type Wb30EvidenceCitation = Readonly<{
  id: string;
  ordinal: number;
  linkKey: string;
  targetMessageId: string;
  attachmentId: string;
  fileRevision: string;
  sheet: string;
  range: Wb30AttachmentRange;
  available: boolean;
  locationLabel?: string;
  fact?: string;
  unavailableReason?: string;
}>;

export type GetMessageEvidenceResult = Readonly<{
  ref: Wb30Ref;
  targetMessageId: string;
  sourceLinkKey: string | null;
  facts: readonly string[];
  judgments: readonly string[];
  gaps: readonly string[];
  citations: readonly Wb30EvidenceCitation[];
  answerComplete: boolean;
}>;

export type GetAttachmentSelectionResult =
  | Readonly<{
      available: true;
      attachmentId: string;
      fileRevision: string;
      sheet: string;
      range: Wb30AttachmentRange;
      rows: readonly Readonly<{ rowNumber: number; values: readonly string[] }>[];
    }>
  | Readonly<{
      available: false;
      attachmentId: string;
      fileRevision: string;
      sheet: string;
      range: Wb30AttachmentRange;
      reason: string;
    }>;

export type Wb30KnowledgeContextRef = Readonly<{
  knowledgeId: string;
  revision: string;
  scope: Wb30Space;
}>;

export type StageContextCmd = Wb30Cmd &
  Readonly<{
    conversationId: string;
    botId: string;
    messageIds: readonly string[];
    selections: readonly Wb30AttachmentSelectionSpec[];
    knowledgeRefs: readonly Wb30KnowledgeContextRef[];
    noTransfer?: boolean;
  }>;

export type StageContextResult = Readonly<{
  receipt: Wb30Receipt;
  contextRevision: string;
  conversationId: string;
  messageIds: readonly string[];
  selections: readonly Wb30AttachmentSelectionSpec[];
  knowledgeRefs: readonly Wb30KnowledgeContextRef[];
  noTransfer: boolean;
}>;

export type CreateBookmarkCmd = Wb30Cmd &
  Readonly<{
    source: Wb30Ref;
    targetMessageId: string;
    sourceLinkKey?: string | null;
    note?: string;
  }>;

export type CreateBookmarkResult = Readonly<{
  receipt: Wb30Receipt;
  bookmarkId: string;
  source: Wb30Ref;
  visibility: 'private_personal';
}>;

export type CreateArtifactCmd = Wb30Cmd &
  Readonly<{
    source: Wb30Ref;
    sourceVersion: string;
    targetProjectId: string;
    visibility: Wb30ArtifactVisibility;
    title: string;
    selectedExcerpt: string;
  }>;

export type GetArtifactResult = Readonly<{
  artifactId: string;
  revision: string;
  title: string;
  source: Wb30Ref;
  sourceVersion: string;
  targetProjectId: string;
  visibility: Wb30ArtifactVisibility;
  selectedExcerpt: string;
  createdBy: string;
  createdAt: string;
}>;

export type Wb30PlanTaskPreview = Readonly<{
  taskId: string;
  title: string;
  ownerId: string | null;
  dueDate: string | null;
  scope: string;
}>;

export type Wb30PlanTaskItemIntent = Wb30PlanTaskPreview &
  Readonly<{
    idempotencyKey: string;
  }>;

export type Wb30PlanTaskItemOutcome = Readonly<{
  taskId: string;
  idempotencyKey: string;
  status: 'created' | 'failed' | 'draft';
  workItemId: string | null;
  receiptId: string | null;
  attemptCount: number;
  reason: string | null;
}>;

export type GetArtifactPlanResult = Readonly<{
  planId: string;
  planRevision: string;
  artifactId: string;
  artifactRevision: string;
  sourceRef: Wb30Ref;
  initialProjectId: string | null;
  tasks: readonly Wb30PlanTaskPreview[];
  initiallySelectedIds: readonly string[];
  carryIds: readonly string[];
}>;

/**
 * Aligns with frontend turn/types.ts `TaskBatchRequest` so partial retries only
 * re-submit failed rows while preserving created `workItemId` entries.
 */
export type CreatePlanTasksCmd = Wb30Cmd &
  Readonly<{
    planId: string;
    planRevision: string;
    sourceRef: Wb30Ref;
    targetProjectId: string;
    tasks: readonly Wb30PlanTaskItemIntent[];
    carryIds: readonly string[];
  }>;

export type CreatePlanTasksResult = Readonly<{
  receipt: Wb30Receipt;
  planId: string;
  planRevision: string;
  targetProjectId: string;
  items: readonly Wb30PlanTaskItemOutcome[];
  retainedDraftTaskIds: readonly string[];
}>;

export type GetPlanResult = Readonly<{
  planId: string;
  planRevision: string;
  artifactId: string;
  sourceRef: Wb30Ref;
  targetProjectId: string | null;
  items: readonly Wb30PlanTaskItemOutcome[];
  retainedDrafts: readonly Wb30PlanTaskPreview[];
  updatedAt: string;
}>;

// ---------------------------------------------------------------------------
// 5. Wave A4 · DIRECTORY (B06 / B07 / B08 · closes F4)
// ---------------------------------------------------------------------------

/**
 * Separates lifecycle, runtime, and explicit capabilities to close F4.
 */
export type BotLifecycleState =
  | 'active'
  | 'draft'
  | 'paused'
  | 'deactivated'
  | 'unknown';

export type BotRuntimeState =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'offline'
  | 'error'
  | 'blocked'
  | 'unknown';

export type BotCapabilities = Readonly<{
  canStart: boolean;
  canEdit: boolean;
  canPause: boolean;
  canResume: boolean;
  canCopy: boolean;
  unavailableReason?: string | null;
}>;

export type Wb30BotSummary = Readonly<{
  botId: string;
  space: Wb30Space;
  name: string;
  responsibility: string;
  botRevision: string;
  policyEpoch: number;
  lifecycle: BotLifecycleState;
  runtime: BotRuntimeState;
  capabilities: BotCapabilities;
  updatedAt: string;
}>;

export type GetBotsQuery = Readonly<{
  space: Wb30Space;
  query?: string;
}>;

export type GetBotsResult = Readonly<{
  space: Wb30Space;
  items: readonly Wb30BotSummary[];
  counts: Readonly<{
    active: number;
    draft: number;
    paused: number;
    deactivated: number;
    unknown: number;
    startable: number;
  }>;
}>;

export type Wb30BotTemplate = Readonly<{
  templateId: string;
  templateRevision: string;
  name: string;
  summary: string;
  systemPrompt: string;
  outputFormat: string;
}>;

export type GetBotTemplatesResult = Readonly<{
  items: readonly Wb30BotTemplate[];
}>;

export type Wb30BotOverviewConversation = Readonly<{
  conversationId: string;
  botId: string;
  space: Wb30Space;
  title: string;
  updatedAt: string;
}>;

export type Wb30BotOverviewWork = Readonly<{
  workItemId: string;
  conversationId: string;
  messageId: string | null;
  botId: string;
  space: Wb30Space;
  title: string;
  revision: string;
  updatedAt: string;
}>;

export type GetBotOverviewResult = Readonly<{
  bot: Wb30BotSummary;
  spaces: readonly Wb30Space[];
  conversationsBySpace: readonly Readonly<{
    space: Wb30Space;
    conversations: readonly Wb30BotOverviewConversation[];
  }>[];
  workBySpace: readonly Readonly<{
    space: Wb30Space;
    items: readonly Wb30BotOverviewWork[];
  }>[];
  defaultModelId?: string | null;
  modelRevision?: string | null;
  permissionRevision?: string | null;
  knowledgeRevision?: string | null;
}>;

export type Wb30BotPreviewMode = 'description' | 'template' | 'blank';

export type Wb30BotConfigDraft = Readonly<{
  name: string;
  responsibility: string;
  systemPrompt: string;
  outputFormat: string;
}>;

export type CreateBotPreviewCmd = Wb30Cmd &
  Readonly<{
    mode: Wb30BotPreviewMode;
    templateId?: string | null;
    templateRevision?: string | null;
    description?: string | null;
    draft?: Partial<Wb30BotConfigDraft>;
    requestOfflineConfigGeneration: boolean;
  }>;

export type CreateBotPreviewResult = Readonly<{
  receipt: Wb30Receipt;
  previewId: string;
  mode: Wb30BotPreviewMode;
  config: Wb30BotConfigDraft;
  configGenerationRequested: boolean;
  configGenerationRequestId: string | null;
}>;

export type CreateBotCmd = Wb30Cmd &
  Readonly<{
    previewId?: string | null;
    mode: Wb30BotPreviewMode;
    templateId?: string | null;
    templateRevision?: string | null;
    config: Wb30BotConfigDraft;
  }>;

export type CreateBotResult = Readonly<{
  receipt: Wb30Receipt;
  bot: Wb30BotSummary;
}>;

export type PauseBotCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    reason: string;
  }>;

export type PauseBotResult = Readonly<{
  receipt: Wb30Receipt;
  bot: Wb30BotSummary;
  revokedDelegations: number;
}>;

export type ResumeBotCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    authorizationConfirmed: true;
  }>;

export type ResumeBotResult = Readonly<{
  receipt: Wb30Receipt;
  bot: Wb30BotSummary;
  reauthorizedAt: string;
}>;

export type CopyBotCmd = Wb30Cmd &
  Readonly<{
    sourceBotId: string;
    targetSpace: Wb30Space;
    name: string;
    inheritance: 'structure_only';
  }>;

export type CopyBotResult = Readonly<{
  receipt: Wb30Receipt;
  bot: Wb30BotSummary;
  copiedCredentialsCount: 0;
  copiedDelegationsCount: 0;
  copiedHistoryCount: 0;
  copiedGrantsCount: 0;
}>;

// ---------------------------------------------------------------------------
// 6. Wave B · Partitioned-Revision Contracts (B1 ROLE / B2 ACCESS / B3 MODEL / B4 KNOWLEDGE)
// ---------------------------------------------------------------------------

export type Wb30BotPartitionRevisions = Readonly<{
  botRevision: string;
  permissionRevision: string;
  modelRevision: string;
  knowledgeRevision: string;
}>;

// B1 · ROLE (botRevision)
export type GetBotRoleResult = Readonly<{
  botId: string;
  botRevision: string;
  instruction: string;
  roleLabel: string;
  trialAvailable: boolean;
  updatedAt: string;
}>;

export type PatchBotRoleCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedBotRevision: string;
    draft: Readonly<{
      instruction: string;
      roleLabel: string;
    }>;
  }>;

export type PatchBotRoleResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  botRevision: string;
}>;

export type CreateBotTrialCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedBotRevision: string;
    draft: Readonly<{
      instruction: string;
      roleLabel: string;
    }>;
    input: string;
    isolation: 'profile-trial-only';
  }>;

export type CreateBotTrialResult = Readonly<{
  receipt: Wb30Receipt;
  trialId: string;
  requestId: string;
  draftRevision: string;
  reply: string;
  actualExecutionChannel: Wb30ExecutionChannel;
}>;

// B2 · ACCESS (permissionRevision)
export type Wb30ToolAccessMode = 'allow' | 'confirm' | 'deny';

export type Wb30BotSkillAccess = Readonly<{
  skillId: string;
  enabled: boolean;
  editable: boolean;
}>;

export type Wb30BotToolAccess = Readonly<{
  toolId: string;
  mode: Wb30ToolAccessMode;
  allowedModes: readonly Wb30ToolAccessMode[];
}>;

export type GetBotAccessResult = Readonly<{
  botId: string;
  permissionRevision: string;
  skills: readonly Wb30BotSkillAccess[];
  tools: readonly Wb30BotToolAccess[];
  locations: readonly Wb30Space[];
  effectiveGrantIds: readonly string[];
}>;

export type PatchBotAccessCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedPermissionRevision: string;
    skillChanges: readonly Readonly<{ skillId: string; enabled: boolean }>[];
    toolChanges: readonly Readonly<{ toolId: string; mode: Wb30ToolAccessMode }>[];
    locationSpaces: readonly Wb30Space[];
  }>;

export type PatchBotAccessResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  permissionRevision: string;
}>;

export type Wb30AccessAuditEntry = Readonly<{
  auditId: string;
  actorId: string;
  at: string;
  before: Readonly<Record<string, unknown>>;
  after: Readonly<Record<string, unknown>>;
  permissionRevision: string;
}>;

export type GetBotAccessAuditResult = Readonly<{
  botId: string;
  permissionRevision: string;
  entries: readonly Wb30AccessAuditEntry[];
}>;

// B3 · MODEL (modelRevision)
export type GetBotModelResult = Readonly<{
  botId: string;
  modelRevision: string;
  defaultModelId: string;
  connectionId: string;
  budgetCents: number | null;
  currency: string;
  billingOwner: string;
  unavailablePolicyId: string;
}>;

export type PatchBotModelCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedModelRevision: string;
    defaultModelId: string;
    connectionId: string;
    budgetCents: number | null;
    currency: string;
    billingOwner: string;
    unavailablePolicyId: string;
  }>;

export type PatchBotModelResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  modelRevision: string;
}>;

export type Wb30UsageLedgerEntry = Readonly<{
  requestId: string;
  runId: string;
  configuredModelId: string;
  actualExecutionChannel: Wb30ExecutionChannel;
  actualModelVersion: string;
  connectionId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costCents: number | null;
  currency: string | null;
  recordedAt: string;
}>;

export type GetBotUsageQuery = Readonly<{
  botId: string;
  from: string;
  to: string;
}>;

export type GetBotUsageResult = Readonly<{
  botId: string;
  modelRevision: string;
  from: string;
  to: string;
  entries: readonly Wb30UsageLedgerEntry[];
  knownCostCentsByCurrency: Readonly<Record<string, number>>;
  unknownCostRequestIds: readonly string[];
}>;

// B4 · KNOWLEDGE (knowledgeRevision)
export type Wb30PreferenceState = 'pending' | 'confirmed' | 'revoked';

export type Wb30BotLibraryRef = Readonly<{
  libraryId: string;
  revision: string;
  scope: Wb30Space;
  label: string;
}>;

export type Wb30BotPreferenceRecord = Readonly<{
  preferenceId: string;
  state: Wb30PreferenceState;
  scope: Wb30Space;
  sourceRef: Wb30Ref;
  sourceVersion: string;
  excerpt: string;
  revision: string;
  updatedAt: string;
}>;

export type GetBotKnowledgeResult = Readonly<{
  botId: string;
  knowledgeRevision: string;
  libraries: readonly Wb30BotLibraryRef[];
  preferences: readonly Wb30BotPreferenceRecord[];
}>;

export type PatchBotKnowledgeCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedKnowledgeRevision: string;
    libraryRefs: readonly Wb30BotLibraryRef[];
  }>;

export type PatchBotKnowledgeResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  knowledgeRevision: string;
}>;

export type CreateBotPreferenceCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    expectedKnowledgeRevision: string;
    sourceRef: Wb30Ref;
    sourceVersion: string;
    excerpt: string;
  }>;

export type CreateBotPreferenceResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  knowledgeRevision: string;
  preference: Wb30BotPreferenceRecord;
}>;

export type ConfirmBotPreferenceCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    preferenceId: string;
    expectedKnowledgeRevision: string;
    scope: Wb30Space;
  }>;

export type RevokeBotPreferenceCmd = Wb30Cmd &
  Readonly<{
    botId: string;
    preferenceId: string;
    expectedKnowledgeRevision: string;
    scope: Wb30Space;
  }>;

export type UpdateBotPreferenceStateResult = Readonly<{
  receipt: Wb30Receipt;
  botId: string;
  knowledgeRevision: string;
  preference: Wb30BotPreferenceRecord;
}>;
