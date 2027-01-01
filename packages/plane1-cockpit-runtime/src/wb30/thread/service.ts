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
  WB30_ERROR_HTTP_STATUS,
  executeIdempotentCommand,
  isValidWb30Identifier,
  parseRef,
  parseSpace,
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
  type ContextManifestSnapshot,
  type Wb30Error,
  type Wb30AuditRecord,
  type Wb30OutboxEvent,
  type Wb30CommandExecutionOutcome,
  sanitizeWb30AuditMetadata,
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
  readonly connectionId?: string;
  readonly configuredModelId: string;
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

const LIVE = 'byos_internal_self_use';
type StartCmd = CreateConversationCmd | CreateTurnCmd;
type RunIdentity = Pick<StoredRun, 'tenantId' | 'runId' | 'requestId'>;
type Binding = Pick<StoredRun, 'configuredModelId'> & { connectionId: string };
type TokenCounts = Readonly<{
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens?: number | null;
}>;

export type Wb30LivePreparedRun = Readonly<Binding & {
  preparedId: string;
  executionChannel: typeof LIVE;
  releaseUnused(reason?: string): void | Promise<void>;
}>;

export type Wb30LivePrepareRunInput = Readonly<Binding & {
  tenantId: string;
  actorId: string;
  botId: string;
  space: Wb30Space;
  operationId: string;
  conversationId?: string;
  promptText: string;
  requestSignal?: AbortSignal;
}>;

export type Wb30LiveRunCompleteInput = Readonly<{
  runId: string;
  finalText: string;
  usage?: TokenCounts | null;
  reportedModelId?: string | null;
  receiptId?: string;
  endedAt?: string;
}>;

export type Wb30LiveRunFailInput = Readonly<{ runId: string; failureReason: string; endedAt?: string }>;
export type Wb30LiveRunStoppedInput = Readonly<{
  runId: string;
  stopReceiptId: string | null;
  endedAt: string;
  failed?: boolean;
  failureReason?: string | null;
}>;

export interface Wb30LiveRunCallbacks {
  onComplete(input: Wb30LiveRunCompleteInput): Promise<void>;
  onFail(input: Wb30LiveRunFailInput): Promise<void>;
  onStopped(input: Wb30LiveRunStoppedInput): Promise<void>;
}

export type Wb30LiveRunLaunchMeta = Omit<Wb30LivePrepareRunInput, 'requestSignal' | 'operationId'> &
  RunIdentity & Readonly<{ conversationId: string; messageId: string; callbacks: Wb30LiveRunCallbacks }>;

export type Wb30LiveRunObservation = Readonly<{
  runId: string;
  state: Wb30RunState;
  actualExecutionChannel: typeof LIVE;
  actualModelVersion: string;
  usage: Wb30RunUsage;
  steps?: readonly Wb30RunStep[];
  stopReceiptId?: string | null;
  failureReason?: string | null;
  endedAt?: string | null;
}>;
export type Wb30LiveExecutorObservation = Wb30LiveRunObservation;

type StopObservation = Pick<Wb30LiveRunObservation, 'stopReceiptId' | 'endedAt' | 'failureReason'> &
  Readonly<{ state: 'stopping' | 'stopped' | 'stop_failed' | 'completed' | 'failed' }>;

export interface Wb30LiveExecutorPort {
  prepareRun(input: Wb30LivePrepareRunInput): Promise<Wb30Result<Wb30LivePreparedRun>>;
  launchPreparedRun(prepared: Wb30LivePreparedRun, meta: Wb30LiveRunLaunchMeta): void | Promise<void>;
  getRun(runId: string, tenantId?: string): Wb30LiveRunObservation | null | Promise<Wb30LiveRunObservation | null>;
  requestStop(runId: string, reason: string, callbacks: Pick<Wb30LiveRunCallbacks, 'onStopped'>):
    Promise<Wb30Result<StopObservation>>;
}

type BudgetRun = Pick<StoredRun, 'space' | 'botId' | 'runId' | 'requestId' | 'conversationId'> &
  Pick<Wb30Cmd, 'operationId' | 'expectedPolicyEpoch'>;
type LiveSettlement = TokenCounts & { receiptId: string; actualModelVersion: string };

export type ThreadReservedBudgetInfo = Readonly<Binding & {
  modelRevisionSnapshot: string;
  billingOwner: string;
  currency: string;
  executionChannel?: Wb30ExecutionChannel | null;
}>;

/** Structural port keeps the thread independent of model storage and external drivers. */
export interface ThreadModelBudgetPort {
  peekExecutionBinding?(tenantId: string, botId: string, space: Wb30Space): Promise<Readonly<Binding & {
    modelRevision: string;
    executionChannel: Wb30ExecutionChannel | null;
    connectionAvailable: boolean;
  }> | null>;

  reserveForRun(actor: Wb30ActorContext, input: BudgetRun &
    Pick<StoredRun, 'modelRevision' | 'actualExecutionChannel' | 'actualModelVersion'>):
    Promise<Wb30Result<ThreadReservedBudgetInfo | null>>;

  recordInitialUsage(actor: Wb30ActorContext, input: BudgetRun &
    Omit<ThreadReservedBudgetInfo, 'currency'> & Pick<StoredRun, 'actualExecutionChannel' | 'actualModelVersion'>):
    Promise<Wb30Result<unknown> | void>;

  settleOnTerminal?(actor: Wb30ActorContext, input: BudgetRun & Readonly<{
    usage: Wb30RunUsage;
    runState: 'completed' | 'stopped' | 'failed';
    live?: LiveSettlement;
  }>): Promise<Wb30Result<unknown> | void>;

  releaseOnFailure?(actor: Wb30ActorContext, input: Omit<BudgetRun, 'conversationId'> & Readonly<{
    reason: string;
    runState: 'stopped' | 'failed';
    systemScoped: boolean;
  }>): Promise<Wb30Result<unknown>>;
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
  readonly recoveryAuditStore?: AuditPort;
  readonly getRequestSignal?: () => AbortSignal | undefined;
  readonly isInActiveTransaction?: () => boolean;
  readonly runOutsideTransaction?: <T>(fn: () => T) => T;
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
  readonly coldStartRepaired: boolean;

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

function isTerminalRunState(state: Wb30RunState): boolean {
  return (
    state === 'completed' ||
    state === 'stopped' ||
    state === 'failed' ||
    state === 'stop_failed'
  );
}

const liveFailureReasons = new Set([
  'actor_revoked', 'live_stopped', 'live_launch_failed', 'live_stop_failed', 'live_execution_failed', 'live_upstream_error',
  'live_executor_timeout', 'live_executor_aborted', 'live_stream_eof', 'upstream_stream_eof',
  'upstream_process_error', 'upstream_non_zero_exit', 'upstream_timeout', 'upstream_aborted',
  'runtime_restarted_before_completion', 'actor_revoked_before_completion', 'run_stopped',
  'stop_failed', 'stop_timeout', 'executor_shutdown', 'server_shutdown', 'user_cancelled',
  'model_binding_changed_before_commit', 'channel_switched_to_live_byos', 'live_byos_executor_disabled',
]);

function sanitizeLiveFailureReason(raw: string | null | undefined, fallback = 'live_execution_failed'): string {
  const code = typeof raw === 'string' ? raw.trim() : '';
  return liveFailureReasons.has(code) ? code : fallback;
}

function rejection(code: Wb30Error['code'], message: string, extra?: Pick<Wb30Error, 'details' | 'currentRevision'>) {
  const httpStatus = WB30_ERROR_HTTP_STATUS[code];
  return { ok: false, httpStatus, error: { code, message, httpStatus, retryable: false, ...extra } } as const;
}

function liveDisabled() {
  return rejection('CAPABILITY_UNSUPPORTED', 'Live BYOS executor is disabled.', {
    details: { reason: 'live_byos_executor_disabled', silentFallbackBlocked: true },
  });
}

// A nested command cannot know whether its outer publication will succeed.
function nestedCommandError() {
  return wb30Err('REVISION_CONFLICT', 'Run commands require an independent transaction.', { retryable: true });
}

class LiveTxRollbackError extends Error {
  readonly error: Wb30Error;

  constructor(reason: Wb30Error | 'REVISION_CONFLICT' | 'CAPABILITY_UNSUPPORTED', message = '') {
    super(typeof reason === 'string' ? message : reason.message);
    this.error = typeof reason === 'string'
      ? { code: reason, message, httpStatus: WB30_ERROR_HTTP_STATUS[reason], retryable: true }
      : reason;
  }
}

function mergeRunWithObservation(
  stored: StoredRun,
  obs: OfflineExecutorObservation | Wb30LiveRunObservation | null,
): Wb30ThreadRunResult {
  const state = stored.state === 'stopping' && obs?.state === 'running' ? stored.state : obs?.state ?? stored.state;
  const reason = obs?.failureReason ?? stored.failureReason;
  return Object.freeze({
    runId: stored.runId,
    requestId: stored.requestId,
    ref: stored.ref,
    revision: stored.revision,
    botRevision: stored.botRevision,
    modelRevision: stored.modelRevision,
    state,
    steps: obs?.steps?.length ? obs.steps : stored.steps,
    startedAt: stored.startedAt,
    endedAt: obs?.endedAt ?? stored.endedAt,
    configuredModelId: stored.configuredModelId,
    actualExecutionChannel: stored.actualExecutionChannel,
    actualModelVersion: obs?.actualModelVersion || stored.actualModelVersion,
    usage: obs?.usage.state === 'confirmed' ? obs.usage : stored.usage,
    stopReceiptId: state === 'stopped' ? (obs?.stopReceiptId ?? stored.stopReceiptId) : null,
    failureReason: stored.actualExecutionChannel === LIVE && reason != null
      ? sanitizeLiveFailureReason(reason) : reason,
  });
}

function toUsageLedgerEntry(view: GetRunResult, stored: StoredRun): Wb30UsageLedgerEntry {
  const usage = view.usage.state === 'confirmed' ? view.usage : null;
  return Object.freeze({
    requestId: view.requestId,
    runId: view.runId,
    configuredModelId: view.configuredModelId,
    actualExecutionChannel: view.actualExecutionChannel,
    actualModelVersion: view.actualModelVersion,
    connectionId: stored.connectionId ?? `conn-${view.actualExecutionChannel}`,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    totalTokens: usage?.totalTokens ?? null,
    costCents: usage?.costCents ?? null,
    currency: usage?.currency ?? null,
    recordedAt: view.endedAt ?? stored.startedAt,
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

  // Rollback also calls restoreSnapshot. Recovery belongs only here, after registration has restored all runs.
  const coldStartRepaired = convergeStrandedLiveRunsOnColdStart();

  function convergeStrandedLiveRunsOnColdStart() {
    let changed = false;
    for (const run of runs.values()) {
      if (run.actualExecutionChannel !== LIVE) continue;
      const stranded = run.state === 'running' || run.state === 'stopping';
      const state = stranded ? 'failed' : run.state;
      const failureReason = stranded ? 'runtime_restarted_before_completion'
        : run.failureReason == null ? null : sanitizeLiveFailureReason(run.failureReason);
      let usage = run.usage;
      if (stranded || (state !== 'completed' && isTerminalRunState(state) && usage.state !== 'confirmed')) {
        const reason = failureReason ?? (state === 'stopped' ? 'run_stopped' : 'live_execution_failed');
        if (usage.state !== 'unavailable' || usage.reason !== reason) usage = { state: 'unavailable', reason };
      } else if (usage.state === 'unavailable' && usage.reason !== 'upstream_usage_incomplete') {
        const reason = sanitizeLiveFailureReason(usage.reason);
        if (usage.reason !== reason) usage = { state: 'unavailable', reason };
      }
      if (!stranded && failureReason === run.failureReason && usage === run.usage) continue;
      const endedAt = stranded ? ports.clock.nowIso() : run.endedAt;
      const versionSeq = run.versionSeq + (stranded ? 1 : 0);
      runs.set(run.runId, Object.freeze({
        ...run, state, usage, failureReason, endedAt, versionSeq,
        revision: stranded ? `run-rev-${versionSeq}` : run.revision,
        updatedAt: stranded ? endedAt! : run.updatedAt,
      }));
      changed = true;
    }
    // Older releases copied the same diagnostic into both the audit and outbox.
    for (const store of [ports.recoveryAuditStore, ports.outboxStore]) {
      if (runs.size && store && sanitizeLegacyReleaseReasons(store)) changed = true;
    }
    return changed;
  }

  function sanitizeLegacyReleaseReasons(store: AuditPort | OutboxPort): boolean {
    if (!('captureSnapshot' in store && typeof store.captureSnapshot === 'function' &&
          'restoreSnapshot' in store && typeof store.restoreSnapshot === 'function')) return false;
    const records: readonly (Wb30AuditRecord | Wb30OutboxEvent)[] = store.captureSnapshot();
    let changed = false;
    const repaired = records.map(record => {
      const audit = 'metadata' in record;
      if (audit ? record.action !== 'wb30.model.budget.release' : record.eventType !== 'wb30.budget.released') return record;
      const data = audit ? record.metadata : record.payload;
      if (typeof data.requestId !== 'string' || typeof data.reason !== 'string') return record;
      const id = runIdByTenantRequest.get(tenantRequestKey(record.tenantId, data.requestId));
      if (!id || runs.get(id)?.actualExecutionChannel !== LIVE) return record;
      const reason = sanitizeLiveFailureReason(data.reason);
      if (reason === data.reason) return record;
      changed = true;
      return { ...record, [audit ? 'metadata' : 'payload']: { ...data, reason } };
    });
    if (changed) store.restoreSnapshot(repaired);
    return changed;
  }

  async function observeRun(stored: StoredRun) {
    if (isTerminalRunState(stored.state)) return mergeRunWithObservation(stored, null);
    const live = stored.actualExecutionChannel === LIVE;
    const observed = live
      ? await ports.liveExecutor?.getRun(stored.runId, stored.tenantId)
      : await ports.offlineExecutor.getRun(stored.runId);
    const latest = runs.get(stored.runId) ?? stored;
    const valid = observed?.runId === latest.runId && (!live || observed.actualExecutionChannel === LIVE);
    return mergeRunWithObservation(latest, valid && !isTerminalRunState(latest.state) ? observed : null);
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
    return parsed.ok ? runLiveAwareCommand(actor, parsed.data) : parsed;
  }

  async function createTurn(
    actor: Wb30ActorContext,
    rawInput: unknown,
    pathConversationId?: string,
  ): Promise<Wb30Result<CreateTurnResult>> {
    const parsed = parseCreateTurnCmd(rawInput, pathConversationId);
    return parsed.ok ? runLiveAwareCommand(actor, parsed.data) : parsed;
  }

  // These checks are read-only. Repeat them under the command lock after a potentially slow prepare.
  async function validateStart(actor: Wb30ActorContext, cmd: StartCmd) {
    const { space, botId, expectedRevision, expectedPolicyEpoch, modelRevision } = cmd;
    let existing: StoredConversation | undefined;
    if ('conversationId' in cmd) {
      if (expectedRevision === null) {
        return wb30Err('VALIDATION_ERROR', 'CreateTurnCmd.expectedRevision is required and must be a non-null revision identifier.');
      }
      const target = await verifyActorCanReadConversation(actor, conversations.get(cmd.conversationId));
      if (!target.ok) return target;
      existing = target.data;
      if (!spacesEqual(space, existing.space)) {
        return wb30Err('FORBIDDEN', 'Command space does not match target conversation space.');
      }
      if (existing.botId !== botId) {
        return wb30Err('FORBIDDEN', `Bot "${botId}" does not match conversation bot "${existing.botId}".`);
      }
      if (expectedRevision !== existing.revision) {
        return wb30Err('REVISION_CONFLICT',
          `Expected conversation revision "${expectedRevision}" does not match current "${existing.revision}".`,
          { currentRevision: existing.revision });
      }
    } else if (expectedRevision !== null) {
      return wb30Err('VALIDATION_ERROR', 'CreateConversationCmd.expectedRevision must be null when creating a new conversation.');
    }

    const check = await ports.botPolicy.assertCanStart(actor, { botId, space });
    if (!check.ok) return check;
    const policy = check.data;
    if (policy.lifecycle !== 'active' || !policy.capabilities.canStart) {
      return wb30Err('FORBIDDEN', policy.capabilities.unavailableReason ??
        `Bot "${botId}" cannot start a run in lifecycle "${policy.lifecycle}".`);
    }
    if (policy.policyEpoch !== expectedPolicyEpoch || actor.policyEpoch !== expectedPolicyEpoch) {
      return wb30Err('REVISION_CONFLICT', `Policy epoch ${expectedPolicyEpoch} is stale (current: ${policy.policyEpoch}).`,
        existing ? { currentRevision: existing.revision } : {
          details: { expectedPolicyEpoch, currentPolicyEpoch: policy.policyEpoch },
        });
    }
    if (policy.modelRevision !== modelRevision) {
      return wb30Err('REVISION_CONFLICT', `Model revision "${modelRevision}" does not match current "${policy.modelRevision}".`,
        { currentRevision: policy.modelRevision });
    }

    const message = 'message' in cmd ? cmd.message : cmd.firstMessage;
    const quotes = await validateQuoteRefs(actor, message.quoteRefs);
    if (!quotes.ok) return quotes;
    let manifest: ContextManifestSnapshot | undefined;
    if (message.contextRevision) {
      const context = await ports.contextManifest.resolveContextManifest(actor, {
        botId, space, contextRevision: message.contextRevision,
        conversationId: 'conversationId' in cmd ? cmd.conversationId : cmd.draftId,
      });
      if (!context.ok) return context;
      manifest = context.data;
      if (!spacesEqual(manifest.space, space) || manifest.botId !== botId ||
          (existing && manifest.conversationId !== existing.conversationId)) {
        return wb30Err('FORBIDDEN', 'Staged context manifest does not match the requested conversation.');
      }
    }
    return wb30Ok({ existing, policy, message, manifest });
  }

  async function prepareLiveRun(actor: Wb30ActorContext, cmd: StartCmd): Promise<Wb30Result<Wb30LivePreparedRun | null>> {
    const { tenantId, actorId } = actor;
    const { operationId, botId, space } = cmd;
    // Core remains the authority for replays, denied audits and validation errors.
    const fallback = wb30Ok(null);
    if (await ports.operationStore.get({ tenantId, actorId, operationId }) ||
        actor.role === 'readonly' || actor.role === 'reviewer' || actor.policyEpoch !== cmd.expectedPolicyEpoch ||
        !(await ports.authorize(actor, null)).ok || !(await ports.authorize(actor, space)).ok) return fallback;

    const binding = await ports.modelBudgetPort?.peekExecutionBinding?.(tenantId, botId, space);
    if (!binding?.connectionAvailable || binding.executionChannel !== LIVE ||
        binding.modelRevision !== cmd.modelRevision) return fallback;
    const checked = await validateStart(actor, cmd);
    if (!checked.ok) return fallback;
    if (!ports.liveExecutor) return liveDisabled();
    return ports.liveExecutor.prepareRun({
      tenantId, actorId, operationId, botId, space,
      connectionId: binding.connectionId, configuredModelId: binding.configuredModelId,
      promptText: checked.data.message.text, conversationId: checked.data.existing?.conversationId,
      requestSignal: ports.getRequestSignal?.(),
    });
  }

  // Cover preparation through handoff, without holding a core operation lock or txQueue during I/O.
  const inFlightOperationKeys = new Map<string, Promise<void>>();

  async function runLiveAwareCommand(actor: Wb30ActorContext, cmd: StartCmd): Promise<Wb30Result<CreateConversationResult>> {
    if (ports.isInActiveTransaction?.()) return nestedCommandError();
    const key = `${actor.tenantId}\u0000${actor.actorId}\u0000${cmd.operationId}`;
    const previous = inFlightOperationKeys.get(key);
    let resolve!: () => void;
    const promise = new Promise<void>((ready) => { resolve = ready; });
    inFlightOperationKeys.set(key, promise);
    try {
      await previous;
      const result = await prepareLiveRun(actor, cmd);
      if (!result.ok) return result;
      return await commitAndLaunch(actor, cmd, result.data);
    } finally {
      resolve();
      if (inFlightOperationKeys.get(key) === promise) inFlightOperationKeys.delete(key);
    }
  }

  async function commitAndLaunch(actor: Wb30ActorContext, cmd: StartCmd, prepared: Wb30LivePreparedRun | null) {
    const { operationId, space, expectedPolicyEpoch, expectedRevision, ...payload } = cmd;
    const { botId, modelRevision } = cmd;
    const { tenantId, actorId } = actor;
    const turn = 'conversationId' in cmd;
    const action = turn ? 'wb30.thread.turn.create' : 'wb30.thread.conversation.create';
    const message = turn ? cmd.message : cmd.firstMessage;
    let handedOff = false;
    let released = false;

    async function safeReleaseUnused(reason: string) {
      if (released || !prepared) return;
      released = true;
      try { await prepared.releaseUnused(reason); } catch { /* Keep the primary outcome. */ }
    }

    try {
      const result = await executeIdempotentCommand<typeof payload, CreateConversationResult>({
        actor, action, payload, cmd: { operationId, space, expectedPolicyEpoch, expectedRevision },
        authorize: ports.authorize,
        operationStore: ports.operationStore,
        auditStore: ports.auditStore,
        outboxStore: ports.outboxStore,
        clock: ports.clock,
        transactionRunner: ports.transactionRunner,
        auditMetadata: {
          ...(turn ? { conversationId: cmd.conversationId } : { draftId: cmd.draftId }),
          botId, modelRevision, attachmentCount: message.attachmentIds.length, quoteCount: message.quoteRefs.length,
        },
        execute: () => startInTransaction(actor, cmd, prepared),
      });
      if (prepared && result.ok && !result.replayed) {
        const { conversationId, runId, requestId, messageId, configuredModelId } = result.data;
        const callbacks = liveCallbacks(actor, { tenantId, runId, requestId });
        try {
          await outside(() => ports.liveExecutor!.launchPreparedRun(prepared, {
            tenantId, actorId, botId, space, conversationId, messageId, runId, requestId,
            connectionId: prepared.connectionId, configuredModelId, promptText: message.text, callbacks,
          }));
          handedOff = true;
        } catch {
          await safeReleaseUnused('live_launch_failed');
          try { await callbacks.onFail({ runId, failureReason: 'live_launch_failed' }); }
          catch { /* A failed publication leaves a recoverable running snapshot. */ }
        }
      }
      return result;
    } catch (err) {
      if (!(err instanceof LiveTxRollbackError)) throw err;
      // The host has discarded the nested reservation, usage and any denial audit together.
      const { error } = err;
      if (error.httpStatus === 403 || error.code === 'UNAUTHENTICATED') {
        const createdAt = ports.clock.nowIso();
        await ports.auditStore.append({
          auditId: `aud_${sha256Hex(`${tenantId}:${actorId}:${operationId}:${action}:denied:${createdAt}`).slice(0, 24)}`,
          tenantId, actorId, actorRole: actor.role, deploymentId: actor.deploymentId,
          bootGeneration: actor.bootGeneration, policyEpoch: actor.policyEpoch, controlEpoch: actor.controlEpoch,
          operationId, action, space, resourceId: turn ? cmd.conversationId : null, revision: null,
          outcome: 'denied', errorCode: error.code, metadata: sanitizeWb30AuditMetadata({ botId }), createdAt,
        });
      }
      return wb30Err(error.code, error.message, { ...error, operationId });
    } finally {
      if (!handedOff) await safeReleaseUnused('tx_aborted_or_replayed');
    }
  }

  async function startInTransaction(
    actor: Wb30ActorContext,
    cmd: StartCmd,
    prepared: Wb30LivePreparedRun | null,
  ): Promise<Wb30CommandExecutionOutcome<CreateConversationResult>> {
    const { tenantId, actorId } = actor;
    const { botId, space, operationId, modelRevision, expectedPolicyEpoch } = cmd;
    const checked = await validateStart(actor, cmd);
    if (!checked.ok) {
      const target = 'conversationId' in cmd ? conversations.get(cmd.conversationId) : undefined;
      return target?.tenantId === tenantId && checked.error.code !== 'NOT_FOUND'
        ? { ...checked, resourceId: target.conversationId, revision: target.revision }
        : checked;
    }
    const { existing, policy, message, manifest } = checked.data;
    const target = existing ? { resourceId: existing.conversationId, revision: existing.revision } : {};
    const noTransfer = manifest?.noTransfer ?? false;
    const attachmentIds = noTransfer ? Object.freeze([]) : message.attachmentIds;
    const contextSelections = Object.freeze(noTransfer ? [] : [...(manifest?.selections ?? [])]);

    // Pin the current B1 revision, then enforce B2 tool access before reserving any budget.
    const role = await ports.roleSnapshotPort?.getCurrentRoleSnapshot(actor, { botId, space });
    if (role && !role.ok && role.error.code !== 'NOT_FOUND') return { ...role, ...target };
    const botRevision = role?.ok ? role.data.botRevision : policy.botRevision;
    if (ports.toolAccessPort && (attachmentIds.length || contextSelections.length)) {
      const access = await ports.toolAccessPort.evaluateToolAccess({
        actor, space, operationId, actionName: 'wb30.thread.attachment.read',
        targetResourceId: existing?.conversationId ?? botId,
      }, botId, 'attachment');
      if (!access.ok) return { ...access, ...target };
    }

    const now = ports.clock.nowIso();
    const conversationId = existing?.conversationId ?? mintUniqueId(
      'conv', `${tenantId}:${actorId}:${operationId}:conv`, (id) => conversations.has(id),
    );
    const versionSeq = (existing?.versionSeq ?? 0) + 1;
    const revision = `rev-${versionSeq}`;
    const messages = existing?.messages ?? [];
    const seq = messages.length + 1;
    const messageId = mintUniqueId('msg', `${conversationId}:${seq}:${operationId}`,
      (id) => messages.some((m) => m.ref.messageId === id));
    const runId = mintUniqueId('run', `${conversationId}:${messageId}:${operationId}`, (id) => runs.has(id));
    const requestId = mintUniqueId('req', `${tenantId}:${runId}:${operationId}`,
      (id) => runIdByTenantRequest.has(tenantRequestKey(tenantId, id)));
    const ref = Object.freeze({ space, botId, conversationId, messageId, revision });

    const budget = ports.modelBudgetPort;
    const run = { operationId, space, expectedPolicyEpoch, botId, runId, requestId, conversationId };
    const plan = {
      actualExecutionChannel: prepared ? LIVE : ports.executionChannel ?? 'offline-stub',
      actualModelVersion: prepared?.configuredModelId ?? 'offline-stub-v1',
    } as const;
    const reservation = await budget?.reserveForRun(actor, { ...run, ...plan, modelRevision });
    if (reservation && !reservation.ok) {
      if (prepared) throw new LiveTxRollbackError(reservation.error);
      return { ...reservation, ...target };
    }
    const reserved = reservation?.data;
    if (prepared && !reserved) {
      throw new LiveTxRollbackError('CAPABILITY_UNSUPPORTED', 'Model partition missing for live BYOS run.');
    }
    if (prepared ? prepared.executionChannel !== LIVE || reserved?.executionChannel !== LIVE ||
        reserved.connectionId !== prepared.connectionId || reserved.configuredModelId !== prepared.configuredModelId ||
        reserved.modelRevisionSnapshot !== modelRevision : reserved?.executionChannel === LIVE) {
      throw new LiveTxRollbackError('REVISION_CONFLICT', 'Execution binding changed before commit.');
    }

    const configuredModelId = reserved?.configuredModelId ?? policy.configuredModelId;
    const observation = prepared ? {
      state: 'running' as const, startedAt: now, steps: Object.freeze([]),
      endedAt: null, stopReceiptId: null, failureReason: null,
      usage: Object.freeze({ state: 'pending' as const, reason: 'awaiting_live_byos_completion' }),
      ...plan,
    } : await ports.offlineExecutor.startRun({
      runId, requestId, tenantId, actorId, ref, configuredModelId, promptText: message.text,
      contextMessageIds: Object.freeze(manifest?.messageIds.length ? [...manifest.messageIds] : [messageId]),
      contextSelections, knowledgeRefs: Object.freeze([...(manifest?.knowledgeRefs ?? [])]), noTransfer,
    });
    const actualExecutionChannel = prepared ? LIVE : ports.executionChannel ?? observation.actualExecutionChannel;
    const { actualModelVersion, state, steps, startedAt, endedAt, stopReceiptId, failureReason, usage } = observation;
    if (budget && reserved) {
      const recorded = await budget.recordInitialUsage(actor, {
        ...run, configuredModelId, actualExecutionChannel, actualModelVersion,
        modelRevisionSnapshot: reserved.modelRevisionSnapshot,
        connectionId: reserved.connectionId, billingOwner: reserved.billingOwner,
      });
      if (prepared && !recorded?.ok) {
        if (recorded) throw new LiveTxRollbackError(recorded.error);
        throw new LiveTxRollbackError('CAPABILITY_UNSUPPORTED', 'Initial live usage was not recorded.');
      }
    }

    const userMessage: StoredMessage = Object.freeze({
      ref, seq, role: 'user', authorId: actorId, text: message.text, createdAt: now,
      requestId, runId, sourceLinkKey: null, sourceMessageId: null, attachmentIds,
      contextRevision: message.contextRevision ?? null, quoteRefs: message.quoteRefs,
    });
    const pinnedModel = reserved?.modelRevisionSnapshot ?? policy.modelRevision;
    conversations.set(conversationId, Object.freeze({
      ...(existing ?? {
        tenantId, ownerActorId: actorId, botId, space, conversationId, title: buildConversationTitle(message.text),
        parentConversationId: null, artifactRefs: Object.freeze([]), createdAt: now,
      }),
      botRevision, modelRevision: pinnedModel, revision, versionSeq,
      messages: Object.freeze([...messages, userMessage]), updatedAt: now,
    }));
    const ids = { conversationId, messageId, runId, requestId, actualExecutionChannel };
    const data = { ...ids, botRevision, configuredModelId, actualModelVersion };
    runs.set(runId, Object.freeze({
      ...data, tenantId, ownerActorId: actorId, botId, space, modelRevision: pinnedModel, ref,
      ...(reserved ? { connectionId: reserved.connectionId } : {}),
      revision: 'run-rev-1', versionSeq: 1, state, steps, startedAt, endedAt,
      stopReceiptId, stopOperationId: null, failureReason, usage, updatedAt: now,
    }));
    runIdByTenantRequest.set(tenantRequestKey(tenantId, requestId), runId);

    const banner = !existing && actualExecutionChannel === LIVE
      ? { executionModeBanner: WB30_BYOS_INTERNAL_SELF_USE_BANNER } : {};
    return {
      ok: true, resourceId: conversationId, revision, httpStatus: 201,
      buildData: (receipt) => Object.freeze({ receipt, ...data, ...banner }),
      auditMetadata: actualExecutionChannel === LIVE ? {
        ...data, internalSelfUseNotice: WB30_BYOS_INTERNAL_SELF_USE_BANNER, externalCustomerDeliveryBlocked: true,
      } : data,
      outboxEvents: existing ? [{ eventType: 'wb30.thread.turn.created', payload: ids }] : [
        { eventType: 'wb30.thread.conversation.created', payload: { conversationId, messageId, botId, botRevision } },
        { eventType: 'wb30.thread.run.started', payload: ids },
      ],
    };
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

  function outside<T>(fn: () => T): T {
    return ports.runOutsideTransaction ? ports.runOutsideTransaction(fn) : fn();
  }

  function liveCallbacks(actor: Wb30ActorContext, expected: RunIdentity): Wb30LiveRunCallbacks {
    const { tenantId, runId, requestId } = expected;

    async function terminal(
      input: { runId: string; endedAt?: string },
      apply: (run: StoredRun, endedAt: string) => Promise<void>,
    ) {
      if (input.runId !== runId || actor.tenantId !== tenantId) return;
      await outside(() => ports.transactionRunner.runInTransaction(async () => {
        const run = runs.get(runId);
        if (!run || run.tenantId !== tenantId || run.requestId !== requestId ||
            run.actualExecutionChannel !== LIVE || isTerminalRunState(run.state)) return;
        await apply(run, input.endedAt?.trim() || ports.clock.nowIso());
      }));
    }

    return {
      onComplete: (input) => terminal(input, (run, at) => completeLiveRun(actor, run, at, input)),
      onFail: (input) => terminal(input, (run, at) =>
        finalizeNonCompletedLiveRun(actor, run, at, 'failed', input.failureReason)),
      onStopped: (input) => terminal(input, (run, at) =>
        finalizeNonCompletedLiveRun(actor, run, at, input.failed ? 'stop_failed' : 'stopped',
          input.failureReason, input.stopReceiptId)),
    };
  }

  function finishRun(run: StoredRun, endedAt: string, changes: Pick<StoredRun,
    'state' | 'usage' | 'failureReason' | 'stopReceiptId'> & { actualModelVersion?: string }) {
    const versionSeq = run.versionSeq + 1;
    runs.set(run.runId, Object.freeze({
      ...run, ...changes, usage: Object.freeze(changes.usage), versionSeq, revision: `run-rev-${versionSeq}`, endedAt, updatedAt: endedAt,
    }));
  }

  async function finalizeNonCompletedLiveRun(
    actor: Wb30ActorContext,
    run: StoredRun,
    endedAt: string,
    state: 'failed' | 'stopped' | 'stop_failed',
    rawReason?: string | null,
    stopReceiptId: string | null = null,
    systemScoped = false,
  ) {
    const { botId, runId, space, requestId } = run;
    const fallback = state === 'stopped' ? 'run_stopped'
      : state === 'stop_failed' ? 'live_stop_failed' : 'live_execution_failed';
    const reason = sanitizeLiveFailureReason(rawReason, fallback);
    const release = await ports.modelBudgetPort?.releaseOnFailure?.(actor, {
      operationId: `op_rel_${requestId}`, space, expectedPolicyEpoch: actor.policyEpoch,
      botId, runId, requestId, reason: systemScoped ? 'actor_revoked' : reason,
      runState: state === 'stopped' ? 'stopped' : 'failed', systemScoped,
    });
    if (!release?.ok) throw new Error(`release_terminal_failed:${release?.error.code ?? 'missing_port'}`);
    finishRun(run, endedAt, {
      state, stopReceiptId: state === 'stopped' ? stopReceiptId : null,
      failureReason: state === 'stopped' ? null : reason,
      usage: run.usage.state === 'confirmed' ? run.usage : { state: 'unavailable', reason },
    });
  }

  async function completeLiveRun(
    actor: Wb30ActorContext,
    run: StoredRun,
    endedAt: string,
    input: Wb30LiveRunCompleteInput,
  ) {
    const { space, botId, runId, requestId, conversationId, messageId } = run;
    const revoked = () => finalizeNonCompletedLiveRun(
      actor, run, endedAt, 'failed', 'actor_revoked_before_completion', null, true,
    );
    if (!(await ports.authorize(actor, null)).ok || !(await ports.authorize(actor, space)).ok) return revoked();

    if (typeof input.finalText === 'string' && input.finalText.trim()) {
      const reply = await persistAssistantReply(actor, {
        conversationId, sourceMessageId: messageId, runId, requestId, text: input.finalText,
      });
      if (!reply.ok) {
        if (reply.httpStatus === 403 || reply.error.code === 'UNAUTHENTICATED') return revoked();
        throw new Error(`persist_reply_failed:${reply.error.code}`);
      }
    }
    const count = (n?: number | null) => n != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
    const inputTokens = count(input.usage?.inputTokens);
    const outputTokens = count(input.usage?.outputTokens);
    const totalTokens = count(input.usage?.totalTokens) ??
      (inputTokens !== null && outputTokens !== null ? count(inputTokens + outputTokens) : null);
    const cachedInputTokens = input.usage?.cachedInputTokens;
    const receiptId = isValidWb30Identifier(input.receiptId) ? input.receiptId : `rcpt_${requestId}`;
    const reported = input.reportedModelId?.trim();
    const actualModelVersion = isValidWb30Identifier(reported) ? reported : run.actualModelVersion;
    const usage: Wb30RunUsage = inputTokens !== null && outputTokens !== null && totalTokens !== null
      ? { state: 'confirmed', requestId, receiptId, inputTokens, outputTokens, totalTokens, costCents: null, currency: null }
      : { state: 'unavailable', reason: 'upstream_usage_incomplete' };

    const settled = await ports.modelBudgetPort?.settleOnTerminal?.(actor, {
      operationId: `op_live_${requestId}`, space, expectedPolicyEpoch: actor.policyEpoch,
      botId, runId, requestId, conversationId, usage, runState: 'completed',
      live: {
        inputTokens, outputTokens, totalTokens, receiptId, actualModelVersion,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens: count(cachedInputTokens) } : {}),
      },
    });
    if (!settled?.ok) throw new Error(`settle_terminal_failed:${settled?.error.code ?? 'missing_port'}`);
    finishRun(run, endedAt, { state: 'completed', actualModelVersion, usage, failureReason: null, stopReceiptId: null });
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
    if (!parsed.ok) return parsed;
    if (ports.isInActiveTransaction?.()) return nestedCommandError();
    const cmd = parsed.data;
    const { runId, reason, operationId, space, expectedRevision } = cmd;
    let intent: RunIdentity | undefined;
    const result = await executeIdempotentCommand<{ runId: string; reason: string }, StopRunResult>({
      actor,
      action: 'wb30.thread.run.stop',
      cmd: extractCmdEnvelope(cmd),
      payload: { runId, reason },
      authorize: ports.authorize,
      operationStore: ports.operationStore,
      auditStore: ports.auditStore,
      outboxStore: ports.outboxStore,
      clock: ports.clock,
      transactionRunner: ports.transactionRunner,
      auditMetadata: { runId },
      execute: async () => {
        const check = await verifyActorCanReadRun(actor, runs.get(runId));
        if (!check.ok) return check;
        const stored = check.data;
        const target = { resourceId: runId, revision: stored.revision };
        if (!spacesEqual(stored.space, space)) {
          return { ...rejection('FORBIDDEN', 'Stop command space does not match target run space.'), ...target };
        }
        const live = stored.actualExecutionChannel === LIVE;
        const stopping = live && stored.state === 'stopping';
        if (!stopping && expectedRevision !== null && expectedRevision !== stored.revision) {
          const conflict = rejection('REVISION_CONFLICT',
            `Expected run revision "${expectedRevision}" does not match current "${stored.revision}".`,
            { currentRevision: stored.revision });
          return { ...conflict, ...target };
        }

        let next = stored;
        if (live) {
          if (!ports.liveExecutor) return liveDisabled();
          if (!stopping && !isTerminalRunState(stored.state)) {
            const versionSeq = stored.versionSeq + 1;
            next = Object.freeze({
              ...stored, state: 'stopping', stopOperationId: operationId,
              versionSeq, revision: `run-rev-${versionSeq}`, updatedAt: ports.clock.nowIso(),
            });
            intent = { tenantId: stored.tenantId, runId, requestId: stored.requestId };
          }
        } else {
          const offline = await stopOfflineRun(actor, stored, cmd);
          if (!offline.ok) return { ...offline, ...target };
          next = offline.data;
        }

        if (next !== stored) runs.set(runId, next);
        const { requestId, revision, state, stopReceiptId } = next;
        const alreadyTerminal = isTerminalRunState(state);
        return {
          ok: true,
          resourceId: runId,
          revision,
          httpStatus: alreadyTerminal ? 200 : 202,
          buildData: (receipt) => Object.freeze({ receipt, runId, state, stopReceiptId, alreadyTerminal }),
          auditMetadata: { runId, requestId, stopState: state, alreadyTerminal, hasStopReceipt: stopReceiptId !== null },
          outboxEvents: stopping ? [] : [{
            eventType: alreadyTerminal ? 'wb30.thread.run.stop_already_terminal' : 'wb30.thread.run.stop_requested',
            payload: { runId, requestId, state, alreadyTerminal },
          }],
        };
      },
    });

    if (result.ok && !result.replayed && intent) await requestLiveStop(actor, intent, reason);
    return result;
  }

  async function requestLiveStop(actor: Wb30ActorContext, expected: RunIdentity, reason: string) {
    const { runId } = expected;
    const callbacks = liveCallbacks(actor, expected);
    let stopConfirmed = false;

    // The executor can fire and forget this callback, or await it and also report a status.
    // A failed publication must leave the original receipt retryable without a synthetic failure.
    const onStopped = async (input: Wb30LiveRunStoppedInput) => {
      if (input.runId !== runId || (!input.failed && !isValidWb30Identifier(input.stopReceiptId))) return;
      stopConfirmed = true;
      try { await callbacks.onStopped(input); } catch { /* Still stopping. */ }
    };

    let response: StopObservation | undefined;
    try {
      const result = await outside(() => ports.liveExecutor!.requestStop(runId, reason, { onStopped }));
      if (result.ok) response = result.data;
    } catch { /* A missing response is a stop failure unless the callback already confirmed it. */ }
    if (stopConfirmed || response?.state === 'stopping' ||
        response?.state === 'completed' || response?.state === 'failed') return;
    await onStopped({
      runId, endedAt: response?.endedAt ?? ports.clock.nowIso(),
      stopReceiptId: response?.stopReceiptId ?? null,
      failed: response?.state !== 'stopped',
      failureReason: response?.failureReason,
    });
  }

  async function stopOfflineRun(actor: Wb30ActorContext, stored: StoredRun, cmd: StopRunCmd): Promise<Wb30Result<StoredRun>> {
    const { operationId, reason, expectedPolicyEpoch } = cmd;
    const result = await ports.offlineExecutor.requestStop(stored.runId, { operationId, reason });
    if (!result.ok) return result;
    const obs = result.data;
    const state = stored.state === 'completed' ? 'completed' : obs.state;
    const versionSeq = stored.state !== state || stored.stopOperationId !== operationId
      ? stored.versionSeq + 1 : stored.versionSeq;
    const usage = obs.usage.state === 'confirmed' ? obs.usage : stored.usage;
    const updated: StoredRun = Object.freeze({
      ...stored, versionSeq, revision: `run-rev-${versionSeq}`, state,
      steps: obs.steps.length ? obs.steps : stored.steps,
      endedAt: obs.endedAt ?? stored.endedAt,
      stopReceiptId: state === 'stopped' ? obs.stopReceiptId ?? stored.stopReceiptId : null,
      stopOperationId: state === 'stopping' ? operationId : stored.stopOperationId,
      failureReason: obs.failureReason ?? stored.failureReason,
      usage, updatedAt: ports.clock.nowIso(),
    });
    if (usage.state === 'confirmed' && (state === 'stopped' || state === 'completed' || state === 'failed')) {
      await ports.modelBudgetPort?.settleOnTerminal?.(actor, {
        operationId, space: stored.space, expectedPolicyEpoch, botId: stored.botId, runId: stored.runId,
        requestId: stored.requestId, conversationId: stored.conversationId, usage, runState: state,
      });
    }
    return wb30Ok(updated);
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
      entriesByRequestId.set(merged.requestId, toUsageLedgerEntry(merged, stored));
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

    return wb30Ok(toUsageLedgerEntry(await observeRun(runCheck.data), runCheck.data), 200);
  }

  async function recordAssistantReply(
    actor: Wb30ActorContext,
    input: RecordAssistantReplyInput,
  ): Promise<Wb30Result<Wb30ConversationMessage>> {
    const baseAuth = await ports.authorize(actor, null);
    if (!baseAuth.ok) {
      return baseAuth;
    }
    if (actor.role === 'readonly' || actor.role === 'reviewer') {
      return wb30Err('READ_ONLY_ROLE', 'Read-only role cannot persist assistant replies.');
    }
    if (
      !isValidWb30Identifier(input.conversationId) ||
      !isValidWb30Identifier(input.sourceMessageId) ||
      !isValidWb30Identifier(input.runId) ||
      !isValidWb30Identifier(input.requestId)
    ) {
      return wb30Err('VALIDATION_ERROR', 'Invalid identifiers for assistant reply.');
    }
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      return wb30Err('VALIDATION_ERROR', 'Assistant reply text must be non-empty.');
    }

    return ports.transactionRunner.runInTransaction(() => persistAssistantReply(actor, input));
  }

  async function persistAssistantReply(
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
    coldStartRepaired,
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
