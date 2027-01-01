/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wave A1 (THREAD) Domain Service & ThreadReadPort Implementation.
 *
 * Core invariants:
 * 1. `POST /conversations` ALWAYS mints an isolated new conversation B != A inside a single
 *    transaction after `BotPolicyPort.assertCanStart` + `ContextManifestPort` checks; never
 *    inserts into recent conversations before acceptance and never falls back to an existing thread.
 * 2. `POST /conversations/:cid/turns` strictly verifies `cid`, `botId`, space access,
 *    `expectedRevision`, `expectedPolicyEpoch`, `modelRevision`, and `operationId` idempotency.
 * 3. `GET /conversations/:cid` is 100% side-effect-free, enforces tenant/personal/project isolation,
 *    and explicitly separates `sourceMessageId` from `replyMessageId` in `sourceLinks`.
 * 4. `POST /conversations/:cid/branches` creates an independent branch containing ONLY explicitly
 *    authorized `selectedMessageIds` at the verified `sourceRef` and `sourceVersion`.
 * 5. `GET /runs/:runId` & `POST /runs/:runId/stop` drive the observable async `OfflineExecutorPort`
 *    (`running/waiting_input -> stopping -> stopped` with persistent `stopReceiptId`, `stop_failed`,
 *    or `completed` winning the race), maintaining exactly one usage ledger record per `requestId`
 *    without fabricating local cancellation receipts.
 */

import {
  WB30_BYOS_INTERNAL_SELF_USE_BANNER,
  executeIdempotentCommand,
  isValidWb30Identifier,
  parseRef,
  parseSpace,
  sanitizeWb30AuditMetadata,
  sha256Hex,
  wb30Err,
  wb30Ok,
  type AuditPort,
  type BotPolicyPort,
  type ClockPort,
  type ContextManifestPort,
  type CreateBranchCmd,
  type CreateBranchResult,
  type CreateConversationCmd,
  type CreateConversationResult,
  type CreateTurnCmd,
  type CreateTurnResult,
  type GetConversationResult,
  type GetRunResult,
  type OfflineExecutorObservation,
  type OfflineExecutorPort,
  type OperationStorePort,
  type OutboxPort,
  type StopRunCmd,
  type StopRunResult,
  type ThreadMessageSnapshot,
  type ThreadReadPort,
  type TransactionRunnerPort,
  type TransactionalStateSlice,
  type Wb30ActorContext,
  type Wb30ArtifactLinkSummary,
  type Wb30AttachmentSelectionSpec,
  type Wb30AuthorizeFn,
  type Wb30BranchSummary,
  type Wb30Cmd,
  type Wb30ConversationMessage,
  type Wb30ExecutionChannel,
  type Wb30KnowledgeContextRef,
  type Wb30QuoteRef,
  type Wb30Ref,
  type Wb30Result,
  type Wb30RunState,
  type Wb30RunStep,
  type Wb30RunUsage,
  type Wb30SourceLink,
  type Wb30Space,
  type Wb30UsageLedgerEntry,
} from '../core/index.ts';
import {
  parseCreateBranchCmd,
  parseCreateConversationCmd,
  parseCreateTurnCmd,
  parseStopRunCmd,
} from './validation.ts';

// ---------------------------------------------------------------------------
// Internal Stored State Models (Snapshot-Serializable for Restart Readback)
// ---------------------------------------------------------------------------

interface StoredMessage {
  readonly ref: Wb30Ref;
  readonly seq: number;
  readonly role: 'user' | 'assistant' | 'system';
  readonly authorId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly requestId: string | null;
  readonly runId: string | null;
  readonly sourceLinkKey: string | null;
  readonly sourceMessageId: string | null;
  readonly attachmentIds: readonly string[];
  readonly contextRevision: string | null;
  readonly quoteRefs: readonly Wb30QuoteRef[];
}

interface StoredConversation {
  readonly conversationId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly space: Wb30Space;
  readonly botId: string;
  readonly botRevision: string;
  readonly modelRevision: string;
  readonly revision: string;
  readonly versionSeq: number;
  readonly title: string;
  readonly parentConversationId: string | null;
  readonly messages: readonly StoredMessage[];
  readonly artifactRefs: readonly Wb30ArtifactLinkSummary[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface StoredBranch {
  readonly branchId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly conversationId: string;
  readonly parentConversationId: string;
  readonly space: Wb30Space;
  readonly botId: string;
  readonly label: string;
  readonly sourceRef: Wb30Ref;
  readonly sourceVersion: string;
  readonly selectedMessageIds: readonly string[];
  readonly createdAt: string;
}

interface StoredRun {
  readonly runId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly requestId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly space: Wb30Space;
  readonly botId: string;
  readonly botRevision: string;
  readonly modelRevision: string;
  readonly ref: Wb30Ref;
  readonly revision: string;
  readonly versionSeq: number;
  readonly state: Wb30RunState;
  readonly configuredModelId: string;
  readonly connectionId?: string;
  readonly actualExecutionChannel: Wb30ExecutionChannel;
  readonly actualModelVersion: string;
  readonly steps: readonly Wb30RunStep[];
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly stopReceiptId: string | null;
  readonly stopOperationId: string | null;
  readonly failureReason: string | null;
  readonly usage: Wb30RunUsage;
  readonly updatedAt: string;
}

export interface Wb30ThreadSnapshot {
  readonly version: 1;
  readonly conversations: readonly StoredConversation[];
  readonly branches: readonly StoredBranch[];
  readonly runs: readonly StoredRun[];
}

export type Wb30ThreadConversationSummary = Readonly<{
  conversationId: string;
  space: Wb30Space;
  botId: string;
  botRevision: string;
  revision: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}>;

export type Wb30WorkspaceSearchHit = Readonly<{
  conversationId: string;
  botId: string;
  id: string;
  timestamp: string;
  content: string;
}>;

export type Wb30ArtifactRefResolver = (
  actor: Wb30ActorContext,
  input: Readonly<{ conversationId: string; space: Wb30Space; botId: string }>,
) => Promise<readonly Wb30ArtifactLinkSummary[]>;

/**
 * Pure structural port for Wave B1 (`BotRoleSnapshotReadPort`) so A1 pins
 * `latestRunBotRevision` without importing the role slice directly.
 */
export interface ThreadBotRoleSnapshotPort {
  getCurrentRoleSnapshot(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space?: Wb30Space | null }>,
  ): Promise<Wb30Result<Readonly<{ botRevision: string }>>>;
}

/**
 * Pure structural port for Wave B2 (`AccessService.evaluateEffectiveToolAccess`)
 * so A1 enforces real-time tool access intersection without importing the access slice.
 */
export interface ThreadToolAccessPort {
  evaluateToolAccess(
    ctx: Readonly<{
      actor: Wb30ActorContext;
      space: Wb30Space;
      operationId?: string;
      actionName?: string;
      targetResourceId?: string;
    }>,
    botId: string,
    toolId: string,
  ): Promise<Wb30Result<unknown>>;
}

export type ThreadReservedBudgetInfo = Readonly<{
  modelRevisionSnapshot: string; configuredModelId: string; connectionId: string;
  billingOwner: string; currency: string; executionChannel?: Wb30ExecutionChannel;
}>;

export type ThreadExecutionBinding = Readonly<{
  connectionId: string; executionChannel: Wb30ExecutionChannel;
  configuredModelId: string; modelRevision: string; connectionAvailable: boolean;
}>;

export type ThreadModelBudgetSettleLiveMeta = Readonly<{
  cachedInputTokens?: number | null;
  actualModelVersion?: string;
  rawTokens?: Readonly<{ inputTokens: number | null; outputTokens: number | null; totalTokens: number | null }>;
  settlementReceiptId?: string;
}>;

export type Wb30LivePreparedRun = Readonly<{
  preparedId: string; connectionId: string; configuredModelId: string;
  executionChannel: 'byos_internal_self_use';
  releaseUnused(reason?: string): Promise<void> | void;
}>;

export type Wb30LivePrepareRunInput = Readonly<{
  tenantId: string; actorId: string; operationId: string; botId: string; space: Wb30Space;
  connectionId: string; configuredModelId: string; promptText: string;
  conversationId?: string; requestSignal?: AbortSignal;
}>;

export type Wb30LiveRunCompleteInput = Readonly<{
  runId: string; finalText: string; reportedModelId?: string | null;
  usage?: Readonly<{
    inputTokens: number | null; outputTokens: number | null;
    totalTokens: number | null; cachedInputTokens?: number | null;
  }> | null;
  endedAt?: string; receiptId?: string;
}>;

export type Wb30LiveRunFailInput = Readonly<{ runId: string; failureReason: string; endedAt?: string }>;

export type Wb30LiveRunStoppedInput = Readonly<{
  runId: string; stopReceiptId: string | null; endedAt: string;
  failed?: boolean; failureReason?: string | null;
}>;

export type Wb30LiveRunLaunchMeta = Readonly<{
  tenantId: string; actorId: string; conversationId: string; messageId: string;
  runId: string; requestId: string; botId: string; space: Wb30Space;
  connectionId: string; configuredModelId: string; promptText: string;
  callbacks: Readonly<{
    onComplete(result: Wb30LiveRunCompleteInput): Promise<void>;
    onFail(input: Wb30LiveRunFailInput): Promise<void>;
    onStopped(input: Wb30LiveRunStoppedInput): Promise<void>;
  }>;
}>;

export type Wb30LiveExecutorObservation = Readonly<{
  runId: string; state: Wb30RunState; actualExecutionChannel: 'byos_internal_self_use';
  actualModelVersion: string; usage: Wb30RunUsage; steps?: readonly Wb30RunStep[];
  stopReceiptId?: string | null; failureReason?: string | null; endedAt?: string | null;
}>;

export interface Wb30LiveExecutorPort {
  prepareRun(input: Wb30LivePrepareRunInput): Promise<Wb30Result<Wb30LivePreparedRun>>;
  launchPreparedRun(prepared: Wb30LivePreparedRun, meta: Wb30LiveRunLaunchMeta): void | Promise<void>;
  getRun(runId: string): Wb30LiveExecutorObservation | null | Promise<Wb30LiveExecutorObservation | null>;
  requestStop(
    runId: string,
    reason: string,
    callbacks: Readonly<{ onStopped(input: Wb30LiveRunStoppedInput): Promise<void> }>,
  ): Promise<Wb30Result<Readonly<{
    state: 'stopping' | 'stopped' | 'stop_failed' | 'completed' | 'failed';
    stopReceiptId?: string | null; endedAt?: string | null; failureReason?: string | null;
  }>>>;
}

/**
 * Pure structural port for Wave B3 (`ModelBudgetAndLedgerPort`) so A1 enforces
 * atomic budget reservation, blocks unavailable connections without silent fallback,
 * and records every run in the unique `(tenantId, requestId)` usage ledger.
 */
export interface ThreadModelBudgetPort {
  peekExecutionBinding?(
    actor: Wb30ActorContext,
    input: Readonly<{ botId: string; space: Wb30Space }>,
  ): Promise<ThreadExecutionBinding | null>;

  reserveForRun(
    actor: Wb30ActorContext,
    input: Readonly<{
      operationId: string;
      space: Wb30Space;
      expectedPolicyEpoch: number;
      botId: string;
      runId: string;
      requestId: string;
      modelRevision: string;
      actualExecutionChannel: Wb30ExecutionChannel;
      actualModelVersion: string;
      conversationId: string;
    }>,
  ): Promise<Wb30Result<ThreadReservedBudgetInfo | null>>;

  recordInitialUsage(
    actor: Wb30ActorContext,
    input: Readonly<{
      operationId: string;
      space: Wb30Space;
      expectedPolicyEpoch: number;
      botId: string;
      runId: string;
      requestId: string;
      conversationId: string;
      modelRevisionSnapshot: string;
      configuredModelId: string;
      actualExecutionChannel: Wb30ExecutionChannel;
      actualModelVersion: string;
      connectionId: string;
      billingOwner: string;
    }>,
  ): Promise<Wb30Result<void> | void>;

  settleOnTerminal?(
    actor: Wb30ActorContext,
    input: Readonly<{
      operationId: string;
      space: Wb30Space;
      expectedPolicyEpoch: number;
      botId: string;
      runId: string;
      requestId: string;
      conversationId: string;
      usage: Wb30RunUsage;
      runState: 'completed' | 'stopped' | 'failed';
    }>,
    liveMeta?: ThreadModelBudgetSettleLiveMeta,
  ): Promise<Wb30Result<void> | void>;

  releaseOnFailure?(
    actor: Wb30ActorContext,
    input: Readonly<{
      requestId: string; runId: string; botId: string; reason: string;
      space?: Wb30Space; expectedPolicyEpoch?: number; operationId?: string;
      runState?: 'stopped' | 'failed'; systemScoped?: boolean;
    }>,
  ): Promise<Wb30Result<void>>;
}

export type Wb30ConversationAttachmentSummary = Readonly<{
  attachmentId: string;
  fileRevision: string;
  name: string;
  status: 'ready' | 'processing' | 'failed' | 'unavailable';
  unavailableReason: string | null;
  availableSelections: readonly Wb30AttachmentSelectionSpec[];
}>;

export type Wb30ConversationContextMetadata = Readonly<{
  attachmentTransferAllowed: boolean;
  attachments: readonly Wb30ConversationAttachmentSummary[];
}>;

export type Wb30ConversationContextMetadataResolver = (
  actor: Wb30ActorContext,
  input: Readonly<{
    conversationId: string;
    space: Wb30Space;
    referencedAttachmentIds: readonly string[];
  }>,
) => Promise<Wb30ConversationContextMetadata>;

export type Wb30ThreadConversationResult = GetConversationResult &
  Readonly<{
    attachmentTransferAllowed?: boolean;
    attachments?: readonly Wb30ConversationAttachmentSummary[];
  }>;

export type Wb30ThreadRunResult = GetRunResult &
  Readonly<{
    botRevision: string;
    modelRevision: string;
  }>;

export interface Wb30ThreadServicePorts {
  readonly authorize: Wb30AuthorizeFn;
  readonly operationStore: OperationStorePort;
  readonly auditStore: AuditPort;
  readonly outboxStore: OutboxPort;
  readonly clock: ClockPort;
  readonly transactionRunner: TransactionRunnerPort;
  readonly botPolicy: BotPolicyPort;
  readonly contextManifest: ContextManifestPort;
  readonly offlineExecutor: OfflineExecutorPort;
  readonly liveExecutor?: Wb30LiveExecutorPort;
  readonly runOutsideTransaction?: <T>(fn: () => T) => T;
  readonly isInActiveTransaction?: () => boolean;
  readonly getRequestSignal?: () => AbortSignal | undefined;
  readonly roleSnapshotPort?: ThreadBotRoleSnapshotPort;
  readonly toolAccessPort?: ThreadToolAccessPort;
  readonly modelBudgetPort?: ThreadModelBudgetPort;
  readonly registerTransactionalSlice?: (slice: TransactionalStateSlice) => void;
  readonly initialSnapshot?: Wb30ThreadSnapshot;
  readonly listConversationArtifactRefs?: Wb30ArtifactRefResolver;
  readonly getConversationContextMetadata?: Wb30ConversationContextMetadataResolver;
  /** Optional channel override; defaults to the actual channel reported by offlineExecutor ('offline-stub'). */
  readonly executionChannel?: Wb30ExecutionChannel;
  /** Optional transactional slice name when multiple services share one host (default: 'wb30-thread'). */
  readonly sliceName?: string;
}

export type RecordAssistantReplyInput = Readonly<{
  conversationId: string;
  sourceMessageId: string;
  runId: string;
  requestId: string;
  text: string;
  messageId?: string;
  artifactRefs?: readonly Wb30ArtifactLinkSummary[];
}>;

export interface Wb30ThreadService extends ThreadReadPort {
  readonly readPort: ThreadReadPort;

  createConversation(
    actor: Wb30ActorContext,
    input: unknown,
  ): Promise<Wb30Result<CreateConversationResult>>;

  createTurn(
    actor: Wb30ActorContext,
    input: unknown,
    pathConversationId?: string,
  ): Promise<Wb30Result<CreateTurnResult>>;

  getConversation(
    actor: Wb30ActorContext,
    conversationId: string,
    query?: Readonly<{ spaceKind?: string; projectId?: string; botId?: string }>,
  ): Promise<Wb30Result<Wb30ThreadConversationResult>>;

  createBranch(
    actor: Wb30ActorContext,
    input: unknown,
    pathConversationId?: string,
  ): Promise<Wb30Result<CreateBranchResult>>;

  getRun(
    actor: Wb30ActorContext,
    runId: string,
  ): Promise<Wb30Result<Wb30ThreadRunResult>>;

  stopRun(
    actor: Wb30ActorContext,
    input: unknown,
    pathRunId?: string,
  ): Promise<Wb30Result<StopRunResult>>;

  /**
   * Read-only list of accepted conversations visible to the actor in the requested scope.
   * Rejected or unaccepted drafts NEVER appear here.
   */
  listRecentConversations(
    actor: Wb30ActorContext,
    filter?: Readonly<{ space?: Wb30Space; botId?: string }>,
  ): Promise<Wb30Result<readonly Wb30ThreadConversationSummary[]>>;

  /**
   * Read-only scoped full-text substring search over authorized conversation messages.
   * Enforces tenant, space, and personal-space owner isolation.
   */
  searchAuthorizedMessages(
    actor: Wb30ActorContext,
    input: Readonly<{ space: Wb30Space; query: string; limit?: number }>,
  ): Promise<Wb30Result<readonly Wb30WorkspaceSearchHit[]>>;

  /**
   * Read-only per-requestId usage ledger view (1 entry per unique requestId; ready for B3).
   */
  listUsageLedger(
    actor: Wb30ActorContext,
    filter?: Readonly<{ botId?: string; conversationId?: string }>,
  ): Promise<Wb30Result<readonly Wb30UsageLedgerEntry[]>>;

  /**
   * Read-only single usage entry lookup by requestId.
   */
  getUsageByRequestId(
    actor: Wb30ActorContext,
    requestId: string,
  ): Promise<Wb30Result<Wb30UsageLedgerEntry>>;

  /**
   * Persists an assistant reply explicitly linked to `sourceMessageId` (distinct from `replyMessageId`)
   * so `sourceLinks` and `ThreadReadPort` preserve exact source-to-reply lineage.
   */
  recordAssistantReply(
    actor: Wb30ActorContext,
    input: RecordAssistantReplyInput,
  ): Promise<Wb30Result<Wb30ConversationMessage>>;

  /**
   * Read-only count of accepted runs created in this tenant (never incremented by GET polling).
   */
  getRunCount(tenantId: string): number;

  /**
   * Read-only pinned botRevision for a specific run (immutable historical snapshot).
   */
  getRunBotRevision(tenantId: string, runId: string): string | null;

  /**
   * Read-only pinned botRevision of the most recently accepted run for a bot.
   */
  getLatestRunBotRevision(tenantId: string, botId: string): string | null;

  captureSnapshot(): Wb30ThreadSnapshot;
  restoreSnapshot(snapshot: Wb30ThreadSnapshot): void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function spacesEqual(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'personal' && b.kind === 'personal') {
    return true;
  }
  return a.kind === 'project' && b.kind === 'project' && a.projectId === b.projectId;
}

function buildConversationTitle(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= 48) {
    return singleLine || '新建对话';
  }
  return `${singleLine.slice(0, 47)}…`;
}

function extractCmdEnvelope(cmd: Wb30Cmd): Wb30Cmd {
  return Object.freeze({
    operationId: cmd.operationId,
    space: cmd.space,
    expectedRevision: cmd.expectedRevision,
    expectedPolicyEpoch: cmd.expectedPolicyEpoch,
  });
}

const ALLOWED_LIVE_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'live_launch_failed',
  'live_stop_failed',
  'live_execution_failed',
  'live_upstream_error',
  'live_executor_timeout',
  'live_executor_aborted',
  'live_stream_eof',
  'upstream_stream_eof',
  'upstream_process_error',
  'upstream_non_zero_exit',
  'upstream_timeout',
  'upstream_aborted',
  'runtime_restarted_before_completion',
  'actor_revoked_before_completion',
  'run_stopped',
  'stop_failed',
  'stop_timeout',
  'executor_shutdown',
  'server_shutdown',
  'user_cancelled',
  'model_binding_changed_before_commit',
  'channel_switched_to_live_byos',
  'live_byos_executor_disabled',
]);

function sanitizeLiveFailureReason(
  raw: string | null | undefined,
  fallback: string,
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return ALLOWED_LIVE_FAILURE_REASONS.has(trimmed) ? trimmed : fallback;
}

class LiveTxRollbackError extends Error {
  readonly result: Wb30Result<never>;
  constructor(result: Wb30Result<never>) {
    super(result.ok ? 'tx_rollback' : result.error.code);
    this.result = result;
  }
}

function isTerminalRunState(state: Wb30RunState): boolean {
  return (
    state === 'completed' ||
    state === 'stopped' ||
    state === 'failed' ||
    state === 'stop_failed'
  );
}

function mergeRunWithObservation(
  stored: StoredRun,
  obs: OfflineExecutorObservation | Wb30LiveExecutorObservation | null,
): Wb30ThreadRunResult {
  const lockedLiveTerminal =
    stored.actualExecutionChannel === 'byos_internal_self_use' && isTerminalRunState(stored.state);
  if (obs === null || lockedLiveTerminal) {
    const obsSteps = obs?.steps ?? [];
    return Object.freeze({
      runId: stored.runId,
      requestId: stored.requestId,
      ref: stored.ref,
      revision: stored.revision,
      botRevision: stored.botRevision,
      modelRevision: stored.modelRevision,
      state: stored.state,
      steps: stored.steps.length > 0 ? stored.steps : obsSteps,
      startedAt: stored.startedAt,
      endedAt: stored.endedAt,
      configuredModelId: stored.configuredModelId,
      actualExecutionChannel: stored.actualExecutionChannel,
      actualModelVersion: stored.actualModelVersion,
      usage: stored.usage,
      stopReceiptId: stored.state === 'stopped' ? stored.stopReceiptId : null,
      failureReason: stored.failureReason,
    });
  }

  // Completion wins races permanently; once stopping on live BYOS, stale non-terminal
  // observations (e.g. running) cannot downgrade the accepted stopping intent (PR58-C-10/G-02).
  const effectiveState: Wb30RunState =
    stored.state === 'completed'
      ? 'completed'
      : stored.actualExecutionChannel === 'byos_internal_self_use' &&
          stored.state === 'stopping' &&
          !isTerminalRunState(obs.state)
        ? 'stopping'
        : obs.state;
  const effectiveStopReceiptId =
    effectiveState === 'stopped' ? (obs.stopReceiptId ?? stored.stopReceiptId) : null;
  const effectiveUsage: Wb30RunUsage =
    obs.usage.state === 'confirmed' ? obs.usage : stored.usage;
  const obsSteps = obs.steps ?? [];

  return Object.freeze({
    runId: stored.runId,
    requestId: stored.requestId,
    ref: stored.ref,
    revision: stored.revision,
    botRevision: stored.botRevision,
    modelRevision: stored.modelRevision,
    state: effectiveState,
    steps: obsSteps.length > 0 ? obsSteps : stored.steps,
    startedAt: stored.startedAt,
    endedAt: obs.endedAt ?? stored.endedAt,
    configuredModelId: stored.configuredModelId,
    actualExecutionChannel: stored.actualExecutionChannel,
    actualModelVersion: obs.actualModelVersion || stored.actualModelVersion,
    usage: effectiveUsage,
    stopReceiptId: effectiveStopReceiptId,
    failureReason: obs.failureReason ?? stored.failureReason,
  });
}

function toUsageLedgerEntry(
  runView: GetRunResult,
  recordedAt: string,
  connectionId?: string,
): Wb30UsageLedgerEntry {
  const resolvedConnectionId =
    connectionId ??
    (runView.actualExecutionChannel === 'offline-stub'
      ? 'conn-offline-stub'
      : `conn-${runView.actualExecutionChannel}`);
  const confirmed = runView.usage.state === 'confirmed' ? runView.usage : null;
  return Object.freeze({
    requestId: runView.requestId,
    runId: runView.runId,
    configuredModelId: runView.configuredModelId,
    actualExecutionChannel: runView.actualExecutionChannel,
    actualModelVersion: runView.actualModelVersion,
    connectionId: resolvedConnectionId,
    inputTokens: confirmed ? confirmed.inputTokens : null,
    outputTokens: confirmed ? confirmed.outputTokens : null,
    totalTokens: confirmed ? confirmed.totalTokens : null,
    costCents: confirmed ? confirmed.costCents : null,
    currency: confirmed ? confirmed.currency : null,
    recordedAt,
  });
}

function toConversationMessage(msg: StoredMessage): Wb30ConversationMessage {
  return Object.freeze({
    ref: msg.ref,
    role: msg.role,
    authorId: msg.authorId,
    text: msg.text,
    createdAt: msg.createdAt,
    requestId: msg.requestId,
    runId: msg.runId,
    attachmentIds: msg.attachmentIds,
    contextRevision: msg.contextRevision,
    quoteRefs: msg.quoteRefs,
  });
}

function toThreadMessageSnapshot(msg: StoredMessage): ThreadMessageSnapshot {
  return Object.freeze({
    ref: msg.ref,
    role: msg.role,
    authorId: msg.authorId,
    text: msg.text,
    createdAt: msg.createdAt,
    runId: msg.runId,
    requestId: msg.requestId,
    attachmentIds: msg.attachmentIds,
    sourceLinkKey: msg.sourceLinkKey,
  });
}

// ---------------------------------------------------------------------------
// Factory: createThreadService
// ---------------------------------------------------------------------------

export function createThreadService(ports: Wb30ThreadServicePorts): Wb30ThreadService {
  const conversations = new Map<string, StoredConversation>();
  const branches = new Map<string, StoredBranch>();
  const runs = new Map<string, StoredRun>();
  const runIdByTenantRequest = new Map<string, string>();

  function tenantRequestKey(tenantId: string, requestId: string): string {
    return `${tenantId}\u0000${requestId}`;
  }

  function captureSnapshot(): Wb30ThreadSnapshot {
    return {
      version: 1,
      conversations: structuredClone(Array.from(conversations.values())),
      branches: structuredClone(Array.from(branches.values())),
      runs: structuredClone(Array.from(runs.values())),
    };
  }

  function restoreSnapshot(snapshot: Wb30ThreadSnapshot): void {
    conversations.clear();
    branches.clear();
    runs.clear();
    runIdByTenantRequest.clear();

    if (!snapshot || typeof snapshot !== 'object') {
      return;
    }

    for (const conv of structuredClone(snapshot.conversations ?? [])) {
      conversations.set(conv.conversationId, Object.freeze(conv));
    }
    for (const branch of structuredClone(snapshot.branches ?? [])) {
      branches.set(branch.branchId, Object.freeze(branch));
    }
    for (const run of structuredClone(snapshot.runs ?? [])) {
      runs.set(run.runId, Object.freeze(run));
      runIdByTenantRequest.set(tenantRequestKey(run.tenantId, run.requestId), run.runId);
    }
  }

  if (ports.initialSnapshot) {
    restoreSnapshot(ports.initialSnapshot);
  }

  if (ports.registerTransactionalSlice) {
    ports.registerTransactionalSlice({
      name: ports.sliceName ?? 'wb30-thread',
      captureSnapshot: () => captureSnapshot(),
      restoreSnapshot: (raw) => {
        if (raw && typeof raw === 'object') {
          restoreSnapshot(raw as Wb30ThreadSnapshot);
        }
      },
    });
  }

  // R2-N-03 + PR58-C-09/G-06 + R2 #4: One-shot cold-start convergence strictly AFTER
  // initialSnapshot & registerTransactionalSlice restore; restoreSnapshot stays pure for tx rollbacks.
  const convergeStrandedLiveRunsOnColdStart = (): void => {
    const nowIso = ports.clock.nowIso();
    for (const [runId, run] of runs.entries()) {
      if (run.actualExecutionChannel !== 'byos_internal_self_use') continue;
      if (run.state === 'running' || run.state === 'stopping') {
        const nextVersionSeq = run.versionSeq + 1;
        const convergedUsage: Wb30RunUsage =
          run.usage.state === 'confirmed'
            ? run.usage
            : Object.freeze({ state: 'unavailable', reason: 'runtime_restarted_before_completion' });
        runs.set(runId, Object.freeze({
          ...run, revision: `run-rev-${nextVersionSeq}`, versionSeq: nextVersionSeq, state: 'failed',
          stopReceiptId: null, failureReason: 'runtime_restarted_before_completion',
          usage: convergedUsage, endedAt: run.endedAt ?? nowIso, updatedAt: nowIso,
        }));
      } else if (
        (run.state === 'failed' || run.state === 'stopped' || run.state === 'stop_failed') &&
        run.usage.state === 'pending'
      ) {
        const nextVersionSeq = run.versionSeq + 1;
        const fallback =
          run.state === 'stopped' ? 'run_stopped' : run.state === 'stop_failed' ? 'live_stop_failed' : 'live_execution_failed';
        const reason = sanitizeLiveFailureReason(run.failureReason, fallback);
        runs.set(runId, Object.freeze({
          ...run, revision: `run-rev-${nextVersionSeq}`, versionSeq: nextVersionSeq,
          usage: Object.freeze({ state: 'unavailable', reason }),
          endedAt: run.endedAt ?? nowIso, updatedAt: nowIso,
        }));
      }
    }
  };
  convergeStrandedLiveRunsOnColdStart();

  const inFlightOperationKeys = new Map<string, Promise<void>>();
  async function withOperationKeySingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = inFlightOperationKeys.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    inFlightOperationKeys.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (inFlightOperationKeys.get(key) === chained) inFlightOperationKeys.delete(key);
    }
  }

  const runOutsideTx = <T>(fn: () => T): T => (ports.runOutsideTransaction ? ports.runOutsideTransaction(fn) : fn());
  const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const liveDisabledErr = (): Wb30Result<never> =>
    wb30Err('CAPABILITY_UNSUPPORTED', 'Live BYOS executor is disabled.', {
      details: { reason: 'live_byos_executor_disabled', upstreamHttpStatus: 422, upstreamCode: 'CAPABILITY_UNSUPPORTED' },
    });

  async function observeRun(stored: StoredRun): Promise<Wb30ThreadRunResult> {
    if (stored.actualExecutionChannel === 'byos_internal_self_use') {
      // PR58-C-10: Committed live terminal runs bypass liveExecutor.getRun completely.
      if (isTerminalRunState(stored.state)) return mergeRunWithObservation(stored, null);
      const obs = ports.liveExecutor ? await ports.liveExecutor.getRun(stored.runId) : null;
      return mergeRunWithObservation(stored, obs);
    }
    const obs = await ports.offlineExecutor.getRun(stored.runId);
    return mergeRunWithObservation(stored, obs);
  }

  type LiveRunIdentity = Readonly<{ tenantId: string; runId: string; requestId: string }>;

  async function completeLiveRun(
    actor: Wb30ActorContext,
    expected: LiveRunIdentity,
    input: Wb30LiveRunCompleteInput,
  ): Promise<void> {
    // PR58-C-11: Strict callback ownership binding to expected (tenantId, runId, requestId).
    if (input.runId !== expected.runId || actor.tenantId !== expected.tenantId) return;
    await runOutsideTx(() => ports.transactionRunner.runInTransaction(async () => {
      const stored = runs.get(expected.runId);
      if (
        !stored || stored.tenantId !== expected.tenantId || stored.requestId !== expected.requestId ||
        stored.actualExecutionChannel !== 'byos_internal_self_use' || isTerminalRunState(stored.state)
      ) return;
      const endedAt = input.endedAt?.trim() ? input.endedAt : ports.clock.nowIso();

      const applyRevokedCompletionFailure = async (): Promise<void> => {
        const nextVersionSeq = stored.versionSeq + 1;
        runs.set(stored.runId, Object.freeze({
          ...stored, revision: `run-rev-${nextVersionSeq}`, versionSeq: nextVersionSeq,
          state: 'failed', endedAt, stopReceiptId: null, failureReason: 'actor_revoked_before_completion',
          usage: Object.freeze({ state: 'unavailable', reason: 'actor_revoked_before_completion' }),
          updatedAt: endedAt,
        }));
        const relRes = await ports.modelBudgetPort?.releaseOnFailure?.(actor, {
          requestId: stored.requestId, runId: stored.runId, botId: stored.botId,
          reason: 'actor_revoked_before_completion', space: stored.space,
          expectedPolicyEpoch: actor.policyEpoch, runState: 'failed', systemScoped: true,
        });
        if (relRes && !relRes.ok) throw new Error(`system_release_failed:${relRes.error.code}`);
      };

      // PR58-C-08/G-03: Check actor authorization BEFORE persisting reply or marking completed.
      const baseAuth = await ports.authorize(actor, null);
      const spaceAuth = baseAuth.ok ? await ports.authorize(actor, stored.space) : baseAuth;
      if (!spaceAuth.ok) {
        await applyRevokedCompletionFailure();
        return;
      }

      if (typeof input.finalText === 'string' && input.finalText.trim().length > 0) {
        const replyRes = await persistAssistantReplyInTx(actor, {
          conversationId: stored.conversationId, sourceMessageId: stored.messageId,
          runId: stored.runId, requestId: stored.requestId, text: input.finalText,
        });
        if (!replyRes.ok) {
          if (
            replyRes.error.code === 'ACTOR_REVOKED' ||
            replyRes.error.code === 'FORBIDDEN' ||
            replyRes.error.code === 'UNAUTHENTICATED'
          ) {
            await applyRevokedCompletionFailure();
            return;
          }
          throw new Error(`persist_reply_failed:${replyRes.error.code}`);
        }
      }

      const trimmedModel = typeof input.reportedModelId === 'string' ? input.reportedModelId.trim() : '';
      const actualModelVersion = isValidWb30Identifier(trimmedModel) ? trimmedModel : stored.actualModelVersion;
      const u = input.usage ?? null;
      const inputTokens = u ? nonNegInt(u.inputTokens) : null;
      const outputTokens = u ? nonNegInt(u.outputTokens) : null;
      const rawTotal = u ? nonNegInt(u.totalTokens) : null;
      const cachedInputTokens =
        u?.cachedInputTokens === null ? null : u?.cachedInputTokens !== undefined ? nonNegInt(u.cachedInputTokens) : undefined;
      const receiptId =
        input.receiptId && isValidWb30Identifier(input.receiptId)
          ? input.receiptId
          : `rcpt_${sha256Hex(`${stored.runId}:${stored.requestId}:complete`).slice(0, 20)}`;
      const totalTokens = rawTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
      const runUsage: Wb30RunUsage =
        inputTokens !== null && outputTokens !== null
          ? Object.freeze({
              state: 'confirmed', requestId: stored.requestId, receiptId,
              inputTokens, outputTokens, totalTokens: totalTokens ?? inputTokens + outputTokens,
              costCents: null, currency: null,
            })
          : Object.freeze({ state: 'unavailable', reason: 'upstream_usage_incomplete' });
      const nextVersionSeq = stored.versionSeq + 1;
      runs.set(stored.runId, Object.freeze({
        ...stored, revision: `run-rev-${nextVersionSeq}`, versionSeq: nextVersionSeq,
        state: 'completed', actualModelVersion, endedAt, stopReceiptId: null, failureReason: null,
        usage: runUsage, updatedAt: endedAt,
      }));
      const settleRes = await ports.modelBudgetPort?.settleOnTerminal?.(
        actor,
        {
          operationId: `op_lstl_${sha256Hex(`${stored.runId}:${stored.requestId}`).slice(0, 20)}`,
          space: stored.space, expectedPolicyEpoch: actor.policyEpoch, botId: stored.botId,
          runId: stored.runId, requestId: stored.requestId, conversationId: stored.conversationId,
          usage: runUsage, runState: 'completed',
        },
        {
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          actualModelVersion, rawTokens: Object.freeze({ inputTokens, outputTokens, totalTokens }),
          settlementReceiptId: receiptId,
        },
      );
      // PR58-C-08: Any non-ok settlement rolls back the entire outermost tx atomically.
      if (settleRes && !settleRes.ok) {
        throw new Error(`settle_terminal_failed:${settleRes.error.code}`);
      }
    }));
  }

  async function finalizeNonCompletedLiveRun(
    actor: Wb30ActorContext,
    expected: LiveRunIdentity,
    p: Readonly<{ runId: string; nextState: 'failed' | 'stopped' | 'stop_failed'; reason: string; endedAt?: string; stopReceiptId?: string | null; failureReason?: string | null }>,
  ): Promise<void> {
    // PR58-C-11: Strict callback ownership binding to expected (tenantId, runId, requestId).
    if (p.runId !== expected.runId || actor.tenantId !== expected.tenantId) return;
    await runOutsideTx(() => ports.transactionRunner.runInTransaction(async () => {
      const stored = runs.get(expected.runId);
      if (
        !stored || stored.tenantId !== expected.tenantId || stored.requestId !== expected.requestId ||
        stored.actualExecutionChannel !== 'byos_internal_self_use' || isTerminalRunState(stored.state)
      ) return;
      const endedAt = p.endedAt?.trim() ? p.endedAt : ports.clock.nowIso();
      const fallbackReason =
        p.nextState === 'stopped' ? 'run_stopped' : p.nextState === 'stop_failed' ? 'live_stop_failed' : 'live_execution_failed';
      const sanitizedReason = sanitizeLiveFailureReason(p.reason, fallbackReason);
      const nextFailureReason =
        p.nextState === 'stopped'
          ? (p.failureReason ? sanitizeLiveFailureReason(p.failureReason, 'run_stopped') : stored.failureReason)
          : sanitizedReason;
      // PR58-C-09/G-06: Non-completed terminal runs must never retain pending usage.
      const terminalUsage: Wb30RunUsage =
        stored.usage.state === 'confirmed'
          ? stored.usage
          : Object.freeze({ state: 'unavailable', reason: sanitizedReason });
      const nextVersionSeq = stored.versionSeq + 1;
      runs.set(stored.runId, Object.freeze({
        ...stored, revision: `run-rev-${nextVersionSeq}`, versionSeq: nextVersionSeq,
        state: p.nextState, endedAt,
        stopReceiptId: p.nextState === 'stopped' ? (p.stopReceiptId ?? stored.stopReceiptId) : null,
        failureReason: nextFailureReason, usage: terminalUsage, updatedAt: endedAt,
      }));
      const relRes = await ports.modelBudgetPort?.releaseOnFailure?.(actor, {
        requestId: stored.requestId, runId: stored.runId, botId: stored.botId, reason: sanitizedReason,
        space: stored.space, expectedPolicyEpoch: actor.policyEpoch,
        runState: p.nextState === 'stopped' ? 'stopped' : 'failed',
      });
      if (relRes && !relRes.ok) {
        throw new Error(`release_terminal_failed:${relRes.error.code}`);
      }
    }));
  }

  const failLiveRun = (actor: Wb30ActorContext, expected: LiveRunIdentity, input: Wb30LiveRunFailInput): Promise<void> =>
    finalizeNonCompletedLiveRun(actor, expected, {
      runId: input.runId, nextState: 'failed',
      reason: sanitizeLiveFailureReason(input.failureReason, 'live_execution_failed'),
      endedAt: input.endedAt,
    });
  const finalizeStoppedLiveRun = (
    actor: Wb30ActorContext,
    expected: LiveRunIdentity,
    input: Wb30LiveRunStoppedInput,
  ): Promise<void> =>
    finalizeNonCompletedLiveRun(actor, expected, {
      runId: input.runId, nextState: input.failed ? 'stop_failed' : 'stopped',
      reason: sanitizeLiveFailureReason(input.failureReason, input.failed ? 'live_stop_failed' : 'run_stopped'),
      endedAt: input.endedAt, stopReceiptId: input.stopReceiptId,
      failureReason: input.failed ? sanitizeLiveFailureReason(input.failureReason, 'live_stop_failed') : null,
    });

  async function prepareLiveRunIfNeeded(
    actor: Wb30ActorContext,
    input: Readonly<{
      kind: 'conversation' | 'turn'; cmd: Wb30Cmd; botId: string; modelRevision: string;
      promptText: string; conversationId?: string;
      quoteRefs: readonly Wb30QuoteRef[]; contextRevision?: string | null; contextConversationId: string;
    }>,
  ): Promise<Readonly<{ kind: 'fallback_tx' }> | Readonly<{ kind: 'reject'; result: Wb30Result<never> }> | Readonly<{ kind: 'prepared'; prepared: Wb30LivePreparedRun }>> {
    // Stage 0: Pre-tx idempotency check -> existing operations bypass prepareRun.
    if (await ports.operationStore.get({ tenantId: actor.tenantId, actorId: actor.actorId, operationId: input.cmd.operationId })) {
      return { kind: 'fallback_tx' };
    }
    // Stage 1 (R2-N-01 + PR58-C-03): Pre-tx auth/role/epoch/ownership/revision/policy/refs/context guards.
    if (actor.role === 'readonly' || actor.role === 'reviewer') return { kind: 'fallback_tx' };
    if (actor.policyEpoch !== input.cmd.expectedPolicyEpoch) return { kind: 'fallback_tx' };
    if (!(await ports.authorize(actor, null)).ok || !(await ports.authorize(actor, input.cmd.space)).ok) {
      return { kind: 'fallback_tx' };
    }
    if (input.kind === 'conversation') {
      if (input.cmd.expectedRevision !== null) return { kind: 'fallback_tx' };
    } else {
      const existing = input.conversationId ? conversations.get(input.conversationId) : undefined;
      if (
        input.cmd.expectedRevision === null || !existing || existing.tenantId !== actor.tenantId ||
        (existing.space.kind === 'personal' && existing.ownerActorId !== actor.actorId) ||
        !spacesEqual(existing.space, input.cmd.space) || existing.botId !== input.botId ||
        input.cmd.expectedRevision !== existing.revision
      ) return { kind: 'fallback_tx' };
    }
    const policyRes = await ports.botPolicy.assertCanStart(actor, { botId: input.botId, space: input.cmd.space });
    if (
      !policyRes.ok || policyRes.data.lifecycle !== 'active' || !policyRes.data.capabilities.canStart ||
      policyRes.data.policyEpoch !== input.cmd.expectedPolicyEpoch || policyRes.data.modelRevision !== input.modelRevision
    ) return { kind: 'fallback_tx' };

    if (input.quoteRefs.length > 0 && !(await validateQuoteRefs(actor, input.quoteRefs)).ok) {
      return { kind: 'fallback_tx' };
    }
    if (input.contextRevision) {
      const manifestRes = await ports.contextManifest.resolveContextManifest(actor, {
        space: input.cmd.space, botId: input.botId,
        conversationId: input.contextConversationId, contextRevision: input.contextRevision,
      });
      if (
        !manifestRes.ok || !spacesEqual(manifestRes.data.space, input.cmd.space) ||
        manifestRes.data.botId !== input.botId ||
        (input.kind === 'turn' && manifestRes.data.conversationId !== input.contextConversationId)
      ) return { kind: 'fallback_tx' };
    }

    const binding = await ports.modelBudgetPort?.peekExecutionBinding?.(actor, { botId: input.botId, space: input.cmd.space });
    if (!binding || !binding.connectionAvailable || binding.executionChannel !== 'byos_internal_self_use' || binding.modelRevision !== input.modelRevision) {
      return { kind: 'fallback_tx' };
    }
    if (!ports.liveExecutor) return { kind: 'reject', result: liveDisabledErr() };

    // Stage 2: Pre-tx prepareRun (outside txQueue; passes requestSignal).
    const requestSignal = ports.getRequestSignal?.();
    const prepRes = await ports.liveExecutor.prepareRun({
      tenantId: actor.tenantId, actorId: actor.actorId, operationId: input.cmd.operationId,
      botId: input.botId, space: input.cmd.space, connectionId: binding.connectionId,
      configuredModelId: binding.configuredModelId, promptText: input.promptText,
      ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
      ...(requestSignal !== undefined ? { requestSignal } : {}),
    });
    return prepRes.ok ? { kind: 'prepared', prepared: prepRes.data } : { kind: 'reject', result: prepRes };
  }

  async function launchCommittedLiveRun(
    actor: Wb30ActorContext,
    prepared: Wb30LivePreparedRun,
    meta: Wb30LiveRunLaunchMeta,
    safeReleaseUnused: (reason: string) => Promise<void>,
  ): Promise<boolean> {
    const expected: LiveRunIdentity = Object.freeze({
      tenantId: meta.tenantId, runId: meta.runId, requestId: meta.requestId,
    });
    const handleLaunchFailure = async (): Promise<void> => {
      await safeReleaseUnused('live_launch_failed');
      try {
        await failLiveRun(actor, expected, { runId: meta.runId, failureReason: 'live_launch_failed' });
      } catch {
        // Never emit unhandledRejection if terminal failure persistence throws (PR58-C-07).
      }
    };
    try {
      const out = runOutsideTx(() => ports.liveExecutor!.launchPreparedRun(prepared, meta));
      if (out && typeof (out as Promise<void>).then === 'function') {
        void (out as Promise<void>).then(
          () => {},
          () => handleLaunchFailure(),
        );
      }
      return true;
    } catch {
      await handleLaunchFailure();
      return false;
    }
  }

  async function withPreparedLiveRun<T>(
    actor: Wb30ActorContext,
    precheckInput: Parameters<typeof prepareLiveRunIfNeeded>[1],
    runTx: (
      prepared: Wb30LivePreparedRun | null,
      setLaunchMeta: (meta: Wb30LiveRunLaunchMeta | null) => void,
      inOuterTx: boolean,
    ) => Promise<Wb30Result<T>>,
  ): Promise<Wb30Result<T>> {
    // PR58-C-05: Per-key singleflight outside txQueue prevents same-op races & poisoned replays.
    const singleflightKey = `${actor.tenantId}\u0000${actor.actorId}\u0000${precheckInput.cmd.operationId}`;
    return withOperationKeySingleflight(singleflightKey, async () => {
      const precheck = await prepareLiveRunIfNeeded(actor, precheckInput);
      if (precheck.kind === 'reject') return precheck.result;
      const prepared = precheck.kind === 'prepared' ? precheck.prepared : null;
      const pending: { meta: Wb30LiveRunLaunchMeta | null } = { meta: null };
      const inOuterTx = ports.isInActiveTransaction?.() === true;
      let handedOff = false;
      let released = false;
      const safeReleaseUnused = async (reason: string): Promise<void> => {
        if (released || prepared === null) return;
        released = true;
        try {
          await prepared.releaseUnused(reason);
        } catch {
          // Cleanup errors must not mask primary outcome or trigger unhandled rejections.
        }
      };
      try {
        const result = await runTx(prepared, (meta) => { pending.meta = meta; }, inOuterTx);
        if (result.ok && !result.replayed && prepared !== null && pending.meta !== null) {
          handedOff = await launchCommittedLiveRun(actor, prepared, pending.meta, safeReleaseUnused);
        }
        return result;
      } catch (err) {
        if (err instanceof LiveTxRollbackError) {
          // R2 #2B: Preserve denied audit record AFTER atomic tx rollback removes any reservation.
          if (
            !err.result.ok &&
            (err.result.httpStatus === 403 ||
              err.result.error.code === 'ACTOR_REVOKED' ||
              err.result.error.code === 'FORBIDDEN')
          ) {
            const nowIso = ports.clock.nowIso();
            const action =
              precheckInput.kind === 'conversation'
                ? 'wb30.thread.conversation.create'
                : 'wb30.thread.turn.create';
            try {
              await ports.auditStore.append(Object.freeze({
                auditId: `aud_${sha256Hex(`${actor.tenantId}:${actor.actorId}:${precheckInput.cmd.operationId}:${action}:denied:${nowIso}:rb`).slice(0, 24)}`,
                tenantId: actor.tenantId, actorId: actor.actorId, actorRole: actor.role,
                deploymentId: actor.deploymentId, bootGeneration: actor.bootGeneration,
                policyEpoch: actor.policyEpoch, controlEpoch: actor.controlEpoch,
                operationId: precheckInput.cmd.operationId, action, space: precheckInput.cmd.space,
                resourceId: precheckInput.conversationId ?? null, revision: null, outcome: 'denied',
                errorCode: err.result.error.code,
                metadata: sanitizeWb30AuditMetadata({ botId: precheckInput.botId }),
                createdAt: nowIso,
              }));
            } catch { /* never mask 403 denial behind auxiliary audit failure */ }
          }
          return err.result;
        }
        throw err;
      } finally {
        if (!handedOff && prepared !== null) await safeReleaseUnused('tx_aborted_or_replayed');
      }
    });
  }

  async function abortOrReleaseStage3(
    actor: Wb30ActorContext,
    errResult: Wb30Result<never>,
    inOuterTx: boolean,
    releaseInfo: Readonly<{
      requestId: string; runId: string; botId: string; reason: string;
      space: Wb30Space; expectedPolicyEpoch: number;
    }> | null,
  ): Promise<Wb30Result<never>> {
    // R2 #1: Outermost tx throws sentinel for host rollback; nested tx releases & returns rejection cleanly.
    if (!inOuterTx) throw new LiveTxRollbackError(errResult);
    if (releaseInfo !== null) {
      const rel = await ports.modelBudgetPort?.releaseOnFailure?.(actor, {
        ...releaseInfo, runState: 'failed', systemScoped: true,
      });
      if (rel && !rel.ok) throw new Error(`nested_release_failed:${rel.error.code}`);
    }
    return errResult;
  }

  async function initExecutionForTx(
    actor: Wb30ActorContext,
    p: Readonly<{
      prepared: Wb30LivePreparedRun | null; reservedBudget: ThreadReservedBudgetInfo | null;
      inOuterTx: boolean;
      effectiveConfiguredModelId: string; effectiveModelRevision: string; parsedCmd: Wb30Cmd;
      space: Wb30Space; botId: string; conversationId: string; messageId: string; runId: string;
      requestId: string; ref: Wb30Ref; promptText: string; contextMessageIds: readonly string[];
      contextSelections: readonly Wb30AttachmentSelectionSpec[]; knowledgeRefs: readonly Wb30KnowledgeContextRef[];
      noTransfer: boolean; nowIso: string;
    }>,
  ) {
    if (p.prepared !== null) {
      if (p.reservedBudget === null) {
        return abortOrReleaseStage3(
          actor,
          wb30Err('CAPABILITY_UNSUPPORTED', 'Model budget partition is missing for live BYOS bot.', {
            details: { reason: 'model_partition_missing' },
          }),
          p.inOuterTx, null,
        );
      }
      const mismatch =
        p.reservedBudget.connectionId !== p.prepared.connectionId ||
        p.reservedBudget.configuredModelId !== p.prepared.configuredModelId ||
        (p.reservedBudget.executionChannel !== undefined && p.reservedBudget.executionChannel !== 'byos_internal_self_use');
      if (mismatch) {
        return abortOrReleaseStage3(
          actor,
          wb30Err('REVISION_CONFLICT', 'Model or connection binding changed concurrently; retry with the updated modelRevision.', {
            retryable: true, currentRevision: p.effectiveModelRevision,
          }),
          p.inOuterTx,
          { requestId: p.requestId, runId: p.runId, botId: p.botId, reason: 'model_binding_changed_before_commit', space: p.space, expectedPolicyEpoch: p.parsedCmd.expectedPolicyEpoch },
        );
      }
      const connectionId = p.reservedBudget.connectionId;
      const expected: LiveRunIdentity = Object.freeze({
        tenantId: actor.tenantId, runId: p.runId, requestId: p.requestId,
      });
      return wb30Ok(Object.freeze({
        actualExecutionChannel: 'byos_internal_self_use' as Wb30ExecutionChannel,
        actualModelVersion: p.prepared.configuredModelId, connectionId,
        state: 'running' as Wb30RunState, steps: Object.freeze([]) as readonly Wb30RunStep[],
        startedAt: p.nowIso, endedAt: null as string | null, stopReceiptId: null as string | null, failureReason: null as string | null,
        usage: Object.freeze({ state: 'pending' as const, reason: 'awaiting_live_byos_completion' }) as Wb30RunUsage,
        launchMeta: Object.freeze({
          tenantId: actor.tenantId, actorId: actor.actorId, conversationId: p.conversationId,
          messageId: p.messageId, runId: p.runId, requestId: p.requestId, botId: p.botId, space: p.space,
          connectionId, configuredModelId: p.prepared.configuredModelId, promptText: p.promptText,
          callbacks: Object.freeze({
            onComplete: (res: Wb30LiveRunCompleteInput) => completeLiveRun(actor, expected, res),
            onFail: (fail: Wb30LiveRunFailInput) => failLiveRun(actor, expected, fail),
            onStopped: (stopped: Wb30LiveRunStoppedInput) => finalizeStoppedLiveRun(actor, expected, stopped),
          }),
        }) as Wb30LiveRunLaunchMeta | null,
      }));
    }

    if (p.reservedBudget?.executionChannel === 'byos_internal_self_use') {
      return abortOrReleaseStage3(
        actor,
        ports.liveExecutor
          ? wb30Err('REVISION_CONFLICT', 'Bot execution channel changed to live BYOS concurrently; retry the request.', {
              retryable: true, currentRevision: p.effectiveModelRevision,
            })
          : liveDisabledErr(),
        p.inOuterTx,
        { requestId: p.requestId, runId: p.runId, botId: p.botId, reason: ports.liveExecutor ? 'channel_switched_to_live_byos' : 'live_byos_executor_disabled', space: p.space, expectedPolicyEpoch: p.parsedCmd.expectedPolicyEpoch },
      );
    }

    const obs = await ports.offlineExecutor.startRun({
      runId: p.runId, requestId: p.requestId, tenantId: actor.tenantId, actorId: actor.actorId,
      ref: p.ref, configuredModelId: p.effectiveConfiguredModelId, promptText: p.promptText,
      contextMessageIds: p.contextMessageIds.length > 0 ? p.contextMessageIds : Object.freeze([p.messageId]),
      contextSelections: p.contextSelections, knowledgeRefs: p.knowledgeRefs, noTransfer: p.noTransfer,
    });
    return wb30Ok(Object.freeze({
      actualExecutionChannel: (ports.executionChannel ?? obs.actualExecutionChannel) as Wb30ExecutionChannel,
      actualModelVersion: obs.actualModelVersion,
      ...(p.reservedBudget?.connectionId ? { connectionId: p.reservedBudget.connectionId } : {}),
      state: obs.state as Wb30RunState, steps: obs.steps, startedAt: obs.startedAt, endedAt: obs.endedAt,
      stopReceiptId: obs.stopReceiptId, failureReason: obs.failureReason, usage: obs.usage,
      launchMeta: null as Wb30LiveRunLaunchMeta | null,
    }));
  }

  async function verifyActorCanReadConversation(
    actor: Wb30ActorContext,
    conv: StoredConversation | undefined,
  ): Promise<Wb30Result<StoredConversation>> {
    if (!conv || conv.tenantId !== actor.tenantId) {
      return wb30Err('NOT_FOUND', 'Conversation was not found.');
    }
    if (conv.space.kind === 'personal' && conv.ownerActorId !== actor.actorId) {
      return wb30Err('NOT_FOUND', 'Personal conversation is not visible to this actor.');
    }
    const spaceAuth = await ports.authorize(actor, conv.space);
    if (!spaceAuth.ok) {
      return spaceAuth;
    }
    return wb30Ok(conv);
  }

  async function verifyActorCanReadRun(
    actor: Wb30ActorContext,
    run: StoredRun | undefined,
  ): Promise<Wb30Result<StoredRun>> {
    if (!run || run.tenantId !== actor.tenantId) {
      return wb30Err('NOT_FOUND', 'Run was not found.');
    }
    if (run.space.kind === 'personal' && run.ownerActorId !== actor.actorId) {
      return wb30Err('NOT_FOUND', 'Personal run is not visible to this actor.');
    }
    const spaceAuth = await ports.authorize(actor, run.space);
    if (!spaceAuth.ok) {
      return spaceAuth;
    }
    return wb30Ok(run);
  }

  async function validateQuoteRefs(
    actor: Wb30ActorContext,
    quoteRefs: readonly Wb30QuoteRef[],
  ): Promise<Wb30Result<void>> {
    for (const quote of quoteRefs) {
      const refAuth = await ports.authorize(actor, quote.ref.space);
      if (!refAuth.ok) {
        return refAuth;
      }
      const sourceConv = conversations.get(quote.ref.conversationId);
      if (!sourceConv || sourceConv.tenantId !== actor.tenantId) {
        return wb30Err(
          'NOT_FOUND',
          `Quoted conversation "${quote.ref.conversationId}" was not found.`,
        );
      }
      if (sourceConv.space.kind === 'personal' && sourceConv.ownerActorId !== actor.actorId) {
        return wb30Err('NOT_FOUND', 'Quoted personal conversation is not visible.');
      }
      if (
        !spacesEqual(sourceConv.space, quote.ref.space) ||
        sourceConv.botId !== quote.ref.botId
      ) {
        return wb30Err('FORBIDDEN', 'Quote reference scope does not match source conversation.');
      }
      const sourceMsg = sourceConv.messages.find(
        (m) => m.ref.messageId === quote.ref.messageId,
      );
      if (!sourceMsg || sourceMsg.ref.revision !== quote.ref.revision) {
        return wb30Err(
          'NOT_FOUND',
          `Quoted message "${quote.ref.messageId}" at revision "${quote.ref.revision}" was not found.`,
        );
      }
    }
    return wb30Ok(undefined);
  }

  function mintUniqueId(
    prefix: string,
    seed: string,
    exists: (candidate: string) => boolean,
  ): string {
    let attempt = 0;
    while (attempt < 16) {
      const suffix = sha256Hex(attempt === 0 ? seed : `${seed}:${attempt}`).slice(0, 20);
      const candidate = `${prefix}_${suffix}`;
      if (!exists(candidate)) {
        return candidate;
      }
      attempt += 1;
    }
    throw new Error(`Unable to allocate unique identifier for prefix "${prefix}".`);
  }

  // -------------------------------------------------------------------------
  // ThreadReadPort (A1 -> A3)
  // -------------------------------------------------------------------------

  const readPort: ThreadReadPort = {
    async getMessageByRef(actor, rawRef): Promise<Wb30Result<ThreadMessageSnapshot>> {
      const baseAuth = await ports.authorize(actor, null);
      if (!baseAuth.ok) {
        return baseAuth;
      }
      const parsedRef = parseRef(rawRef);
      if (!parsedRef.ok) {
        return parsedRef;
      }
      const ref = parsedRef.data;

      const spaceAuth = await ports.authorize(actor, ref.space);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }

      const conv = conversations.get(ref.conversationId);
      const convCheck = await verifyActorCanReadConversation(actor, conv);
      if (!convCheck.ok) {
        return convCheck;
      }
      const verifiedConv = convCheck.data;

      if (!spacesEqual(verifiedConv.space, ref.space) || verifiedConv.botId !== ref.botId) {
        return wb30Err('FORBIDDEN', 'Message reference scope does not match conversation.');
      }

      // Strictly lookup exact messageId + revision — NEVER fall back to the latest message.
      const found = verifiedConv.messages.find((m) => m.ref.messageId === ref.messageId);
      if (!found) {
        return wb30Err(
          'NOT_FOUND',
          `Message "${ref.messageId}" was not found in conversation "${ref.conversationId}".`,
        );
      }
      if (found.ref.revision !== ref.revision) {
        return wb30Err(
          'NOT_FOUND',
          `Message "${ref.messageId}" revision "${ref.revision}" does not match stored revision.`,
          { currentRevision: found.ref.revision },
        );
      }

      return wb30Ok(toThreadMessageSnapshot(found), 200);
    },

    async getMessagesByIds(actor, input): Promise<Wb30Result<readonly ThreadMessageSnapshot[]>> {
      const baseAuth = await ports.authorize(actor, null);
      if (!baseAuth.ok) {
        return baseAuth;
      }
      const parsedSpace = parseSpace(input.space);
      if (!parsedSpace.ok) {
        return parsedSpace;
      }
      if (!isValidWb30Identifier(input.botId) || !isValidWb30Identifier(input.conversationId)) {
        return wb30Err('VALIDATION_ERROR', 'botId and conversationId must be valid identifiers.');
      }
      if (!Array.isArray(input.messageIds)) {
        return wb30Err('VALIDATION_ERROR', 'messageIds must be an array.');
      }
      for (let i = 0; i < input.messageIds.length; i += 1) {
        if (!isValidWb30Identifier(input.messageIds[i])) {
          return wb30Err(
            'VALIDATION_ERROR',
            `messageIds[${i}] must be a valid identifier.`,
          );
        }
      }

      const spaceAuth = await ports.authorize(actor, parsedSpace.data);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }

      const conv = conversations.get(input.conversationId);
      const convCheck = await verifyActorCanReadConversation(actor, conv);
      if (!convCheck.ok) {
        return convCheck;
      }
      const verifiedConv = convCheck.data;

      if (
        !spacesEqual(verifiedConv.space, parsedSpace.data) ||
        verifiedConv.botId !== input.botId
      ) {
        return wb30Err('FORBIDDEN', 'Requested message scope does not match conversation.');
      }

      const msgMap = new Map<string, StoredMessage>();
      for (const msg of verifiedConv.messages) {
        msgMap.set(msg.ref.messageId, msg);
      }

      const snapshots: ThreadMessageSnapshot[] = [];
      for (const id of input.messageIds) {
        const match = msgMap.get(id);
        if (!match) {
          return wb30Err(
            'NOT_FOUND',
            `Message "${id}" was not found in conversation "${input.conversationId}".`,
          );
        }
        snapshots.push(toThreadMessageSnapshot(match));
      }

      return wb30Ok(Object.freeze(snapshots), 200);
    },
  };

  // -------------------------------------------------------------------------
  // Service Command & Query Handlers
  // -------------------------------------------------------------------------

  async function createConversation(
    actor: Wb30ActorContext,
    rawInput: unknown,
  ): Promise<Wb30Result<CreateConversationResult>> {
    const parsed = parseCreateConversationCmd(rawInput);
    if (!parsed.ok) {
      return parsed;
    }
    const cmd: CreateConversationCmd = parsed.data;
    return withPreparedLiveRun(
      actor,
      {
        kind: 'conversation', cmd, botId: cmd.botId, modelRevision: cmd.modelRevision,
        promptText: cmd.firstMessage.text, quoteRefs: cmd.firstMessage.quoteRefs,
        contextRevision: cmd.firstMessage.contextRevision, contextConversationId: cmd.draftId,
      },
      (prepared, setLaunchMeta, inOuterTx) => executeIdempotentCommand({
      actor,
      action: 'wb30.thread.conversation.create',
      cmd: extractCmdEnvelope(cmd),
      payload: {
        botId: cmd.botId,
        draftId: cmd.draftId,
        modelRevision: cmd.modelRevision,
        firstMessage: cmd.firstMessage,
      },
      authorize: ports.authorize,
      operationStore: ports.operationStore,
      auditStore: ports.auditStore,
      outboxStore: ports.outboxStore,
      clock: ports.clock,
      transactionRunner: ports.transactionRunner,
      auditMetadata: {
        botId: cmd.botId,
        draftId: cmd.draftId,
        modelRevision: cmd.modelRevision,
        attachmentCount: cmd.firstMessage.attachmentIds.length,
        quoteCount: cmd.firstMessage.quoteRefs.length,
      },
      execute: async (_tx, parsedCmd) => {
        if (parsedCmd.expectedRevision !== null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message:
                'CreateConversationCmd.expectedRevision must be null when creating a new conversation.',
              retryable: false,
            },
            persistRejection: true,
          };
        }

        // 1. Atomically verify Bot visibility, lifecycle, runtime capabilities & revisions via BotPolicyPort.
        const policyRes = await ports.botPolicy.assertCanStart(actor, {
          botId: cmd.botId,
          space: parsedCmd.space,
        });
        if (!policyRes.ok) {
          return {
            ok: false,
            error: policyRes.error,
            persistRejection: true,
          };
        }
        const policy = policyRes.data;
        if (policy.lifecycle !== 'active' || !policy.capabilities.canStart) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message:
                policy.capabilities.unavailableReason ??
                `Bot "${cmd.botId}" cannot start a conversation in lifecycle "${policy.lifecycle}".`,
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (policy.policyEpoch !== parsedCmd.expectedPolicyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Policy epoch ${parsedCmd.expectedPolicyEpoch} is stale (current: ${policy.policyEpoch}).`,
              retryable: false,
              details: {
                expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
                currentPolicyEpoch: policy.policyEpoch,
              },
            },
            persistRejection: true,
          };
        }
        if (policy.modelRevision !== cmd.modelRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Model revision "${cmd.modelRevision}" does not match current "${policy.modelRevision}".`,
              retryable: false,
              currentRevision: policy.modelRevision,
            },
            persistRejection: true,
          };
        }

        // 2. Verify any quoted references belong to actor-authorized visible conversations.
        const quoteCheck = await validateQuoteRefs(actor, cmd.firstMessage.quoteRefs);
        if (!quoteCheck.ok) {
          return {
            ok: false,
            error: quoteCheck.error,
            persistRejection: true,
          };
        }

        // 3. Resolve ContextManifestPort when a staged contextRevision is referenced.
        let contextMessageIds: readonly string[] = Object.freeze([]);
        let contextSelections: readonly Wb30AttachmentSelectionSpec[] = Object.freeze([]);
        let knowledgeRefs: readonly Wb30KnowledgeContextRef[] = Object.freeze([]);
        let noTransfer = false;

        if (cmd.firstMessage.contextRevision) {
          const manifestRes = await ports.contextManifest.resolveContextManifest(actor, {
            space: parsedCmd.space,
            botId: cmd.botId,
            conversationId: cmd.draftId,
            contextRevision: cmd.firstMessage.contextRevision,
          });
          if (!manifestRes.ok) {
            return {
              ok: false,
              error: manifestRes.error,
              persistRejection: true,
            };
          }
          const manifest = manifestRes.data;
          if (!spacesEqual(manifest.space, parsedCmd.space) || manifest.botId !== cmd.botId) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: 'Staged context manifest does not match requested space or bot.',
                retryable: false,
              },
              persistRejection: true,
            };
          }
          noTransfer = manifest.noTransfer;
          contextMessageIds = Object.freeze([...manifest.messageIds]);
          contextSelections = noTransfer
            ? Object.freeze([])
            : Object.freeze([...manifest.selections]);
          knowledgeRefs = Object.freeze([...manifest.knowledgeRefs]);
        }

        // 4. Mint isolated brand-new conversation B (!= any existing A), message, run & unique requestId.
        const nowIso = ports.clock.nowIso();
        const conversationId = mintUniqueId(
          'conv',
          `${actor.tenantId}:${actor.actorId}:${parsedCmd.operationId}:conv`,
          (id) => conversations.has(id),
        );
        const initialRevision = 'rev-1';
        const messageId = mintUniqueId(
          'msg',
          `${conversationId}:1:${parsedCmd.operationId}`,
          () => false,
        );
        const runId = mintUniqueId(
          'run',
          `${conversationId}:${messageId}:${parsedCmd.operationId}`,
          (id) => runs.has(id),
        );
        const requestId = mintUniqueId(
          'req',
          `${actor.tenantId}:${runId}:${parsedCmd.operationId}`,
          (id) => runIdByTenantRequest.has(tenantRequestKey(actor.tenantId, id)),
        );

        const userMessageRef: Wb30Ref = Object.freeze({
          space: parsedCmd.space,
          botId: cmd.botId,
          conversationId,
          messageId,
          revision: initialRevision,
        });

        const effectiveAttachmentIds = noTransfer
          ? Object.freeze([])
          : cmd.firstMessage.attachmentIds;

        // 4b. Pin latest formal botRevision snapshot from B1 RoleSnapshotPort (if wired).
        let pinnedBotRevision = policy.botRevision;
        if (ports.roleSnapshotPort) {
          const roleSnapRes = await ports.roleSnapshotPort.getCurrentRoleSnapshot(actor, {
            botId: cmd.botId,
            space: parsedCmd.space,
          });
          if (roleSnapRes.ok) {
            pinnedBotRevision = roleSnapRes.data.botRevision;
          } else if (roleSnapRes.error.code !== 'NOT_FOUND') {
            return {
              ok: false,
              error: roleSnapRes.error,
              persistRejection: true,
            };
          }
        }

        // 4c. Enforce real-time B2 tool access intersection when reading attachments.
        if (
          ports.toolAccessPort &&
          (effectiveAttachmentIds.length > 0 || contextSelections.length > 0)
        ) {
          const accessCheck = await ports.toolAccessPort.evaluateToolAccess(
            {
              actor,
              space: parsedCmd.space,
              operationId: parsedCmd.operationId,
              actionName: 'wb30.thread.attachment.read',
              targetResourceId: cmd.botId,
            },
            cmd.botId,
            'attachment',
          );
          if (!accessCheck.ok) {
            return {
              ok: false,
              error: accessCheck.error,
              persistRejection: true,
            };
          }
        }

        // 4d. Enforce B3 atomic budget reservation & connection availability (zero silent reroute).
        const plannedExecutionChannel: Wb30ExecutionChannel =
          prepared !== null ? 'byos_internal_self_use' : (ports.executionChannel ?? 'offline-stub');
        const plannedModelVersion =
          prepared !== null ? prepared.configuredModelId : 'offline-stub-v1';
        let effectiveConfiguredModelId = policy.configuredModelId;
        let effectiveModelRevision = policy.modelRevision;
        let reservedBudget: ThreadReservedBudgetInfo | null = null;
        if (ports.modelBudgetPort) {
          const reserveRes = await ports.modelBudgetPort.reserveForRun(actor, {
            operationId: parsedCmd.operationId,
            space: parsedCmd.space,
            expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            botId: cmd.botId,
            runId,
            requestId,
            modelRevision: cmd.modelRevision,
            actualExecutionChannel: plannedExecutionChannel,
            actualModelVersion: plannedModelVersion,
            conversationId,
          });
          if (!reserveRes.ok) {
            return {
              ok: false,
              error: reserveRes.error,
              persistRejection: true,
            };
          }
          if (reserveRes.data !== null) {
            reservedBudget = reserveRes.data;
            effectiveConfiguredModelId = reserveRes.data.configuredModelId;
            effectiveModelRevision = reserveRes.data.modelRevisionSnapshot;
          }
        }

        // 5. Commit live BYOS run (pump launches post-tx) or launch offline executor.
        const initRes = await initExecutionForTx(actor, {
          prepared, reservedBudget, inOuterTx, effectiveConfiguredModelId, effectiveModelRevision, parsedCmd,
          space: parsedCmd.space, botId: cmd.botId, conversationId, messageId, runId, requestId,
          ref: userMessageRef, promptText: cmd.firstMessage.text, contextMessageIds,
          contextSelections, knowledgeRefs, noTransfer, nowIso,
        });
        if (!initRes.ok) {
          return { ok: false, error: initRes.error, persistRejection: true };
        }
        const execInit = initRes.data;
        setLaunchMeta(execInit.launchMeta);
        const actualExecutionChannel = execInit.actualExecutionChannel;
        const executionModeBanner =
          actualExecutionChannel === 'byos_internal_self_use'
            ? WB30_BYOS_INTERNAL_SELF_USE_BANNER
            : undefined;

        if (ports.modelBudgetPort && reservedBudget !== null) {
          const usageRes = await ports.modelBudgetPort.recordInitialUsage(actor, {
            operationId: parsedCmd.operationId,
            space: parsedCmd.space,
            expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            botId: cmd.botId,
            runId,
            requestId,
            conversationId,
            modelRevisionSnapshot: reservedBudget.modelRevisionSnapshot,
            configuredModelId: reservedBudget.configuredModelId,
            actualExecutionChannel,
            actualModelVersion: execInit.actualModelVersion,
            connectionId: reservedBudget.connectionId,
            billingOwner: reservedBudget.billingOwner,
          });
          if (usageRes && !usageRes.ok) {
            await abortOrReleaseStage3(actor, usageRes, inOuterTx, {
              requestId, runId, botId: cmd.botId, reason: 'live_execution_failed',
              space: parsedCmd.space, expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            });
            return { ok: false, error: usageRes.error, persistRejection: true };
          }
        }

        const firstMessageRecord: StoredMessage = Object.freeze({
          ref: userMessageRef,
          seq: 1,
          role: 'user',
          authorId: actor.actorId,
          text: cmd.firstMessage.text,
          createdAt: nowIso,
          requestId,
          runId,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: effectiveAttachmentIds,
          contextRevision: cmd.firstMessage.contextRevision ?? null,
          quoteRefs: cmd.firstMessage.quoteRefs,
        });

        const newConversation: StoredConversation = Object.freeze({
          conversationId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          space: parsedCmd.space,
          botId: cmd.botId,
          botRevision: pinnedBotRevision,
          modelRevision: effectiveModelRevision,
          revision: initialRevision,
          versionSeq: 1,
          title: buildConversationTitle(cmd.firstMessage.text),
          parentConversationId: null,
          messages: Object.freeze([firstMessageRecord]),
          artifactRefs: Object.freeze([]),
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        const newRun: StoredRun = Object.freeze({
          runId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          requestId,
          conversationId,
          messageId,
          space: parsedCmd.space,
          botId: cmd.botId,
          botRevision: pinnedBotRevision,
          modelRevision: effectiveModelRevision,
          ref: userMessageRef,
          revision: 'run-rev-1',
          versionSeq: 1,
          state: execInit.state,
          configuredModelId: effectiveConfiguredModelId,
          ...(execInit.connectionId !== undefined ? { connectionId: execInit.connectionId } : {}),
          actualExecutionChannel,
          actualModelVersion: execInit.actualModelVersion,
          steps: execInit.steps,
          startedAt: execInit.startedAt,
          endedAt: execInit.endedAt,
          stopReceiptId: execInit.stopReceiptId,
          stopOperationId: null,
          failureReason: execInit.failureReason,
          usage: execInit.usage,
          updatedAt: nowIso,
        });

        // Persist conversation, first message, and run only after all checks & executor acceptance.
        conversations.set(conversationId, newConversation);
        runs.set(runId, newRun);
        runIdByTenantRequest.set(tenantRequestKey(actor.tenantId, requestId), runId);

        return {
          ok: true,
          resourceId: conversationId,
          revision: initialRevision,
          httpStatus: 201,
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              conversationId,
              messageId,
              runId,
              requestId,
              botRevision: pinnedBotRevision,
              configuredModelId: effectiveConfiguredModelId,
              actualExecutionChannel,
              actualModelVersion: execInit.actualModelVersion,
              ...(executionModeBanner !== undefined ? { executionModeBanner } : {}),
            }),
          auditMetadata: {
            conversationId,
            messageId,
            runId,
            requestId,
            botRevision: pinnedBotRevision,
            configuredModelId: effectiveConfiguredModelId,
            actualExecutionChannel,
            actualModelVersion: execInit.actualModelVersion,
          },
          outboxEvents: [
            {
              eventType: 'wb30.thread.conversation.created',
              payload: {
                conversationId,
                messageId,
                botId: cmd.botId,
                botRevision: pinnedBotRevision,
              },
            },
            {
              eventType: 'wb30.thread.run.started',
              payload: {
                conversationId,
                messageId,
                runId,
                requestId,
                actualExecutionChannel,
              },
            },
          ],
        };
      },
    }),
    );
  }

  async function createTurn(
    actor: Wb30ActorContext,
    rawInput: unknown,
    pathConversationId?: string,
  ): Promise<Wb30Result<CreateTurnResult>> {
    const parsed = parseCreateTurnCmd(rawInput, pathConversationId);
    if (!parsed.ok) {
      return parsed;
    }
    const cmd: CreateTurnCmd = parsed.data;
    return withPreparedLiveRun(
      actor,
      {
        kind: 'turn', cmd, botId: cmd.botId, modelRevision: cmd.modelRevision,
        promptText: cmd.message.text, conversationId: cmd.conversationId,
        quoteRefs: cmd.message.quoteRefs, contextRevision: cmd.message.contextRevision,
        contextConversationId: cmd.conversationId,
      },
      (prepared, setLaunchMeta, inOuterTx) => executeIdempotentCommand({
      actor,
      action: 'wb30.thread.turn.create',
      cmd: extractCmdEnvelope(cmd),
      payload: {
        conversationId: cmd.conversationId,
        botId: cmd.botId,
        ...(cmd.draftId !== undefined ? { draftId: cmd.draftId } : {}),
        modelRevision: cmd.modelRevision,
        message: cmd.message,
      },
      authorize: ports.authorize,
      operationStore: ports.operationStore,
      auditStore: ports.auditStore,
      outboxStore: ports.outboxStore,
      clock: ports.clock,
      transactionRunner: ports.transactionRunner,
      auditMetadata: {
        conversationId: cmd.conversationId,
        botId: cmd.botId,
        modelRevision: cmd.modelRevision,
        attachmentCount: cmd.message.attachmentIds.length,
        quoteCount: cmd.message.quoteRefs.length,
      },
      execute: async (_tx, parsedCmd) => {
        if (parsedCmd.expectedRevision === null) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              httpStatus: 400,
              message:
                'CreateTurnCmd.expectedRevision is required and must be a non-null revision identifier.',
              retryable: false,
            },
            persistRejection: true,
          };
        }

        // 1. Lookup exact target conversation by explicit cid (never fall back to latest).
        const existing = conversations.get(cmd.conversationId);
        if (!existing || existing.tenantId !== actor.tenantId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Conversation "${cmd.conversationId}" was not found.`,
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (existing.space.kind === 'personal' && existing.ownerActorId !== actor.actorId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: 'Personal conversation is not visible to this actor.',
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (!spacesEqual(existing.space, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Command space does not match target conversation space.',
              retryable: false,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }
        if (existing.botId !== cmd.botId) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: `Bot "${cmd.botId}" does not match conversation bot "${existing.botId}".`,
              retryable: false,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }

        // 2. Enforce optimistic lock (expectedRevision).
        if (parsedCmd.expectedRevision !== existing.revision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected conversation revision "${parsedCmd.expectedRevision}" does not match current "${existing.revision}".`,
              retryable: false,
              currentRevision: existing.revision,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }

        // 3. Re-verify Bot policy atomically before accepting the turn.
        const policyRes = await ports.botPolicy.assertCanStart(actor, {
          botId: cmd.botId,
          space: parsedCmd.space,
        });
        if (!policyRes.ok) {
          return {
            ok: false,
            error: policyRes.error,
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }
        const policy = policyRes.data;
        if (policy.lifecycle !== 'active' || !policy.capabilities.canStart) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message:
                policy.capabilities.unavailableReason ??
                `Bot "${cmd.botId}" cannot accept turns in lifecycle "${policy.lifecycle}".`,
              retryable: false,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }
        if (policy.policyEpoch !== parsedCmd.expectedPolicyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Policy epoch ${parsedCmd.expectedPolicyEpoch} is stale (current: ${policy.policyEpoch}).`,
              retryable: false,
              currentRevision: existing.revision,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }
        if (policy.modelRevision !== cmd.modelRevision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Model revision "${cmd.modelRevision}" does not match current "${policy.modelRevision}".`,
              retryable: false,
              currentRevision: policy.modelRevision,
            },
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }

        // 4. Verify quoted refs and optional staged contextManifest.
        const quoteCheck = await validateQuoteRefs(actor, cmd.message.quoteRefs);
        if (!quoteCheck.ok) {
          return {
            ok: false,
            error: quoteCheck.error,
            persistRejection: true,
            resourceId: existing.conversationId,
            revision: existing.revision,
          };
        }

        let contextMessageIds: readonly string[] = Object.freeze([]);
        let contextSelections: readonly Wb30AttachmentSelectionSpec[] = Object.freeze([]);
        let knowledgeRefs: readonly Wb30KnowledgeContextRef[] = Object.freeze([]);
        let noTransfer = false;

        if (cmd.message.contextRevision) {
          const manifestRes = await ports.contextManifest.resolveContextManifest(actor, {
            space: parsedCmd.space,
            botId: cmd.botId,
            conversationId: existing.conversationId,
            contextRevision: cmd.message.contextRevision,
          });
          if (!manifestRes.ok) {
            return {
              ok: false,
              error: manifestRes.error,
              persistRejection: true,
              resourceId: existing.conversationId,
              revision: existing.revision,
            };
          }
          const manifest = manifestRes.data;
          if (
            !spacesEqual(manifest.space, parsedCmd.space) ||
            manifest.botId !== cmd.botId ||
            manifest.conversationId !== existing.conversationId
          ) {
            return {
              ok: false,
              error: {
                code: 'FORBIDDEN',
                httpStatus: 403,
                message: 'Staged context manifest does not match target conversation.',
                retryable: false,
              },
              persistRejection: true,
              resourceId: existing.conversationId,
              revision: existing.revision,
            };
          }
          noTransfer = manifest.noTransfer;
          contextMessageIds = Object.freeze([...manifest.messageIds]);
          contextSelections = noTransfer
            ? Object.freeze([])
            : Object.freeze([...manifest.selections]);
          knowledgeRefs = Object.freeze([...manifest.knowledgeRefs]);
        }

        const nowIso = ports.clock.nowIso();
        const nextVersionSeq = existing.versionSeq + 1;
        const nextRevision = `rev-${nextVersionSeq}`;
        const nextSeq = existing.messages.length + 1;
        const existingMessageIds = new Set(existing.messages.map((m) => m.ref.messageId));
        const messageId = mintUniqueId(
          'msg',
          `${existing.conversationId}:${nextSeq}:${parsedCmd.operationId}`,
          (id) => existingMessageIds.has(id),
        );
        const runId = mintUniqueId(
          'run',
          `${existing.conversationId}:${messageId}:${parsedCmd.operationId}`,
          (id) => runs.has(id),
        );
        const requestId = mintUniqueId(
          'req',
          `${actor.tenantId}:${runId}:${parsedCmd.operationId}`,
          (id) => runIdByTenantRequest.has(tenantRequestKey(actor.tenantId, id)),
        );

        const messageRef: Wb30Ref = Object.freeze({
          space: existing.space,
          botId: existing.botId,
          conversationId: existing.conversationId,
          messageId,
          revision: nextRevision,
        });

        const effectiveAttachmentIds = noTransfer
          ? Object.freeze([])
          : cmd.message.attachmentIds;

        // Pin latest formal botRevision snapshot from B1 RoleSnapshotPort (never mutating historical runs).
        let pinnedBotRevision = policy.botRevision;
        if (ports.roleSnapshotPort) {
          const roleSnapRes = await ports.roleSnapshotPort.getCurrentRoleSnapshot(actor, {
            botId: cmd.botId,
            space: parsedCmd.space,
          });
          if (roleSnapRes.ok) {
            pinnedBotRevision = roleSnapRes.data.botRevision;
          } else if (roleSnapRes.error.code !== 'NOT_FOUND') {
            return {
              ok: false,
              error: roleSnapRes.error,
              persistRejection: true,
              resourceId: existing.conversationId,
              revision: existing.revision,
            };
          }
        }

        // Enforce real-time B2 tool access intersection when reading attachments.
        if (
          ports.toolAccessPort &&
          (effectiveAttachmentIds.length > 0 || contextSelections.length > 0)
        ) {
          const accessCheck = await ports.toolAccessPort.evaluateToolAccess(
            {
              actor,
              space: parsedCmd.space,
              operationId: parsedCmd.operationId,
              actionName: 'wb30.thread.attachment.read',
              targetResourceId: existing.conversationId,
            },
            cmd.botId,
            'attachment',
          );
          if (!accessCheck.ok) {
            return {
              ok: false,
              error: accessCheck.error,
              persistRejection: true,
              resourceId: existing.conversationId,
              revision: existing.revision,
            };
          }
        }

        // Enforce B3 atomic budget reservation & connection availability (zero silent reroute).
        const plannedExecutionChannel: Wb30ExecutionChannel =
          prepared !== null ? 'byos_internal_self_use' : (ports.executionChannel ?? 'offline-stub');
        const plannedModelVersion =
          prepared !== null ? prepared.configuredModelId : 'offline-stub-v1';
        let effectiveConfiguredModelId = policy.configuredModelId;
        let effectiveModelRevision = policy.modelRevision;
        let reservedBudget: ThreadReservedBudgetInfo | null = null;
        if (ports.modelBudgetPort) {
          const reserveRes = await ports.modelBudgetPort.reserveForRun(actor, {
            operationId: parsedCmd.operationId,
            space: parsedCmd.space,
            expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            botId: cmd.botId,
            runId,
            requestId,
            modelRevision: cmd.modelRevision,
            actualExecutionChannel: plannedExecutionChannel,
            actualModelVersion: plannedModelVersion,
            conversationId: existing.conversationId,
          });
          if (!reserveRes.ok) {
            return {
              ok: false,
              error: reserveRes.error,
              persistRejection: true,
              resourceId: existing.conversationId,
              revision: existing.revision,
            };
          }
          if (reserveRes.data !== null) {
            reservedBudget = reserveRes.data;
            effectiveConfiguredModelId = reserveRes.data.configuredModelId;
            effectiveModelRevision = reserveRes.data.modelRevisionSnapshot;
          }
        }

        const initRes = await initExecutionForTx(actor, {
          prepared, reservedBudget, inOuterTx, effectiveConfiguredModelId, effectiveModelRevision, parsedCmd,
          space: existing.space, botId: existing.botId, conversationId: existing.conversationId,
          messageId, runId, requestId, ref: messageRef, promptText: cmd.message.text,
          contextMessageIds, contextSelections, knowledgeRefs, noTransfer, nowIso,
        });
        if (!initRes.ok) {
          return {
            ok: false, error: initRes.error, persistRejection: true,
            resourceId: existing.conversationId, revision: existing.revision,
          };
        }
        const execInit = initRes.data;
        setLaunchMeta(execInit.launchMeta);
        const actualExecutionChannel = execInit.actualExecutionChannel;

        if (ports.modelBudgetPort && reservedBudget !== null) {
          const usageRes = await ports.modelBudgetPort.recordInitialUsage(actor, {
            operationId: parsedCmd.operationId,
            space: parsedCmd.space,
            expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            botId: cmd.botId,
            runId,
            requestId,
            conversationId: existing.conversationId,
            modelRevisionSnapshot: reservedBudget.modelRevisionSnapshot,
            configuredModelId: reservedBudget.configuredModelId,
            actualExecutionChannel,
            actualModelVersion: execInit.actualModelVersion,
            connectionId: reservedBudget.connectionId,
            billingOwner: reservedBudget.billingOwner,
          });
          if (usageRes && !usageRes.ok) {
            await abortOrReleaseStage3(actor, usageRes, inOuterTx, {
              requestId, runId, botId: cmd.botId, reason: 'live_execution_failed',
              space: parsedCmd.space, expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            });
            return {
              ok: false, error: usageRes.error, persistRejection: true,
              resourceId: existing.conversationId, revision: existing.revision,
            };
          }
        }

        const newMessage: StoredMessage = Object.freeze({
          ref: messageRef,
          seq: nextSeq,
          role: 'user',
          authorId: actor.actorId,
          text: cmd.message.text,
          createdAt: nowIso,
          requestId,
          runId,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: effectiveAttachmentIds,
          contextRevision: cmd.message.contextRevision ?? null,
          quoteRefs: cmd.message.quoteRefs,
        });

        const updatedConv: StoredConversation = Object.freeze({
          ...existing,
          botRevision: pinnedBotRevision,
          modelRevision: effectiveModelRevision,
          revision: nextRevision,
          versionSeq: nextVersionSeq,
          messages: Object.freeze([...existing.messages, newMessage]),
          updatedAt: nowIso,
        });

        const newRun: StoredRun = Object.freeze({
          runId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          requestId,
          conversationId: existing.conversationId,
          messageId,
          space: existing.space,
          botId: existing.botId,
          botRevision: pinnedBotRevision,
          modelRevision: effectiveModelRevision,
          ref: messageRef,
          revision: 'run-rev-1',
          versionSeq: 1,
          state: execInit.state,
          configuredModelId: effectiveConfiguredModelId,
          ...(execInit.connectionId !== undefined ? { connectionId: execInit.connectionId } : {}),
          actualExecutionChannel,
          actualModelVersion: execInit.actualModelVersion,
          steps: execInit.steps,
          startedAt: execInit.startedAt,
          endedAt: execInit.endedAt,
          stopReceiptId: execInit.stopReceiptId,
          stopOperationId: null,
          failureReason: execInit.failureReason,
          usage: execInit.usage,
          updatedAt: nowIso,
        });

        conversations.set(existing.conversationId, updatedConv);
        runs.set(runId, newRun);
        runIdByTenantRequest.set(tenantRequestKey(actor.tenantId, requestId), runId);

        return {
          ok: true,
          resourceId: existing.conversationId,
          revision: nextRevision,
          httpStatus: 201,
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              conversationId: existing.conversationId,
              messageId,
              runId,
              requestId,
              botRevision: pinnedBotRevision,
              configuredModelId: effectiveConfiguredModelId,
              actualExecutionChannel,
              actualModelVersion: execInit.actualModelVersion,
            }),
          auditMetadata: {
            conversationId: existing.conversationId,
            messageId,
            runId,
            requestId,
            botRevision: pinnedBotRevision,
            configuredModelId: effectiveConfiguredModelId,
            actualExecutionChannel,
            actualModelVersion: execInit.actualModelVersion,
          },
          outboxEvents: [
            {
              eventType: 'wb30.thread.turn.created',
              payload: {
                conversationId: existing.conversationId,
                messageId,
                runId,
                requestId,
                actualExecutionChannel,
              },
            },
          ],
        };
      },
    }),
    );
  }

  async function getConversation(
    actor: Wb30ActorContext,
    conversationId: string,
    query?: Readonly<{ spaceKind?: string; projectId?: string; botId?: string }>,
  ): Promise<Wb30Result<Wb30ThreadConversationResult>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }
    if (!isValidWb30Identifier(conversationId)) {
      return wb30Err('VALIDATION_ERROR', 'conversationId must be a valid identifier.');
    }

    const conv = conversations.get(conversationId);
    const convCheck = await verifyActorCanReadConversation(actor, conv);
    if (!convCheck.ok) {
      return convCheck;
    }
    const verifiedConv = convCheck.data;

    // Optional explicit scope query guards prevent cross-space / cross-bot spoofing.
    if (query?.spaceKind !== undefined && query.spaceKind !== verifiedConv.space.kind) {
      return wb30Err('FORBIDDEN', 'Conversation does not belong to requested spaceKind.');
    }
    if (query?.projectId !== undefined) {
      if (
        verifiedConv.space.kind !== 'project' ||
        verifiedConv.space.projectId !== query.projectId
      ) {
        return wb30Err('FORBIDDEN', 'Conversation does not belong to requested project.');
      }
    }
    if (query?.botId !== undefined && query.botId !== verifiedConv.botId) {
      return wb30Err('FORBIDDEN', 'Conversation does not belong to requested bot.');
    }

    const messageById = new Map<string, StoredMessage>();
    for (const msg of verifiedConv.messages) {
      messageById.set(msg.ref.messageId, msg);
    }

    // Build explicit sourceLinks distinguishing sourceMessageId vs replyMessageId (closes F3).
    const sourceLinks: Wb30SourceLink[] = [];
    for (const msg of verifiedConv.messages) {
      if (msg.sourceMessageId !== null && msg.sourceLinkKey !== null) {
        const sourceMsg = messageById.get(msg.sourceMessageId);
        if (sourceMsg && sourceMsg.ref.messageId !== msg.ref.messageId) {
          sourceLinks.push(
            Object.freeze({
              linkKey: msg.sourceLinkKey,
              sourceMessageId: sourceMsg.ref.messageId,
              replyMessageId: msg.ref.messageId,
              targetRef: sourceMsg.ref,
            }),
          );
        }
      }
    }

    const childBranches: Wb30BranchSummary[] = [];
    for (const b of branches.values()) {
      if (b.tenantId !== actor.tenantId || b.parentConversationId !== verifiedConv.conversationId) {
        continue;
      }
      if (b.space.kind === 'personal' && b.ownerActorId !== actor.actorId) {
        continue;
      }
      childBranches.push(
        Object.freeze({
          branchId: b.branchId,
          conversationId: b.conversationId,
          label: b.label,
          parentConversationId: b.parentConversationId,
          sourceRef: b.sourceRef,
          createdAt: b.createdAt,
        }),
      );
    }
    childBranches.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

    const externalArtifacts = ports.listConversationArtifactRefs
      ? await ports.listConversationArtifactRefs(actor, {
          conversationId: verifiedConv.conversationId,
          space: verifiedConv.space,
          botId: verifiedConv.botId,
        })
      : [];

    const artifactMap = new Map<string, Wb30ArtifactLinkSummary>();
    for (const ref of verifiedConv.artifactRefs) {
      artifactMap.set(`${ref.artifactId}:${ref.revision}`, ref);
    }
    for (const ref of externalArtifacts) {
      artifactMap.set(`${ref.artifactId}:${ref.revision}`, ref);
    }

    const referencedAttachmentIds = Array.from(
      new Set(verifiedConv.messages.flatMap((m) => m.attachmentIds)),
    );
    const contextMeta = ports.getConversationContextMetadata
      ? await ports.getConversationContextMetadata(actor, {
          conversationId: verifiedConv.conversationId,
          space: verifiedConv.space,
          referencedAttachmentIds,
        })
      : undefined;

    return wb30Ok(
      Object.freeze({
        conversationId: verifiedConv.conversationId,
        space: verifiedConv.space,
        botId: verifiedConv.botId,
        botRevision: verifiedConv.botRevision,
        revision: verifiedConv.revision,
        title: verifiedConv.title,
        messages: Object.freeze(verifiedConv.messages.map(toConversationMessage)),
        sourceLinks: Object.freeze(sourceLinks),
        branches: Object.freeze(childBranches),
        artifactRefs: Object.freeze(Array.from(artifactMap.values())),
        updatedAt: verifiedConv.updatedAt,
        ...(contextMeta !== undefined
          ? {
              attachmentTransferAllowed: contextMeta.attachmentTransferAllowed,
              attachments: contextMeta.attachments,
            }
          : {}),
      }),
      200,
    );
  }

  async function createBranch(
    actor: Wb30ActorContext,
    rawInput: unknown,
    pathConversationId?: string,
  ): Promise<Wb30Result<CreateBranchResult>> {
    const parsed = parseCreateBranchCmd(rawInput, pathConversationId);
    if (!parsed.ok) {
      return parsed;
    }
    const cmd: CreateBranchCmd = parsed.data;

    return executeIdempotentCommand({
      actor,
      action: 'wb30.thread.branch.create',
      cmd: extractCmdEnvelope(cmd),
      payload: {
        parentConversationId: cmd.parentConversationId,
        sourceRef: cmd.sourceRef,
        sourceVersion: cmd.sourceVersion,
        selectedMessageIds: cmd.selectedMessageIds,
        ...(cmd.label !== undefined ? { label: cmd.label } : {}),
      },
      authorize: ports.authorize,
      operationStore: ports.operationStore,
      auditStore: ports.auditStore,
      outboxStore: ports.outboxStore,
      clock: ports.clock,
      transactionRunner: ports.transactionRunner,
      auditMetadata: {
        parentConversationId: cmd.parentConversationId,
        sourceMessageId: cmd.sourceRef.messageId,
        sourceVersion: cmd.sourceVersion,
        selectedMessageCount: cmd.selectedMessageIds.length,
      },
      execute: async (_tx, parsedCmd) => {
        // 1. Lookup parent conversation and verify tenant, personal ownership, and space alignment.
        const parent = conversations.get(cmd.parentConversationId);
        if (!parent || parent.tenantId !== actor.tenantId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Parent conversation "${cmd.parentConversationId}" was not found.`,
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (parent.space.kind === 'personal' && parent.ownerActorId !== actor.actorId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: 'Parent personal conversation is not visible to this actor.',
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (
          !spacesEqual(parent.space, parsedCmd.space) ||
          !spacesEqual(parent.space, cmd.sourceRef.space)
        ) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Branch space or sourceRef.space does not match parent conversation space.',
              retryable: false,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }
        if (
          cmd.sourceRef.conversationId !== parent.conversationId ||
          cmd.sourceRef.botId !== parent.botId
        ) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Branch sourceRef does not match parent conversation or bot.',
              retryable: false,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }

        // 2. Verify parent sourceVersion and optional expectedRevision.
        if (
          cmd.sourceVersion !== parent.revision ||
          (parsedCmd.expectedRevision !== null && parsedCmd.expectedRevision !== parent.revision)
        ) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Branch sourceVersion "${cmd.sourceVersion}" does not match current parent revision "${parent.revision}".`,
              retryable: false,
              currentRevision: parent.revision,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }

        // 3. Re-verify Bot policy visibility & policyEpoch (zero model run started).
        const policyRes = await ports.botPolicy.getBotPolicy(actor, {
          botId: parent.botId,
          space: parent.space,
        });
        if (!policyRes.ok) {
          return {
            ok: false,
            error: policyRes.error,
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }
        const policy = policyRes.data;
        if (policy.policyEpoch !== parsedCmd.expectedPolicyEpoch) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Policy epoch ${parsedCmd.expectedPolicyEpoch} is stale (current: ${policy.policyEpoch}).`,
              retryable: false,
              currentRevision: parent.revision,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }

        // 4. Verify exact sourceRef message & revision and EVERY explicitly selected messageId.
        const parentMessagesById = new Map<string, StoredMessage>();
        for (const m of parent.messages) {
          parentMessagesById.set(m.ref.messageId, m);
        }

        const sourceMessage = parentMessagesById.get(cmd.sourceRef.messageId);
        if (!sourceMessage) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Branch sourceRef message "${cmd.sourceRef.messageId}" was not found in parent conversation.`,
              retryable: false,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }
        if (sourceMessage.ref.revision !== cmd.sourceRef.revision) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Branch sourceRef revision "${cmd.sourceRef.revision}" does not match message revision "${sourceMessage.ref.revision}".`,
              retryable: false,
              currentRevision: sourceMessage.ref.revision,
            },
            persistRejection: true,
            resourceId: parent.conversationId,
            revision: parent.revision,
          };
        }

        const selectedSet = new Set<string>(cmd.selectedMessageIds);
        for (const id of cmd.selectedMessageIds) {
          if (!parentMessagesById.has(id)) {
            return {
              ok: false,
              error: {
                code: 'NOT_FOUND',
                httpStatus: 404,
                message: `Selected message "${id}" was not found in parent conversation "${parent.conversationId}".`,
                retryable: false,
              },
              persistRejection: true,
              resourceId: parent.conversationId,
              revision: parent.revision,
            };
          }
        }

        // 5. Mint independent branch conversation carrying ONLY explicitly selected messages.
        const nowIso = ports.clock.nowIso();
        const branchId = mintUniqueId(
          'br',
          `${actor.tenantId}:${parent.conversationId}:${parsedCmd.operationId}`,
          (id) => branches.has(id),
        );
        const branchConversationId = mintUniqueId(
          'conv',
          `${actor.tenantId}:${parent.conversationId}:${parsedCmd.operationId}:branch`,
          (id) => conversations.has(id),
        );
        const branchRevision = 'rev-1';
        const branchLabel = cmd.label ?? `分支 · ${parent.title}`;

        // Preserve chronological order from parent, strictly excluding unselected history.
        const selectedParentMessages = parent.messages.filter((m) =>
          selectedSet.has(m.ref.messageId),
        );

        const branchMessages: StoredMessage[] = selectedParentMessages.map((m, idx) => {
          const keepLink =
            m.sourceMessageId !== null && selectedSet.has(m.sourceMessageId);
          return Object.freeze({
            ref: Object.freeze({
              space: parent.space,
              botId: parent.botId,
              conversationId: branchConversationId,
              messageId: m.ref.messageId,
              revision: branchRevision,
            }),
            seq: idx + 1,
            role: m.role,
            authorId: m.authorId,
            text: m.text,
            createdAt: m.createdAt,
            requestId: m.requestId,
            runId: m.runId,
            sourceLinkKey: keepLink ? m.sourceLinkKey : null,
            sourceMessageId: keepLink ? m.sourceMessageId : null,
            attachmentIds: m.attachmentIds,
            contextRevision: m.contextRevision,
            quoteRefs: m.quoteRefs,
          });
        });

        const includedMessageIds = Object.freeze(
          branchMessages.map((m) => m.ref.messageId),
        );

        const branchConversation: StoredConversation = Object.freeze({
          conversationId: branchConversationId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          space: parent.space,
          botId: parent.botId,
          botRevision: policy.botRevision,
          modelRevision: policy.modelRevision,
          revision: branchRevision,
          versionSeq: 1,
          title: branchLabel,
          parentConversationId: parent.conversationId,
          messages: Object.freeze(branchMessages),
          artifactRefs: Object.freeze([]),
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        const branchRecord: StoredBranch = Object.freeze({
          branchId,
          tenantId: actor.tenantId,
          ownerActorId: actor.actorId,
          conversationId: branchConversationId,
          parentConversationId: parent.conversationId,
          space: parent.space,
          botId: parent.botId,
          label: branchLabel,
          sourceRef: cmd.sourceRef,
          sourceVersion: cmd.sourceVersion,
          selectedMessageIds: includedMessageIds,
          createdAt: nowIso,
        });

        conversations.set(branchConversationId, branchConversation);
        branches.set(branchId, branchRecord);

        return {
          ok: true,
          resourceId: branchConversationId,
          revision: branchRevision,
          httpStatus: 201,
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              branchId,
              conversationId: branchConversationId,
              parentConversationId: parent.conversationId,
              sourceRef: cmd.sourceRef,
              includedMessageIds,
            }),
          auditMetadata: {
            branchId,
            conversationId: branchConversationId,
            parentConversationId: parent.conversationId,
            includedMessageCount: includedMessageIds.length,
          },
          outboxEvents: [
            {
              eventType: 'wb30.thread.branch.created',
              payload: {
                branchId,
                conversationId: branchConversationId,
                parentConversationId: parent.conversationId,
                includedMessageCount: includedMessageIds.length,
              },
            },
          ],
        };
      },
    });
  }

  async function getRun(
    actor: Wb30ActorContext,
    runId: string,
  ): Promise<Wb30Result<Wb30ThreadRunResult>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }
    if (!isValidWb30Identifier(runId)) {
      return wb30Err('VALIDATION_ERROR', 'runId must be a valid identifier.');
    }

    const stored = runs.get(runId);
    const runCheck = await verifyActorCanReadRun(actor, stored);
    if (!runCheck.ok) {
      return runCheck;
    }

    // Strictly read-only observation merge: NEVER starts runs, increments runCount, or writes billing.
    return wb30Ok(await observeRun(runCheck.data), 200);
  }

  async function stopRun(
    actor: Wb30ActorContext,
    rawInput: unknown,
    pathRunId?: string,
  ): Promise<Wb30Result<StopRunResult>> {
    const parsed = parseStopRunCmd(rawInput, pathRunId);
    if (!parsed.ok) {
      return parsed;
    }
    const cmd: StopRunCmd = parsed.data;
    const pendingStop: { req: Readonly<{ runId: string; requestId: string; reason: string }> | null } = { req: null };

    const result = await executeIdempotentCommand({
      actor,
      action: 'wb30.thread.run.stop',
      cmd: extractCmdEnvelope(cmd),
      payload: {
        runId: cmd.runId,
        reason: cmd.reason,
      },
      authorize: ports.authorize,
      operationStore: ports.operationStore,
      auditStore: ports.auditStore,
      outboxStore: ports.outboxStore,
      clock: ports.clock,
      transactionRunner: ports.transactionRunner,
      auditMetadata: {
        runId: cmd.runId,
      },
      execute: async (_tx, parsedCmd) => {
        const stored = runs.get(cmd.runId);
        if (!stored || stored.tenantId !== actor.tenantId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Run "${cmd.runId}" was not found.`,
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (stored.space.kind === 'personal' && stored.ownerActorId !== actor.actorId) {
          return {
            ok: false,
            error: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: 'Personal run is not visible to this actor.',
              retryable: false,
            },
            persistRejection: true,
          };
        }
        if (!spacesEqual(stored.space, parsedCmd.space)) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              httpStatus: 403,
              message: 'Stop command space does not match target run space.',
              retryable: false,
            },
            persistRejection: true,
            resourceId: stored.runId,
            revision: stored.revision,
          };
        }
        if (
          parsedCmd.expectedRevision !== null &&
          parsedCmd.expectedRevision !== stored.revision
        ) {
          return {
            ok: false,
            error: {
              code: 'REVISION_CONFLICT',
              httpStatus: 409,
              message: `Expected run revision "${parsedCmd.expectedRevision}" does not match current "${stored.revision}".`,
              retryable: false,
              currentRevision: stored.revision,
            },
            persistRejection: true,
            resourceId: stored.runId,
            revision: stored.revision,
          };
        }

        if (stored.actualExecutionChannel === 'byos_internal_self_use') {
          if (!ports.liveExecutor) {
            return {
              ok: false,
              error: {
                code: 'CAPABILITY_UNSUPPORTED', httpStatus: 422, message: 'Live BYOS executor is disabled.',
                retryable: false, details: { reason: 'live_byos_executor_disabled' },
              },
              persistRejection: true, resourceId: stored.runId, revision: stored.revision,
            };
          }
          const alreadyTerminal = isTerminalRunState(stored.state);
          const alreadyStopping = stored.state === 'stopping';
          const effectiveState: Wb30RunState = alreadyTerminal ? stored.state : 'stopping';
          const effectiveStopReceiptId = effectiveState === 'stopped' ? stored.stopReceiptId : null;
          // PR58-C-10 & Bugbot #5114776335: Re-stopping an already-stopping run is idempotent 202
          // with zero revision bump and zero duplicate liveExecutor.requestStop call.
          const shouldInitiateStop = !alreadyTerminal && !alreadyStopping;
          const nextVersionSeq = shouldInitiateStop ? stored.versionSeq + 1 : stored.versionSeq;
          const nextRevision = `run-rev-${nextVersionSeq}`;
          if (shouldInitiateStop) {
            runs.set(stored.runId, Object.freeze({
              ...stored, revision: nextRevision, versionSeq: nextVersionSeq, state: 'stopping',
              stopOperationId: parsedCmd.operationId, updatedAt: ports.clock.nowIso(),
            }));
            pendingStop.req = Object.freeze({
              runId: stored.runId, requestId: stored.requestId, reason: cmd.reason,
            });
          }
          return {
            ok: true, resourceId: stored.runId, revision: nextRevision, httpStatus: alreadyTerminal ? 200 : 202,
            buildData: (receipt) => Object.freeze({
              receipt, runId: stored.runId, state: effectiveState, stopReceiptId: effectiveStopReceiptId, alreadyTerminal,
            }),
            auditMetadata: {
              runId: stored.runId, requestId: stored.requestId, stopState: effectiveState,
              alreadyTerminal, hasStopReceipt: effectiveStopReceiptId !== null,
            },
            outboxEvents: [{
              eventType: alreadyTerminal ? 'wb30.thread.run.stop_already_terminal' : 'wb30.thread.run.stop_requested',
              payload: { runId: stored.runId, requestId: stored.requestId, state: effectiveState, alreadyTerminal },
            }],
          };
        }

        // Delegate stop intent to observable async OfflineExecutorPort (never local cancellation).
        const stopRes = await ports.offlineExecutor.requestStop(stored.runId, {
          operationId: parsedCmd.operationId,
          reason: cmd.reason,
        });
        if (!stopRes.ok) {
          return {
            ok: false,
            error: stopRes.error,
            persistRejection: true,
            resourceId: stored.runId,
            revision: stored.revision,
          };
        }

        const obs = stopRes.data;
        const nowIso = ports.clock.nowIso();
        const effectiveState: Wb30RunState =
          stored.state === 'completed' ? 'completed' : obs.state;
        const alreadyTerminal = isTerminalRunState(effectiveState);
        const effectiveStopReceiptId =
          effectiveState === 'stopped' ? (obs.stopReceiptId ?? stored.stopReceiptId) : null;

        const nextVersionSeq =
          stored.state !== effectiveState || stored.stopOperationId !== parsedCmd.operationId
            ? stored.versionSeq + 1
            : stored.versionSeq;
        const nextRevision = `run-rev-${nextVersionSeq}`;

        const updatedRun: StoredRun = Object.freeze({
          ...stored,
          revision: nextRevision,
          versionSeq: nextVersionSeq,
          state: effectiveState,
          steps: obs.steps.length > 0 ? obs.steps : stored.steps,
          endedAt: obs.endedAt ?? stored.endedAt,
          stopReceiptId: effectiveStopReceiptId,
          stopOperationId:
            effectiveState === 'stopping' ? parsedCmd.operationId : stored.stopOperationId,
          failureReason: obs.failureReason ?? stored.failureReason,
          usage: obs.usage.state === 'confirmed' ? obs.usage : stored.usage,
          updatedAt: nowIso,
        });
        runs.set(stored.runId, updatedRun);

        if (
          ports.modelBudgetPort?.settleOnTerminal &&
          (effectiveState === 'stopped' ||
            effectiveState === 'completed' ||
            effectiveState === 'failed') &&
          updatedRun.usage.state === 'confirmed'
        ) {
          await ports.modelBudgetPort.settleOnTerminal(actor, {
            operationId: parsedCmd.operationId,
            space: stored.space,
            expectedPolicyEpoch: parsedCmd.expectedPolicyEpoch,
            botId: stored.botId,
            runId: stored.runId,
            requestId: stored.requestId,
            conversationId: stored.conversationId,
            usage: updatedRun.usage,
            runState: effectiveState,
          });
        }

        const httpStatus = alreadyTerminal ? 200 : 202;

        return {
          ok: true,
          resourceId: stored.runId,
          revision: nextRevision,
          httpStatus,
          buildData: (receipt) =>
            Object.freeze({
              receipt,
              runId: stored.runId,
              state: effectiveState,
              stopReceiptId: effectiveStopReceiptId,
              alreadyTerminal,
            }),
          auditMetadata: {
            runId: stored.runId,
            requestId: stored.requestId,
            stopState: effectiveState,
            alreadyTerminal,
            hasStopReceipt: effectiveStopReceiptId !== null,
          },
          outboxEvents: [
            {
              eventType: alreadyTerminal
                ? 'wb30.thread.run.stop_already_terminal'
                : 'wb30.thread.run.stop_requested',
              payload: {
                runId: stored.runId,
                requestId: stored.requestId,
                state: effectiveState,
                alreadyTerminal,
              },
            },
          ],
        };
      },
    });

    // R2-N-05 + PR58-C-11/C-12 + R2 #3/#6: Trigger liveExecutor.requestStop strictly OUTSIDE
    // stopRun tx with isolated onStopped persistence errors and natural completed/failed passthrough.
    if (result.ok && !result.replayed && pendingStop.req !== null && ports.liveExecutor) {
      const { runId, requestId, reason } = pendingStop.req;
      const expected: LiveRunIdentity = Object.freeze({ tenantId: actor.tenantId, runId, requestId });
      let stopCallbackInvoked = false;
      const onStopped = async (input: Wb30LiveRunStoppedInput): Promise<void> => {
        if (input.runId === expected.runId) stopCallbackInvoked = true;
        await finalizeStoppedLiveRun(actor, expected, input);
      };
      const safeOnStopped = async (input: Wb30LiveRunStoppedInput): Promise<void> => {
        try { await onStopped(input); } catch { /* ENOSPC on confirmed stop must not overwrite to stop_failed */ }
      };
      const finalizeStopError = async (): Promise<void> => {
        try {
          await finalizeStoppedLiveRun(actor, expected, {
            runId, stopReceiptId: null, endedAt: ports.clock.nowIso(),
            failed: true, failureReason: 'live_stop_failed',
          });
        } catch { /* never emit unhandledRejection */ }
      };
      try {
        const stopRes = await runOutsideTx(() => ports.liveExecutor!.requestStop(runId, reason, { onStopped }));
        if (!stopRes.ok) {
          if (!stopCallbackInvoked) await finalizeStopError();
        } else if (stopRes.data.state === 'stopped' || stopRes.data.state === 'stop_failed') {
          await safeOnStopped({
            runId, stopReceiptId: stopRes.data.stopReceiptId ?? null, endedAt: stopRes.data.endedAt ?? ports.clock.nowIso(),
            failed: stopRes.data.state === 'stop_failed',
            failureReason: stopRes.data.state === 'stop_failed'
              ? sanitizeLiveFailureReason(stopRes.data.failureReason, 'live_stop_failed')
              : null,
          });
        }
      } catch {
        if (!stopCallbackInvoked) await finalizeStopError();
      }
    }
    return result;
  }

  async function listRecentConversations(
    actor: Wb30ActorContext,
    filter?: Readonly<{ space?: Wb30Space; botId?: string }>,
  ): Promise<Wb30Result<readonly Wb30ThreadConversationSummary[]>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }

    let filterSpace: Wb30Space | undefined;
    if (filter?.space !== undefined) {
      const parsedSpace = parseSpace(filter.space);
      if (!parsedSpace.ok) {
        return parsedSpace;
      }
      const spaceAuth = await ports.authorize(actor, parsedSpace.data);
      if (!spaceAuth.ok) {
        return spaceAuth;
      }
      filterSpace = parsedSpace.data;
    }

    const items: Wb30ThreadConversationSummary[] = [];
    for (const conv of conversations.values()) {
      if (conv.tenantId !== actor.tenantId) {
        continue;
      }
      if (conv.space.kind === 'personal' && conv.ownerActorId !== actor.actorId) {
        continue;
      }
      if (filterSpace !== undefined && !spacesEqual(conv.space, filterSpace)) {
        continue;
      }
      if (filter?.botId !== undefined && conv.botId !== filter.botId) {
        continue;
      }
      const access = await ports.authorize(actor, conv.space);
      if (!access.ok) {
        continue;
      }
      items.push(
        Object.freeze({
          conversationId: conv.conversationId,
          space: conv.space,
          botId: conv.botId,
          botRevision: conv.botRevision,
          revision: conv.revision,
          title: conv.title,
          messageCount: conv.messages.length,
          updatedAt: conv.updatedAt,
        }),
      );
    }

    items.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));
    return wb30Ok(Object.freeze(items), 200);
  }

  async function searchAuthorizedMessages(
    actor: Wb30ActorContext,
    input: Readonly<{ space: Wb30Space; query: string; limit?: number }>,
  ): Promise<Wb30Result<readonly Wb30WorkspaceSearchHit[]>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;

    const parsedSpace = parseSpace(input.space);
    if (!parsedSpace.ok) return parsedSpace;
    const spaceAuth = await ports.authorize(actor, parsedSpace.data);
    if (!spaceAuth.ok) return spaceAuth;
    const targetSpace = parsedSpace.data;

    const trimmedQuery = typeof input.query === 'string' ? input.query.trim() : '';
    if (trimmedQuery.length < 1 || trimmedQuery.length > 256 || trimmedQuery.includes('\u0000')) {
      return wb30Err('VALIDATION_ERROR', 'Search query must be a non-empty string (1..256 chars).');
    }
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1)) {
      return wb30Err('VALIDATION_ERROR', 'Search limit must be a positive integer.');
    }
    const maxHits = Math.min(input.limit ?? 100, 100);
    const needleLower = trimmedQuery.toLowerCase();

    const hits: Wb30WorkspaceSearchHit[] = [];
    for (const conv of conversations.values()) {
      if (conv.tenantId !== actor.tenantId || !spacesEqual(conv.space, targetSpace)) continue;
      if (conv.space.kind === 'personal' && conv.ownerActorId !== actor.actorId) continue;
      for (const msg of conv.messages) {
        const matchIdx = msg.text.toLowerCase().indexOf(needleLower);
        if (matchIdx < 0) continue;
        const start = Math.min(Math.max(0, matchIdx - 48), msg.text.length);
        hits.push(
          Object.freeze({
            conversationId: conv.conversationId,
            botId: conv.botId,
            id: msg.ref.messageId,
            timestamp: msg.createdAt,
            content: msg.text.slice(start, start + 384),
          }),
        );
      }
    }

    hits.sort((a, b) =>
      a.timestamp !== b.timestamp
        ? a.timestamp > b.timestamp ? -1 : 1
        : a.id !== b.id
          ? a.id < b.id ? -1 : 1
          : a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0,
    );
    return wb30Ok(Object.freeze(hits.slice(0, maxHits)), 200);
  }

  async function listUsageLedger(
    actor: Wb30ActorContext,
    filter?: Readonly<{ botId?: string; conversationId?: string }>,
  ): Promise<Wb30Result<readonly Wb30UsageLedgerEntry[]>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }

    const entriesByRequestId = new Map<string, Wb30UsageLedgerEntry>();
    for (const stored of runs.values()) {
      if (stored.tenantId !== actor.tenantId) {
        continue;
      }
      if (stored.space.kind === 'personal' && stored.ownerActorId !== actor.actorId) {
        continue;
      }
      if (filter?.botId !== undefined && stored.botId !== filter.botId) {
        continue;
      }
      if (
        filter?.conversationId !== undefined &&
        stored.conversationId !== filter.conversationId
      ) {
        continue;
      }
      const spaceAuth = await ports.authorize(actor, stored.space);
      if (!spaceAuth.ok) {
        continue;
      }
      const merged = await observeRun(stored);
      entriesByRequestId.set(
        merged.requestId,
        toUsageLedgerEntry(merged, merged.endedAt ?? stored.startedAt, stored.connectionId),
      );
    }

    const list = Array.from(entriesByRequestId.values()).sort((a, b) =>
      a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0,
    );
    return wb30Ok(Object.freeze(list), 200);
  }

  async function getUsageByRequestId(
    actor: Wb30ActorContext,
    requestId: string,
  ): Promise<Wb30Result<Wb30UsageLedgerEntry>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }
    if (!isValidWb30Identifier(requestId)) {
      return wb30Err('VALIDATION_ERROR', 'requestId must be a valid identifier.');
    }

    const runId = runIdByTenantRequest.get(tenantRequestKey(actor.tenantId, requestId));
    if (!runId) {
      return wb30Err('NOT_FOUND', `Usage entry for requestId "${requestId}" was not found.`);
    }

    const stored = runs.get(runId);
    const runCheck = await verifyActorCanReadRun(actor, stored);
    if (!runCheck.ok) {
      return runCheck;
    }

    const merged = await observeRun(runCheck.data);
    return wb30Ok(
      toUsageLedgerEntry(merged, merged.endedAt ?? runCheck.data.startedAt, runCheck.data.connectionId),
      200,
    );
  }

  async function persistAssistantReplyInTx(
    actor: Wb30ActorContext,
    input: RecordAssistantReplyInput,
  ): Promise<Wb30Result<Wb30ConversationMessage>> {
      const existing = conversations.get(input.conversationId);
      const convCheck = await verifyActorCanReadConversation(actor, existing);
      if (!convCheck.ok) {
        return convCheck;
      }
      const verifiedConv = convCheck.data;

      const sourceMsg = verifiedConv.messages.find(
        (m) => m.ref.messageId === input.sourceMessageId,
      );
      if (!sourceMsg) {
        return wb30Err(
          'NOT_FOUND',
          `Source message "${input.sourceMessageId}" was not found in conversation "${input.conversationId}".`,
        );
      }

      const run = runs.get(input.runId);
      if (
        !run ||
        run.tenantId !== actor.tenantId ||
        run.conversationId !== verifiedConv.conversationId ||
        run.requestId !== input.requestId
      ) {
        return wb30Err(
          'NOT_FOUND',
          `Run "${input.runId}" with requestId "${input.requestId}" was not found for conversation.`,
        );
      }

      const nowIso = ports.clock.nowIso();
      const nextVersionSeq = verifiedConv.versionSeq + 1;
      const nextRevision = `rev-${nextVersionSeq}`;
      const nextSeq = verifiedConv.messages.length + 1;
      const existingIds = new Set(verifiedConv.messages.map((m) => m.ref.messageId));

      const replyMessageId =
        input.messageId && isValidWb30Identifier(input.messageId)
          ? input.messageId
          : mintUniqueId(
              'msg',
              `${verifiedConv.conversationId}:reply:${input.runId}:${nextSeq}`,
              (id) => existingIds.has(id),
            );

      if (replyMessageId === input.sourceMessageId) {
        return wb30Err(
          'VALIDATION_ERROR',
          'replyMessageId must be distinct from sourceMessageId.',
        );
      }
      if (existingIds.has(replyMessageId)) {
        return wb30Err(
          'REVISION_CONFLICT',
          `Reply message "${replyMessageId}" already exists in conversation.`,
        );
      }

      const sourceLinkKey = `link_${sourceMsg.ref.messageId}_to_${replyMessageId}`;
      const replyRef: Wb30Ref = Object.freeze({
        space: verifiedConv.space,
        botId: verifiedConv.botId,
        conversationId: verifiedConv.conversationId,
        messageId: replyMessageId,
        revision: nextRevision,
      });

      const replyMsg: StoredMessage = Object.freeze({
        ref: replyRef,
        seq: nextSeq,
        role: 'assistant',
        authorId: verifiedConv.botId,
        text: input.text,
        createdAt: nowIso,
        requestId: input.requestId,
        runId: input.runId,
        sourceLinkKey,
        sourceMessageId: sourceMsg.ref.messageId,
        attachmentIds: Object.freeze([]),
        contextRevision: null,
        quoteRefs: Object.freeze([]),
      });

      const mergedArtifacts =
        input.artifactRefs && input.artifactRefs.length > 0
          ? Object.freeze([...verifiedConv.artifactRefs, ...input.artifactRefs])
          : verifiedConv.artifactRefs;

      const updatedConv: StoredConversation = Object.freeze({
        ...verifiedConv,
        revision: nextRevision,
        versionSeq: nextVersionSeq,
        messages: Object.freeze([...verifiedConv.messages, replyMsg]),
        artifactRefs: mergedArtifacts,
        updatedAt: nowIso,
      });

      conversations.set(verifiedConv.conversationId, updatedConv);
      return wb30Ok(toConversationMessage(replyMsg), 201);
  }

  async function recordAssistantReply(
    actor: Wb30ActorContext,
    input: RecordAssistantReplyInput,
  ): Promise<Wb30Result<Wb30ConversationMessage>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) return baseAuth;
    if (actor.role === 'readonly' || actor.role === 'reviewer') {
      return wb30Err('READ_ONLY_ROLE', 'Read-only role cannot persist assistant replies.');
    }
    if (
      !isValidWb30Identifier(input.conversationId) || !isValidWb30Identifier(input.sourceMessageId) ||
      !isValidWb30Identifier(input.runId) || !isValidWb30Identifier(input.requestId)
    ) return wb30Err('VALIDATION_ERROR', 'Invalid identifiers for assistant reply.');
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      return wb30Err('VALIDATION_ERROR', 'Assistant reply text must be non-empty.');
    }
    return ports.transactionRunner.runInTransaction(() => persistAssistantReplyInTx(actor, input));
  }

  function getRunCount(tenantId: string): number {
    let count = 0;
    for (const run of runs.values()) {
      if (run.tenantId === tenantId) {
        count += 1;
      }
    }
    return count;
  }

  function getRunBotRevision(tenantId: string, runId: string): string | null {
    const run = runs.get(runId);
    if (!run || run.tenantId !== tenantId) {
      return null;
    }
    return run.botRevision;
  }

  function getLatestRunBotRevision(tenantId: string, botId: string): string | null {
    let latest: StoredRun | null = null;
    for (const run of runs.values()) {
      if (run.tenantId !== tenantId || run.botId !== botId) {
        continue;
      }
      if (!latest || run.startedAt >= latest.startedAt) {
        latest = run;
      }
    }
    return latest ? latest.botRevision : null;
  }

  return {
    readPort,
    getMessageByRef: readPort.getMessageByRef,
    getMessagesByIds: readPort.getMessagesByIds,
    createConversation,
    createTurn,
    getConversation,
    createBranch,
    getRun,
    stopRun,
    listRecentConversations,
    searchAuthorizedMessages,
    listUsageLedger,
    getUsageByRequestId,
    recordAssistantReply,
    getRunCount,
    getRunBotRevision,
    getLatestRunBotRevision,
    captureSnapshot,
    restoreSnapshot,
  };
}
