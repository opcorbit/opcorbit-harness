import { createHash, randomUUID } from 'node:crypto';
import {
  ByosClientKindSchema,
  ExecutionAuditMetadataSchema,
  ExecutionModePolicySchema,
  ExecutionModeSchema,
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionAuditMetadata,
  type ExecutionMode,
  type ExecutionModePolicy,
} from '@contracts/identity';
import {
  HandoffCreateSchema,
  HandoffReceiptSchema,
  HandoffReturnSchema,
  SourceMirrorRecordSchema,
  type HandoffCreate,
  type HandoffReceipt,
  type HandoffReturn,
  type SourceMirrorRecord,
} from '@contracts/handoff-r0';
import {
  executeByokRawEgressCall,
  type ByokRawTransport,
} from '@/ai/provider-api/byok-client';
import {
  validateByokSseRawCapture,
  validateVllmRawCapture,
  type ValidatedRawCaptureResult,
} from '@/ai/provider-api/raw-validator';
import {
  TicketEgressGuard,
  type SyncRevocationChecker,
} from '@/ai/provider-api/ticket-egress';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  assertPrivateLanVllmEndpoint,
  executeN1xVllmRawCall,
  type VllmRawTransport,
} from '@/ai/vllm/vllm-client';
import {
  ByosOutputLimitError,
  ByosRevocationAbortedError,
  ByosTimeoutError,
  assertNoNulBytes,
  buildCodexExecArgs,
  cleanupIsolatedByosWorkspace,
  createCliOutputStreamParser,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  resolveOfficialCliBinary,
  resolveSupportedCliModelFlag,
  scrubByosEnvironment,
  type ByosTerminalStatus,
  type ByosTransport,
} from '@/delegation/common';
import {
  buildOfficialCliByosSandboxPlan,
  type OfficialCliSandboxCompatFlag,
} from '@/worker/sandbox-profiles';
import {
  isByosLoopbackBindingProven,
  verifyBinaryIdentityUnchangedSync,
  verifyOfficialCliAdmission,
  type VerifiedBinaryFileIdentity,
} from '@/delegation/common/local-cli';
import { runInOsSandbox, runInOsSandboxSync } from '@/worker/sandbox-runner';
import { executeFormalToolLoop, type FormalToolLoopConfig } from './formal-tool-loop';

export type ByosClientKind = 'agy' | 'codex';

export interface ConversationTurnReceipt {
  turnId: string;
  conversationId: string;
  runId: string | null;
  operationId?: string | null;
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  cliProvider?: ByosClientKind | null;
  selectedModelId: string;
  requestedModelId?: string | null;
  reportedModelId?: string | null;
  modelDisplayMode?: 'explicit_flag' | 'provider_reported' | 'client_default';
  preSelectZeroCall: boolean;
  modelCallsExecuted: number;
  internalSelfUseNotice: string | null;
  retryInterceptionGuaranteed: boolean;
  retryInterceptionSupported: boolean;
  rawProviderCaptureRequired: boolean;
  externalCustomerDeliveryBlocked: boolean;
  policyEpoch: number;
  controlEpoch: number;
  recordedAt: string;
  durationMs?: number | null;
  exitCode?: number | null;
  terminalStatus?: ByosTerminalStatus;
  inputTokens?: number | null;
  outputTokens?: number | null;
  tokenUsageSource?: 'provider_reported' | 'not_reported';
  rawCaptureSha256?: string | null;
  canonicalArgsSha256?: string | null;
  ticketId?: string | null;
  consumedTicketIds?: string[]; executedToolNames?: string[]; toolLoopSteps?: number; stepRawCaptureSha256s?: string[];
  sandboxMechanism?: string | null;
  sandboxProfileName?: string | null;
  sandboxProfileDigest?: string | null;
  sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
  lowPrivUserActive?: boolean;
}

export interface ConversationExecutionConfig {
  ticketGuard?: TicketEgressGuard;
  checkRevocationSync?: SyncRevocationChecker;
  formalToolLoop?: FormalToolLoopConfig;
  byok?: {
    endpointUrl: string;
    apiKey: string;
    transport?: ByokRawTransport;
    syncTransport?: (req: {
      model: string;
      content: string;
      conversationId: string;
      runId: string;
    }) => Uint8Array;
  };
  n1xVllm?: {
    endpointUrl: string;
    serverToolParserName: string;
    responseFormat?: 'json' | 'sse';
    transport?: VllmRawTransport;
    syncTransport?: (req: {
      model: string;
      content: string;
      conversationId: string;
      runId: string;
    }) => Uint8Array;
  };
  assertAuditPersistenceReady?: () => void;
  onPendingTerminalAudit?: (
    event: ConversationAuditEvent,
    reason: string,
  ) => void;
  onAuditEvent?: (
    event: ConversationAuditEvent,
    options?: {
      beforeCommitSync?: () => void;
      onCommitted?: () => void;
      opportunityId?: string | null;
      sessionId?: string | null;
    },
  ) => void | Promise<void>;
  byos?: {
    allowLocalCli?: boolean;
    /** Explicit opt-in for `official_cli_byos` network profile (NEVER auto-defaulted to true, P1-15). */
    allowOfficialCliRuntime?: boolean;
    binaryPath?: string;
    binaryPaths?: Partial<Record<ByosClientKind, string>>;
    timeoutMs?: number;
    deniedPgPorts?: readonly number[];
    extraDeniedReadPaths?: readonly string[];
    strictStructuredOutput?: boolean;
    transport?: ByosTransport;
    syncTransport?: (req: {
      client: ByosClientKind;
      content: string;
      cwd: string;
      env: Record<string, string>;
    }) => { exitCode: number; stdout: string; stderr: string };
  };
}

export interface ConversationAuditEvent extends ExecutionAuditMetadata {
  conversationId: string;
  action:
    | 'mode_preselected'
    | 'turn_attempted'
    | 'turn_executed'
    | 'turn_failed'
    | 'turn_timed_out'
    | 'turn_revoked'
    | 'turn_aborted'
    | 'explain_existing_zero_call';
  retryInterceptionGuaranteed: boolean;
  modelCallsExecuted: number;
  runId?: string | null;
  operationId?: string | null;
  terminalStatus?: ByosTerminalStatus | 'attempted';
  cliProvider?: ByosClientKind | null;
  byosClient?: ByosClientKind | null;
  selectedModelId?: string | null;
  requestedModelId?: string | null;
  reportedModelId?: string | null;
  sandboxProfileName?: string | null;
  sandboxProfileDigest?: string | null;
  sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
  lowPrivUserActive?: boolean;
  durationMs?: number | null;
  exitCode?: number | null;
  upstreamInvocationStarted?: boolean;
  businessCommitted?: boolean | null;
  ticketId?: string | null;
}

export interface ConversationMessage {
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  receipt: ConversationTurnReceipt | null;
}

export interface ConversationThread {
  conversationId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string | null;
  actorId: string;
  botId: string;
  title: string;
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  selectedModelId: string;
  modePolicy: ExecutionModePolicy;
  modelCallCount: number;
  version: number;
  policyEpoch: number;
  controlEpoch: number;
  messages: ConversationMessage[];
  auditEvents: ConversationAuditEvent[];
  createdAt: string;
  updatedAt: string;
}

export type Ip01ConversationScope = Pick<
  ConversationThread,
  'tenantId' | 'actorId' | 'projectId' | 'botId' | 'conversationId'
>;

export interface Ip01ConversationSource extends Ip01ConversationScope {
  messageId: string;
}

export type Ip01ConversationAccess = (scope: Ip01ConversationScope) => boolean;

export type Ip01WorkIntent =
  | { kind: 'consultation' }
  | { kind: 'assign'; title: string }
  | { kind: 'correct'; title: string; workItemId: string; expectedRevision: number };

export interface Ip01WorkAuthorization {
  workItemId: string;
  revision: number;
  authorizationId: string;
}

interface Ip01ConversationWorkRecord {
  workItemId: string;
  revision: number;
  title: string;
  originalMessageId: string;
  currentMessageId: string;
  sourceMessageIds: string[];
  approvedDraft?: { draftId: string; draftVersion: number };
  recoverySource?: { messageId: string; sourceVersion: string; startOffset: number; endOffset: number };
  authorizationId: string | null;
}

export interface Ip01ConversationWorkState {
  items: Ip01ConversationWorkRecord[];
}

export interface Ip01ConversationWorkStore<Transaction = void> {
  /**
   * Serialize all operations on the full scope, starting from the committed
   * state. Commit the supplied state only if the callback succeeds. Keep the
   * scope locked until both the callback and the commit have finished.
   */
  transact<T>(
    scope: Ip01ConversationScope,
    action: (state: Ip01ConversationWorkState, transaction: Transaction) => T | Promise<T>,
  ): Promise<T>;
}

export interface Ip01ConversationWork {
  workItemId: string;
  revision: number;
  title: string;
  originalSource: Ip01ConversationSource;
  currentSource: Ip01ConversationSource;
  recoverySource?: Ip01ConversationWorkRecord['recoverySource'];
  approvedDraft?: Ip01ConversationWorkRecord['approvedDraft'];
}

export interface Ip01WorkIntentResult {
  work: Ip01ConversationWork;
  cosSummary: Pick<Ip01ConversationWork, 'workItemId' | 'revision' | 'title'> | null;
}

export interface CreateConversationInput {
  conversationId?: string;
  tenantId: string;
  projectId: string;
  opportunityId?: string | null;
  actorId: string;
  botId: string;
  title: string;
  executionMode?: ExecutionMode;
  byosClient?: ByosClientKind;
  selectedModelId?: string;
  policyEpoch?: number;
  controlEpoch?: number;
  operationId?: string | null;
  sessionId?: string | null;
  now?: string;
  abortSignal?: AbortSignal;
  boundRevocationCheckSync?: SyncRevocationChecker;
  /** Attempt 3 Consensus P1-B: Stage thread without inserting into live map before PG COMMIT. */
  stageOnly?: boolean;
}

export interface PreSelectModeInput {
  tenantId: string;
  actorId: string;
  conversationId: string;
  executionMode: ExecutionMode;
  byosClient?: ByosClientKind;
  selectedModelId?: string;
  reauthConfirmed?: boolean;
  expectedVersion?: number;
  operationId?: string | null;
  sessionId?: string | null;
  now?: string;
  abortSignal?: AbortSignal;
  boundRevocationCheckSync?: SyncRevocationChecker;
  /** Attempt 3 Consensus P1-B: Stage mode change without mutating live map before PG COMMIT. */
  stageOnly?: boolean;
}

export interface PreSelectModeResult {
  thread: ConversationThread;
  preSelectZeroCall: true;
  modelCallsExecuted: 0;
  modePolicy: ExecutionModePolicy;
  switchedMode: boolean;
  auditEvent: ConversationAuditEvent;
}

export interface PrePersistedTurnAttempt {
  runId: string;
  operationId: string;
  attemptStartedAt: number;
  now: string;
  lockHeld: true;
  releaseLock: () => void;
  /** Attempt 4 Point 6 (Grok R4 P1-1): Staged attempt audit event held off live thread until PG COMMIT. */
  stagedAttemptAuditEvent?: ConversationAuditEvent;
}

export interface AppendTurnInput {
  tenantId: string;
  actorId: string;
  conversationId: string;
  content: string;
  explainExistingOnly?: boolean;
  expectedVersion?: number;
  expectedProjectId?: string;
  expectedOpportunityId?: string | null;
  expectedExecutionMode?: ExecutionMode;
  expectedByosClient?: ByosClientKind | null;
  expectedSelectedModelId?: string;
  policyEpoch?: number;
  controlEpoch?: number;
  operationId?: string | null;
  sessionId?: string | null;
  now?: string;
  abortSignal?: AbortSignal;
  /** Bound per-request revocation + session + project/opportunity guard (P0-1 + P0-4). */
  boundRevocationCheckSync?: SyncRevocationChecker;
  /** When true (all HTTP serving routes), refuses real execution if boundRevocationCheckSync is absent (P0-4). */
  requireBoundRevocationCheck?: boolean;
  /** P2-2: Pre-persisted `turn_attempted` state acquired BEFORE upgrading SSE to HTTP 200. */
  prePersistedAttempt?: PrePersistedTurnAttempt;
  onOutputDelta?: (delta: string) => boolean | void;
  onStreamControlReady?: (ctrl: { pause: () => void; resume: () => void }) => void;
  /** Attempt 3 P0-A2: Stage turn commit without mutating live map before PG COMMIT. */
  stageOnly?: boolean;
  /** Attempt 4 Point 7 (Grok R4 P1-2): Staged pre-selected base thread for rerun_turn_with_model without mutating live map. */
  stagedBaseThread?: ConversationThread;
  /** Attempt 5d Fix 1 (Codex R8 R7-1a): Synchronous pre-transport guard invoked right after final turn_attempted audit wait and immediately before external model transport (0 awaits in between). */
  assertBeforeExternalTransport?: () => void;
  excludeHistoryMessageIds?: readonly string[];
}

export interface AppendTurnResult {
  thread: ConversationThread;
  userMessage: ConversationMessage;
  assistantMessage: ConversationMessage;
  receipt: ConversationTurnReceipt;
  auditEvent: ConversationAuditEvent;
}

export interface HandoffR0Record {
  handoffGroupId: string;
  tenantId: string;
  projectId: string;
  workItemId: string;
  /** Frozen R0 aliases alongside canonical schema fields */
  sourceId: string;
  sourceThreadId: string;
  targetIds: string[];
  handoffEpoch: number;
  policyEpoch: number;
  sourceVersion: number;
  approvalVersion: number;
  selectionDigest: string;
  sharedExcerptDigest: string;
  receiptStatus: HandoffReceipt['deliveryStatus'];
  requestedByActorId: string;
  targets: HandoffCreate['targets'];
  handoffIdsByTarget: Record<string, string>;
  receipts: HandoffReceipt[];
  returns: HandoffReturn[];
  sourceMirrors: SourceMirrorRecord[];
  canonicalSourceCount: 1;
  createdAt: string;
  updatedAt: string;
}

export interface RecordHandoffReplyInput {
  tenantId: string;
  handoffId: string;
  gateId: string;
  targetThreadId: string;
  returnedForSourceVersion: number;
  returnPayloadDigest: string;
  returnLocation: string;
  acceptedByActorId: string | null;
  now?: string;
}

export interface RegisterSourceMirrorInput {
  tenantId: string;
  handoffGroupId: string;
  sourceSystem: SourceMirrorRecord['sourceSystem'];
  officialReceiptId?: string | null;
  dedupeKey: string;
  requestCountVerified?: number | null;
  costCentsVerified?: number | null;
  now?: string;
}

export class ConversationDomainError extends Error {
  readonly code: string;
  readonly status: number;
  readonly runId?: string | null;
  readonly auditEventId?: string | null;
  readonly terminalStatus?: ByosTerminalStatus;

  constructor(
    code: string,
    message: string,
    status = 422,
    meta?: {
      runId?: string | null;
      auditEventId?: string | null;
      terminalStatus?: ByosTerminalStatus;
    },
  ) {
    super(message);
    this.name = 'ConversationDomainError';
    this.code = code;
    this.status = status;
    this.runId = meta?.runId ?? null;
    this.auditEventId = meta?.auditEventId ?? null;
    this.terminalStatus = meta?.terminalStatus;
  }
}

export function buildExecutionModePolicy(
  executionMode: ExecutionMode,
  byosClient?: ByosClientKind,
): ExecutionModePolicy {
  const mode = ExecutionModeSchema.parse(executionMode);
  if (mode === 'byos_internal_self_use') {
    // Owner Mandate (e2022): Strict zero-relaxation defaults BYOS to codex native Mach-O sandbox.
    const client = ByosClientKindSchema.parse(byosClient ?? 'codex');
    return ExecutionModePolicySchema.parse({
      executionMode: mode,
      byosClient: client,
      internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
      retryInterceptionSupported: false,
      rawProviderCaptureRequired: false,
      externalCustomerDeliveryBlocked: true,
      explicitReauthRequiredOnSwitch: true,
      silentFallbackForbidden: true,
    });
  }

  return ExecutionModePolicySchema.parse({
    executionMode: mode,
    internalSelfUseNotice: null,
    retryInterceptionSupported: true,
    rawProviderCaptureRequired: true,
    externalCustomerDeliveryBlocked: false,
    explicitReauthRequiredOnSwitch: true,
    silentFallbackForbidden: true,
  });
}

function defaultModelForMode(mode: ExecutionMode, byosClient?: ByosClientKind): string {
  if (mode === 'byos_internal_self_use') {
    return byosClient === 'codex' ? 'codex-local-subscription' : 'agy-local-subscription';
  }
  if (mode === 'n1x_vllm') {
    return 'n1x-private-vllm-qwen3-coder';
  }
  return 'byok-enterprise-model';
}

function makeShortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function ip01ConversationScope({
  tenantId, actorId, projectId, botId, conversationId,
}: Ip01ConversationScope): Ip01ConversationScope {
  return { tenantId, actorId, projectId, botId, conversationId };
}

function projectIp01Work(
  scope: Ip01ConversationScope,
  item: Ip01ConversationWorkRecord,
): Ip01ConversationWork {
  return {
    workItemId: item.workItemId,
    revision: item.revision,
    title: item.title,
    originalSource: { ...scope, messageId: item.originalMessageId },
    currentSource: { ...scope, messageId: item.currentMessageId },
    recoverySource: item.recoverySource,
    approvedDraft: item.approvedDraft,
  };
}

function requireIp01WorkRevision(
  state: Ip01ConversationWorkState,
  workItemId: string,
  expectedRevision: number,
): Ip01ConversationWorkRecord {
  const item = state.items.find((entry) => entry.workItemId === workItemId);
  if (!item) {
    throw new ConversationDomainError('IP01_WORK_NOT_FOUND', 'Work item not found', 404);
  }
  if (item.revision !== expectedRevision) {
    throw new ConversationDomainError('IP01_WORK_REVISION_MISMATCH', 'Work revision has changed', 412);
  }
  return item;
}

export class ConversationService {
  private readonly threads = new Map<string, ConversationThread>();
  private readonly inFlightByConversation = new Map<
    string,
    { runId: string; expectedVersion: number }
  >();
  private readonly handoffGroups = new Map<string, HandoffR0Record>();
  private readonly handoffIdToGroupId = new Map<string, string>();
  private executionConfig: ConversationExecutionConfig = {};
  private ticketGuard: TicketEgressGuard = new TicketEgressGuard();

  configureExecution(config: ConversationExecutionConfig): void {
    this.executionConfig = { ...this.executionConfig, ...config };
    if (config.ticketGuard) {
      this.ticketGuard = config.ticketGuard;
    }
  }

  isConversationInFlight(conversationId: string): boolean {
    return this.inFlightByConversation.has(conversationId);
  }

  isByosExecutionConfigured(): boolean {
    const byosCfg = this.executionConfig.byos;
    return Boolean(
      byosCfg &&
        (byosCfg.transport || byosCfg.syncTransport || byosCfg.allowLocalCli),
    );
  }

  /**
   * Read-only channel availability & precondition check (P1-6 + P0-1 + P0-2 + P2-2).
   * Invoked BEFORE upgrading to SSE (`200 text/event-stream`) so unconfigured BYOK,
   * N1X vLLM, or BYOS channels ALWAYS fail closed with HTTP 503 JSON and 0 model calls.
   */
  assertTurnPreconditionsSync(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    content?: string;
    explainExistingOnly?: boolean;
    expectedVersion?: number;
    expectedProjectId?: string;
    expectedOpportunityId?: string | null;
    expectedExecutionMode?: ExecutionMode;
    expectedByosClient?: ByosClientKind | null;
    expectedSelectedModelId?: string;
    boundRevocationCheckSync?: SyncRevocationChecker;
    requireBoundRevocationCheck?: boolean;
    allowedInFlightRunId?: string;
    /** Attempt 5 Fix 5 (Codex R5-3): When staging a cross-mode rerun, evaluate channel readiness on the authorized target thread. */
    stagedBaseThread?: ConversationThread;
  }): ConversationThread {
    const thread = this.threads.get(params.conversationId);
    if (
      !thread ||
      thread.tenantId !== params.tenantId ||
      thread.actorId !== params.actorId
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_NOT_FOUND',
        `Conversation not found: ${params.conversationId}`,
        404,
      );
    }

    // Attempt 5 Fix 5 (Codex R5-3): Live identity, version, scope, lock & C01 checks stay on
    // live `thread`, while channel/model expectations and transport readiness evaluate the
    // authorized `stagedBaseThread` when running a staged cross-mode `rerun_turn_with_model`!
    const effectiveChannelThread = params.stagedBaseThread ?? thread;

    // P0-2 + D10: Atomic expectedVersion, target scope & expectedMode/Client/Model verification inside same critical section
    if (
      params.expectedVersion !== undefined &&
      thread.version !== params.expectedVersion
    ) {
      throw new ConversationDomainError(
        'PRECONDITION_VERSION_MISMATCH',
        `If-Match version mismatch: expected "v${thread.version}"`,
        412,
      );
    }
    if (
      params.expectedProjectId !== undefined &&
      thread.projectId !== params.expectedProjectId
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_SCOPE_MISMATCH',
        'Conversation projectId no longer matches requested target project',
        409,
      );
    }
    if (
      params.expectedOpportunityId !== undefined &&
      thread.opportunityId !== params.expectedOpportunityId
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_SCOPE_MISMATCH',
        'Conversation opportunityId no longer matches requested target opportunity',
        409,
      );
    }
    if (
      params.expectedExecutionMode !== undefined &&
      effectiveChannelThread.executionMode !== params.expectedExecutionMode
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_MODE_MISMATCH',
        'Conversation executionMode no longer matches requested channel',
        409,
      );
    }
    if (
      params.expectedByosClient !== undefined &&
      effectiveChannelThread.executionMode === 'byos_internal_self_use' &&
      effectiveChannelThread.byosClient !== params.expectedByosClient
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_CLIENT_MISMATCH',
        'Conversation BYOS client no longer matches requested client',
        409,
      );
    }
    if (
      params.expectedSelectedModelId !== undefined &&
      effectiveChannelThread.selectedModelId !== params.expectedSelectedModelId
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_MODEL_MISMATCH',
        'Conversation selectedModelId no longer matches requested model',
        409,
      );
    }

    if (params.content !== undefined && params.content.includes('\u0000')) {
      throw new ConversationDomainError(
        'INVALID_INPUT_NUL_CHARACTER',
        'Message content contains forbidden NUL (\\u0000) character',
        422,
      );
    }

    const existingInFlight = this.inFlightByConversation.get(
      thread.conversationId,
    );
    if (
      existingInFlight &&
      existingInFlight.runId !== params.allowedInFlightRunId
    ) {
      throw new ConversationDomainError(
        'CONVERSATION_IN_FLIGHT_CONFLICT',
        'A turn is already executing on this conversation; concurrent writes and mode switches are blocked',
        409,
      );
    }

    // P1-2: Enforce durable audit persistence availability BEFORE zeroCall or real execution!
    this.executionConfig.assertAuditPersistenceReady?.();

    if (params.explainExistingOnly) {
      if (params.boundRevocationCheckSync) {
        this.assertNotRevokedForTurn(params.boundRevocationCheckSync);
      }
      return thread;
    }

    // P0-4: Serving paths MUST supply bound revocation/access checker on every real execution!
    if (params.requireBoundRevocationCheck && !params.boundRevocationCheckSync) {
      throw new ConversationDomainError(
        'CONTROL_EPOCH_REVOKED',
        'Missing bound revocation and authorization guard; failing closed',
        409,
      );
    }

    this.assertNotRevokedForTurn(params.boundRevocationCheckSync);

    if (effectiveChannelThread.executionMode === 'byok') {
      const endpointUrl =
        this.executionConfig.byok?.endpointUrl ??
        (process.env.OPCORBIT_BYOK_ENDPOINT_URL?.trim() ||
          process.env.OPCORBIT_BYOK_BASE_URL?.trim() ||
          undefined);
      const apiKey =
        this.executionConfig.byok?.apiKey ??
        process.env.OPCORBIT_BYOK_API_KEY?.trim();
      const hasTransport = Boolean(
        this.executionConfig.byok?.transport ||
          this.executionConfig.byok?.syncTransport,
      );
      if ((!endpointUrl || !apiKey) && !hasTransport) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Formal BYOK endpointUrl/apiKey not configured; failing closed',
          503,
        );
      }
      return thread;
    }

    if (effectiveChannelThread.executionMode === 'n1x_vllm') {
      const endpointUrl =
        this.executionConfig.n1xVllm?.endpointUrl ??
        (process.env.OPCORBIT_N1X_VLLM_ENDPOINT_URL?.trim() ||
          process.env.OPCORBIT_N1X_VLLM_BASE_URL?.trim() ||
          undefined);
      const serverToolParserName =
        this.executionConfig.n1xVllm?.serverToolParserName ??
        process.env.OPCORBIT_N1X_TOOL_PARSER?.trim();
      if (!endpointUrl || !serverToolParserName) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: N1X private vLLM endpointUrl/serverToolParserName not configured; failing closed',
          503,
        );
      }
      return thread;
    }

    // byos_internal_self_use read-only preflight
    const client: ByosClientKind = effectiveChannelThread.byosClient ?? 'codex';
    // Owner Mandate (e2022): Strict zero-relaxation — agy is unconditionally disabled across ALL entrypoints!
    if (client === 'agy') {
      throw new ConversationDomainError(
        'AGY_STRICT_SANDBOX_DISABLED',
        'AGY_STRICT_SANDBOX_DISABLED: Zero-relaxation policy retains only codex strict sandbox; agy execution is disabled',
        503,
      );
    }

    const byosCfg = this.executionConfig.byos;
    if (
      !byosCfg ||
      (!byosCfg.transport && !byosCfg.syncTransport && !byosCfg.allowLocalCli)
    ) {
      throw new ConversationDomainError(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: BYOS local CLI execution is not enabled or configured; failing closed',
        503,
      );
    }

    if (!byosCfg.transport && !byosCfg.syncTransport && byosCfg.allowLocalCli) {
      if (byosCfg.allowOfficialCliRuntime !== true) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: official_cli_byos runtime profile must be explicitly enabled',
          503,
        );
      }
      if (!isByosLoopbackBindingProven(process.env)) {
        throw new ConversationDomainError(
          'LOOPBACK_BIND_PROOF_REQUIRED',
          'LOOPBACK_BIND_PROOF_REQUIRED: Local CLI BYOS requires proven 127.0.0.1 loopback binding',
          503,
        );
      }
      const resolved = resolveOfficialCliBinary(client, process.env);
      if (!resolved.installed || !resolved.resolvedRealPath) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          `UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Trusted official local ${client} CLI binary not found; failing closed`,
          503,
        );
      }
      const plan = buildOfficialCliByosSandboxPlan({
        client,
        isolatedWorkDir: '/tmp',
        cliBinaryPath: resolved.resolvedRealPath,
      });
      if (!plan.supported) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: macOS official_cli_byos sandbox is unavailable on this host',
          503,
        );
      }
    }

    return thread;
  }

  /**
   * P1-3 + P1-6 + D02 + D03: Unified async pre-upgrade admission check sharing probe verification
   * with execution (blocks unverified binaries like `/usr/bin/true` or unsigned executables BEFORE HTTP 200 SSE!).
   */
  async assertTurnPreconditionsAsync(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    content?: string;
    explainExistingOnly?: boolean;
    expectedVersion?: number;
    expectedProjectId?: string;
    expectedOpportunityId?: string | null;
    expectedExecutionMode?: ExecutionMode;
    expectedByosClient?: ByosClientKind | null;
    expectedSelectedModelId?: string;
    boundRevocationCheckSync?: SyncRevocationChecker;
    requireBoundRevocationCheck?: boolean;
  }): Promise<ConversationThread> {
    const thread = this.assertTurnPreconditionsSync(params);
    if (params.explainExistingOnly) return thread;

    const byosCfg = this.executionConfig.byos;
    if (
      thread.executionMode === 'byos_internal_self_use' &&
      byosCfg &&
      !byosCfg.transport &&
      !byosCfg.syncTransport &&
      byosCfg.allowLocalCli
    ) {
      const client: ByosClientKind = thread.byosClient ?? 'codex';
      const admission = await verifyOfficialCliAdmission(client, process.env);
      if (!admission.allowed) {
        throw new ConversationDomainError(
          admission.errorCode === 'AGY_STRICT_SANDBOX_DISABLED'
            ? 'AGY_STRICT_SANDBOX_DISABLED'
            : admission.errorCode === 'LOOPBACK_BIND_PROOF_REQUIRED'
              ? 'LOOPBACK_BIND_PROOF_REQUIRED'
              : 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          `BYOS ${client} CLI failed admission check (${admission.errorCode ?? 'NOT_READY'}); failing closed`,
          503,
        );
      }
    }
    return thread;
  }

  /**
   * P1-1 + P1-2 + P1-10 + D06: Awaited reliable audit persistence helper with optional
   * transactional `beforeCommitSync` gate.
   * - Preserves `ConversationDomainError` thrown by `beforeCommitSync` (e.g. revocation/abort/version
   *   conflict right before COMMIT after PG ROLLBACK) and `AUDIT_PERSISTENCE_UNAVAILABLE`.
   * - Any other DB persistence failure throws `AUDIT_PERSISTENCE_FAILED` (503) with `auditEventId: null`.
   */
  async recordAuditEventAsync(
    thread: ConversationThread,
    event: ConversationAuditEvent,
    pushToThread = true,
    options?: {
      beforeCommitSync?: () => void;
      onCommitted?: () => void;
      opportunityId?: string | null;
      sessionId?: string | null;
    },
  ): Promise<void> {
    options?.beforeCommitSync?.();
    if (this.executionConfig.onAuditEvent) {
      try {
        await this.executionConfig.onAuditEvent(event, options);
      } catch (err) {
        if (err instanceof ConversationDomainError) {
          throw err;
        }
        throw new ConversationDomainError(
          'AUDIT_PERSISTENCE_FAILED',
          'Required execution audit persistence failed; blocking completion (fail-closed)',
          503,
          {
            runId: event.runId ?? null,
            auditEventId: null,
            terminalStatus: 'failed',
          },
        );
      }
    }
    if (pushToThread) {
      thread.auditEvents.push(event);
    }
  }

  async persistLifecycleAuditEvent(
    tenantId: string,
    actorId: string,
    conversationId: string,
    event: ConversationAuditEvent,
  ): Promise<void> {
    const thread = this.threads.get(conversationId);
    if (!thread || thread.tenantId !== tenantId || thread.actorId !== actorId) {
      return;
    }
    if (this.executionConfig.onAuditEvent) {
      try {
        await this.executionConfig.onAuditEvent(event);
      } catch {
        throw new ConversationDomainError(
          'AUDIT_PERSISTENCE_FAILED',
          'Required lifecycle audit persistence failed; failing closed',
          503,
          { auditEventId: event.auditEventId, terminalStatus: 'failed' },
        );
      }
    }
  }

  getTicketGuard(): TicketEgressGuard {
    return this.ticketGuard;
  }

  private getRevocationChecker(
    boundOverride?: SyncRevocationChecker,
  ): SyncRevocationChecker {
    const base =
      this.executionConfig.checkRevocationSync ??
      (() => ({ revoked: false, heartbeatExpired: false }));
    if (!boundOverride) return base;
    return () => {
      const boundRes = boundOverride();
      if (boundRes.revoked || boundRes.heartbeatExpired) {
        return boundRes;
      }
      return base();
    };
  }

  private assertNotRevokedForTurn(boundOverride?: SyncRevocationChecker): void {
    const rev = this.getRevocationChecker(boundOverride)();
    if (rev.revoked || rev.heartbeatExpired) {
      throw new ConversationDomainError(
        'CONTROL_EPOCH_REVOKED',
        rev.reason ?? 'Execution blocked by C01 control plane revocation/heartbeat fail-closed',
        409,
      );
    }
  }

  private recordAuditEvent(
    thread: ConversationThread,
    event: ConversationAuditEvent,
  ): void {
    thread.auditEvents.push(event);
    if (this.executionConfig.onAuditEvent) {
      void Promise.resolve(this.executionConfig.onAuditEvent(event)).catch(
        () => {
          // Persistence errors are handled by adapter; never crash in-flight flow
        },
      );
    }
  }

  private threadScopeKey(tenantId: string, actorId: string, botId: string): string {
    return `${tenantId}::${actorId}::${botId}`;
  }

  createConversation(input: CreateConversationInput): {
    thread: ConversationThread;
    preSelectZeroCall: true;
    modelCallsExecuted: 0;
  } {
    const now = input.now ?? new Date().toISOString();
    const executionMode = ExecutionModeSchema.parse(
      input.executionMode ?? 'byos_internal_self_use',
    );
    const byosClient =
      executionMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(input.byosClient ?? 'codex')
        : null;
    const modePolicy = buildExecutionModePolicy(
      executionMode,
      byosClient ?? undefined,
    );
    const selectedModelId =
      input.selectedModelId ?? defaultModelForMode(executionMode, byosClient ?? undefined);
    const conversationId = input.conversationId ?? makeShortId('conv');
    const policyEpoch = input.policyEpoch ?? 1;
    const controlEpoch = input.controlEpoch ?? 1;

    const auditEvent = this.buildAuditEvent({
      conversationId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      executionMode,
      byosClient,
      selectedModelId,
      requestedModelId: selectedModelId,
      operationId: input.operationId ?? makeShortId('op_create'),
      modePolicy,
      policyEpoch,
      controlEpoch,
      action: 'mode_preselected',
      modelCallsExecuted: 0,
      recordedAt: now,
    });

    const thread: ConversationThread = {
      conversationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId ?? null,
      actorId: input.actorId,
      botId: input.botId,
      title: input.title,
      executionMode,
      byosClient,
      selectedModelId,
      modePolicy,
      modelCallCount: 0,
      version: 1,
      policyEpoch,
      controlEpoch,
      messages: [],
      auditEvents: [auditEvent],
      createdAt: now,
      updatedAt: now,
    };

    this.threads.set(conversationId, thread);
    return {
      thread: structuredClone(thread),
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
    };
  }

  /**
   * P0-A + D06: Atomic async conversation creation.
   * Awaits audit persistence BEFORE inserting into `this.threads` and re-verifies
   * revocation/access/abort AFTER the async audit completes so failures or mid-wait
   * revocation NEVER leave an orphan thread in memory!
   */
  async createConversationAsync(input: CreateConversationInput): Promise<{
    thread: ConversationThread;
    preSelectZeroCall: true;
    modelCallsExecuted: 0;
  }> {
    this.executionConfig.assertAuditPersistenceReady?.();
    if (input.abortSignal?.aborted) {
      throw new ConversationDomainError(
        'TURN_ABORTED',
        'Conversation creation aborted before commit',
        409,
      );
    }
    if (input.boundRevocationCheckSync) {
      this.assertNotRevokedForTurn(input.boundRevocationCheckSync);
    }

    const now = input.now ?? new Date().toISOString();
    const executionMode = ExecutionModeSchema.parse(
      input.executionMode ?? 'byos_internal_self_use',
    );
    const byosClient =
      executionMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(input.byosClient ?? 'codex')
        : null;
    const modePolicy = buildExecutionModePolicy(
      executionMode,
      byosClient ?? undefined,
    );
    const selectedModelId =
      input.selectedModelId ?? defaultModelForMode(executionMode, byosClient ?? undefined);
    const conversationId = input.conversationId ?? makeShortId('conv');
    const policyEpoch = input.policyEpoch ?? 1;
    const controlEpoch = input.controlEpoch ?? 1;

    const auditEvent = this.buildAuditEvent({
      conversationId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      executionMode,
      byosClient,
      selectedModelId,
      requestedModelId: selectedModelId,
      operationId: input.operationId ?? makeShortId('op_create'),
      modePolicy,
      policyEpoch,
      controlEpoch,
      action: 'mode_preselected',
      modelCallsExecuted: 0,
      recordedAt: now,
    });

    const thread: ConversationThread = {
      conversationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId ?? null,
      actorId: input.actorId,
      botId: input.botId,
      title: input.title,
      executionMode,
      byosClient,
      selectedModelId,
      modePolicy,
      modelCallCount: 0,
      version: 1,
      policyEpoch,
      controlEpoch,
      messages: [],
      auditEvents: [],
      createdAt: now,
      updatedAt: now,
    };

    const assertCreateStillValid = () => {
      if (input.abortSignal?.aborted) {
        throw new ConversationDomainError(
          'TURN_ABORTED',
          'Conversation creation aborted during audit persistence',
          409,
        );
      }
      if (input.boundRevocationCheckSync) {
        this.assertNotRevokedForTurn(input.boundRevocationCheckSync);
      }
    };

    // P0-A + P1-1: Persist inside transactional beforeCommitSync gate (ROLLBACK if revoked/aborted before COMMIT!)
    await this.recordAuditEventAsync(thread, auditEvent, false, {
      beforeCommitSync: assertCreateStillValid,
      opportunityId: thread.opportunityId,
      sessionId: input.sessionId ?? null,
    });
    assertCreateStillValid();

    thread.auditEvents.push(auditEvent);
    if (!input.stageOnly) {
      this.threads.set(conversationId, thread);
    }
    return {
      thread: structuredClone(thread),
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
    };
  }

  /**
   * Attempt 3 P0-A2 + Consensus P1-B: Publish a committed staged thread into live memory
   * ONLY AFTER PostgreSQL 18 COMMIT succeeds.
   */
  publishThread(thread: ConversationThread): void {
    this.threads.set(thread.conversationId, structuredClone(thread));
  }

  listConversations(
    tenantId: string,
    actorId: string,
    botId?: string,
  ): ConversationThread[] {
    const scopeTarget = botId ? this.threadScopeKey(tenantId, actorId, botId) : null;
    const result: ConversationThread[] = [];
    for (const thread of this.threads.values()) {
      if (thread.tenantId !== tenantId || thread.actorId !== actorId) continue;
      if (
        scopeTarget &&
        this.threadScopeKey(thread.tenantId, thread.actorId, thread.botId) !== scopeTarget
      ) {
        continue;
      }
      result.push(structuredClone(thread));
    }
    return result.sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  }

  getConversation(
    tenantId: string,
    actorId: string,
    conversationId: string,
  ): ConversationThread | null {
    const thread = this.threads.get(conversationId);
    if (!thread || thread.tenantId !== tenantId || thread.actorId !== actorId) {
      return null;
    }
    return structuredClone(thread);
  }

  private authorizedIp01Thread(scope: Ip01ConversationScope, canAccess: Ip01ConversationAccess) {
    const thread = this.threads.get(scope.conversationId);
    if (
      thread?.tenantId === scope.tenantId &&
      thread.actorId === scope.actorId &&
      thread.projectId === scope.projectId &&
      thread.botId === scope.botId &&
      canAccess(scope)
    ) {
      return thread;
    }
    return null;
  }

  locateIp01Source(
    source: Ip01ConversationSource,
    canAccess: Ip01ConversationAccess,
  ): { source: Ip01ConversationSource; message: Omit<ConversationMessage, 'receipt'> } | null {
    const scope = ip01ConversationScope(source);
    const message = this.authorizedIp01Thread(scope, canAccess)?.messages.find(
      (entry) => entry.messageId === source.messageId,
    );
    if (!message) return null;
    const { messageId, role, content, createdAt } = message;
    return { source: { ...scope, messageId }, message: { messageId, role, content, createdAt } };
  }

  /** Call with an explicit UI action and a committed user message. */
  async recordIp01WorkIntent(
    source: Ip01ConversationSource,
    intent: Ip01WorkIntent,
    canAccess: Ip01ConversationAccess,
    store: Ip01ConversationWorkStore<unknown>,
  ): Promise<Ip01WorkIntentResult | null> {
    const scope = ip01ConversationScope(source);
    const messageId = source.messageId;
    const requireUserMessage = () => {
      if (this.locateIp01Source({ ...scope, messageId }, canAccess)?.message.role !== 'user') {
        throw new ConversationDomainError('IP01_SOURCE_NOT_FOUND', 'Source message not found', 404);
      }
    };
    requireUserMessage();
    if (intent.kind === 'consultation') return null;
    if (intent.kind !== 'assign' && intent.kind !== 'correct') {
      throw new ConversationDomainError('IP01_INVALID_INTENT', 'An explicit work action is required');
    }
    const title = typeof intent.title === 'string' ? intent.title.trim() : '';
    if (!title || title.includes('\u0000')) {
      throw new ConversationDomainError('IP01_INVALID_WORK_TITLE', 'A work title is required');
    }
    const action = { ...intent };

    return store.transact(scope, (state) => {
      requireUserMessage();
      const existing = state.items.find((item) => item.sourceMessageIds.includes(messageId));
      if (action.kind === 'correct') {
        const item = requireIp01WorkRevision(state, action.workItemId, action.expectedRevision);
        if (existing) {
          throw new ConversationDomainError('IP01_SOURCE_ALREADY_USED', 'Source message is already linked', 409);
        }
        item.revision += 1;
        item.title = title;
        item.currentMessageId = messageId;
        item.sourceMessageIds.push(messageId);
        item.authorizationId = null;
        return { work: projectIp01Work(scope, item), cosSummary: null };
      }

      if (existing) return { work: projectIp01Work(scope, existing), cosSummary: null };
      const original = this.locateIp01Source({ ...scope, messageId }, canAccess)!.message;
      const item: Ip01ConversationWorkRecord = {
        workItemId: `wi_ip01_${randomUUID()}`,
        revision: 1,
        title,
        originalMessageId: messageId,
        currentMessageId: messageId,
        sourceMessageIds: [messageId],
        recoverySource: { messageId, sourceVersion: messageId, startOffset: 0, endOffset: original.content.length },
        authorizationId: null,
      };
      state.items.push(item);
      return {
        work: projectIp01Work(scope, item),
        cosSummary: { workItemId: item.workItemId, revision: item.revision, title },
      };
    });
  }

  async authorizeIp01Work(
    target: Ip01ConversationScope,
    workItemId: string,
    expectedRevision: number,
    canAccess: Ip01ConversationAccess,
    store: Ip01ConversationWorkStore<unknown>,
  ): Promise<Ip01WorkAuthorization> {
    const scope = ip01ConversationScope(target);
    this.requireIp01WorkScope(scope, canAccess);
    return store.transact(scope, (state) => {
      this.requireIp01WorkScope(scope, canAccess);
      const item = requireIp01WorkRevision(state, workItemId, expectedRevision);
      item.authorizationId ??= randomUUID();
      return { workItemId, revision: item.revision, authorizationId: item.authorizationId };
    });
  }

  /**
   * Run the dispatch admission/commit under the same serialization as a correction.
   * Keep transport out of the transaction; the executor must enforce its normal egress guards.
   */
  async withIp01WorkAuthorization<T, Transaction>(
    target: Ip01ConversationScope,
    authorization: Ip01WorkAuthorization,
    canAccess: Ip01ConversationAccess,
    store: Ip01ConversationWorkStore<Transaction>,
    commitAuthorized: (work: Ip01ConversationWork, transaction: Transaction) => T | Promise<T>,
  ): Promise<T> {
    const scope = ip01ConversationScope(target);
    this.requireIp01WorkScope(scope, canAccess);
    const { workItemId, revision, authorizationId } = authorization;
    return store.transact(scope, async (state, transaction) => {
      this.requireIp01WorkScope(scope, canAccess);
      const item = requireIp01WorkRevision(state, workItemId, revision);
      if (item.authorizationId === null || item.authorizationId !== authorizationId) {
        throw new ConversationDomainError('IP01_WORK_APPROVAL_REQUIRED', 'Current work approval is required', 412);
      }
      const result = await commitAuthorized(projectIp01Work(scope, item), transaction);
      this.requireIp01WorkScope(scope, canAccess);
      return result;
    });
  }

  private requireIp01WorkScope(scope: Ip01ConversationScope, canAccess: Ip01ConversationAccess) {
    if (!this.authorizedIp01Thread(scope, canAccess)) {
      throw new ConversationDomainError('IP01_WORK_NOT_FOUND', 'Work item not found', 404);
    }
  }

  hydrateThreadsFromPersisted(threads: readonly ConversationThread[]): void {
    for (const thread of threads) {
      const prev = this.threads.get(thread.conversationId);
      const hydrated = structuredClone(thread);
      // Attempt 4 Point 5 (Grok R4 P1-3): Preserve committed in-memory auditEvents when PG thread
      // projection carries an empty array so same-process GET /messages never wipes `turn_completed`!
      if (prev && prev.auditEvents.length > 0) {
        const existingIds = new Set(
          hydrated.auditEvents.map((e) => e.auditEventId),
        );
        const preserved = prev.auditEvents.filter(
          (e) => !existingIds.has(e.auditEventId),
        );
        if (preserved.length > 0) {
          hydrated.auditEvents = [
            ...structuredClone(preserved),
            ...hydrated.auditEvents,
          ];
        }
      }
      this.threads.set(thread.conversationId, hydrated);
    }
  }

  removeThreadIfUncommitted(conversationId: string): void {
    this.threads.delete(conversationId);
  }

  captureFullThreadSnapshot(conversationId: string): ConversationThread | null {
    const thread = this.threads.get(conversationId);
    return thread ? structuredClone(thread) : null;
  }

  restoreFullThreadSnapshot(
    conversationId: string,
    snapshot: ConversationThread | null,
  ): void {
    if (!snapshot) return;
    const current = this.threads.get(conversationId);
    if (!current) {
      this.threads.set(conversationId, structuredClone(snapshot));
      return;
    }
    // Preserve any real external execution audit events while restoring all uncommitted state
    const existingAuditIds = new Set(
      snapshot.auditEvents.map((e) => e.auditEventId),
    );
    const extraAudits = current.auditEvents.filter(
      (e) => !existingAuditIds.has(e.auditEventId),
    );
    const restored = structuredClone(snapshot);
    if (extraAudits.length > 0) {
      restored.auditEvents.push(...structuredClone(extraAudits));
    }
    this.threads.set(conversationId, restored);
  }

  restoreThreadSelectionSnapshot(
    conversationId: string,
    snapshot: {
      executionMode: ExecutionMode;
      byosClient: ByosClientKind | null;
      selectedModelId: string;
      modePolicy: ExecutionModePolicy;
      version: number;
      updatedAt: string;
    },
  ): void {
    const thread = this.threads.get(conversationId);
    if (!thread) return;
    thread.executionMode = snapshot.executionMode;
    thread.byosClient = snapshot.byosClient;
    thread.selectedModelId = snapshot.selectedModelId;
    thread.modePolicy = structuredClone(snapshot.modePolicy);
    thread.version = snapshot.version;
    thread.updatedAt = snapshot.updatedAt;
  }

  /**
   * Pre-selection executes ZERO model calls (`preSelectZeroCall: true`).
   * Mode switching requires explicit re-authorization (`reauthConfirmed: true`)
   * once turns have occurred; silent fallback is forbidden.
   */
  preSelectExecutionMode(input: PreSelectModeInput): PreSelectModeResult {
    const thread = this.threads.get(input.conversationId);
    if (!thread || thread.tenantId !== input.tenantId || thread.actorId !== input.actorId) {
      throw new ConversationDomainError(
        'CONVERSATION_NOT_FOUND',
        `Conversation not found: ${input.conversationId}`,
      );
    }

    // P0-2: Refuse mode switching while any turn is currently executing on this thread!
    if (this.inFlightByConversation.has(thread.conversationId)) {
      throw new ConversationDomainError(
        'CONVERSATION_IN_FLIGHT_CONFLICT',
        'Cannot pre-select or switch executionMode while a turn is in flight',
        409,
      );
    }
    if (
      input.expectedVersion !== undefined &&
      thread.version !== input.expectedVersion
    ) {
      throw new ConversationDomainError(
        'PRECONDITION_VERSION_MISMATCH',
        `If-Match version mismatch: expected "v${thread.version}"`,
        412,
      );
    }

    const nextMode = ExecutionModeSchema.parse(input.executionMode);
    const switchedMode = thread.executionMode !== nextMode;

    // P0-B: EVERY cross-mode switch unconditionally requires explicit reauthConfirmed === true
    // (removed `modelCallCount > 0` pre-first-call exemption!).
    if (switchedMode && !input.reauthConfirmed) {
      throw new ConversationDomainError(
        'EXPLICIT_REAUTH_REQUIRED',
        'Switching executionMode requires explicit re-authorization (reauthConfirmed: true)',
        409,
      );
    }

    const byosClient =
      nextMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(input.byosClient ?? thread.byosClient ?? 'codex')
        : null;
    const modePolicy = buildExecutionModePolicy(nextMode, byosClient ?? undefined);
    const now = input.now ?? new Date().toISOString();

    thread.executionMode = nextMode;
    thread.byosClient = byosClient;
    thread.selectedModelId =
      input.selectedModelId ?? defaultModelForMode(nextMode, byosClient ?? undefined);
    thread.modePolicy = modePolicy;
    thread.version += 1;
    thread.updatedAt = now;

    const auditEvent = this.buildAuditEvent({
      conversationId: thread.conversationId,
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      executionMode: nextMode,
      modePolicy,
      policyEpoch: thread.policyEpoch,
      controlEpoch: thread.controlEpoch,
      action: 'mode_preselected',
      modelCallsExecuted: 0,
      recordedAt: now,
    });
    thread.auditEvents.push(auditEvent);

    return {
      thread: structuredClone(thread),
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
      modePolicy,
      switchedMode,
      auditEvent,
    };
  }

  /**
   * P0-A + P0-B + D06: Atomic locked async mode pre-selection.
   * Acquires `inFlightByConversation` lock FIRST, persists audit BEFORE mutating thread/version,
   * re-checks revocation/access/abort/version AFTER audit completes, and leaves thread untouched on failure!
   */
  async preSelectExecutionModeAsync(
    input: PreSelectModeInput,
  ): Promise<PreSelectModeResult> {
    const thread = this.threads.get(input.conversationId);
    if (!thread || thread.tenantId !== input.tenantId || thread.actorId !== input.actorId) {
      throw new ConversationDomainError(
        'CONVERSATION_NOT_FOUND',
        `Conversation not found: ${input.conversationId}`,
        404,
      );
    }

    if (this.inFlightByConversation.has(thread.conversationId)) {
      throw new ConversationDomainError(
        'CONVERSATION_IN_FLIGHT_CONFLICT',
        'Cannot pre-select or switch executionMode while a turn or mutation is in flight',
        409,
      );
    }
    // P1-2: Enforce durable audit persistence availability BEFORE pre-selection!
    this.executionConfig.assertAuditPersistenceReady?.();
    if (
      input.expectedVersion !== undefined &&
      thread.version !== input.expectedVersion
    ) {
      throw new ConversationDomainError(
        'PRECONDITION_VERSION_MISMATCH',
        `If-Match version mismatch: expected "v${thread.version}"`,
        412,
      );
    }
    if (input.abortSignal?.aborted) {
      throw new ConversationDomainError(
        'TURN_ABORTED',
        'Mode pre-selection aborted before commit',
        409,
      );
    }
    if (input.boundRevocationCheckSync) {
      this.assertNotRevokedForTurn(input.boundRevocationCheckSync);
    }

    const nextMode = ExecutionModeSchema.parse(input.executionMode);
    const switchedMode = thread.executionMode !== nextMode;

    if (switchedMode && !input.reauthConfirmed) {
      throw new ConversationDomainError(
        'EXPLICIT_REAUTH_REQUIRED',
        'Switching executionMode requires explicit re-authorization (reauthConfirmed: true)',
        409,
      );
    }

    const expectedVersion = thread.version;
    const lockRunId = makeShortId('pre');
    this.inFlightByConversation.set(thread.conversationId, {
      runId: lockRunId,
      expectedVersion,
    });

    try {
      const byosClient =
        nextMode === 'byos_internal_self_use'
          ? ByosClientKindSchema.parse(input.byosClient ?? thread.byosClient ?? 'codex')
          : null;
      const modePolicy = buildExecutionModePolicy(nextMode, byosClient ?? undefined);
      const nextSelectedModelId =
        input.selectedModelId ?? defaultModelForMode(nextMode, byosClient ?? undefined);
      const now = input.now ?? new Date().toISOString();

      const auditEvent = this.buildAuditEvent({
        conversationId: thread.conversationId,
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        executionMode: nextMode,
        byosClient,
        selectedModelId: nextSelectedModelId,
        requestedModelId: nextSelectedModelId,
        operationId: input.operationId ?? makeShortId('op_pre'),
        modePolicy,
        policyEpoch: thread.policyEpoch,
        controlEpoch: thread.controlEpoch,
        action: 'mode_preselected',
        modelCallsExecuted: 0,
        recordedAt: now,
      });

      const assertPreSelectStillValid = () => {
        if (input.abortSignal?.aborted) {
          throw new ConversationDomainError(
            'TURN_ABORTED',
            'Mode pre-selection aborted during audit persistence',
            409,
          );
        }
        if (input.boundRevocationCheckSync) {
          this.assertNotRevokedForTurn(input.boundRevocationCheckSync);
        }
        if (thread.version !== expectedVersion) {
          throw new ConversationDomainError(
            'CONVERSATION_VERSION_CONFLICT',
            'Conversation version changed during mode pre-selection',
            409,
          );
        }
      };

      // D06 + P1-1: Persist audit inside transactional beforeCommitSync gate BEFORE mutating thread!
      await this.recordAuditEventAsync(thread, auditEvent, false, {
        beforeCommitSync: assertPreSelectStillValid,
        opportunityId: thread.opportunityId,
        sessionId: input.sessionId ?? null,
      });
      assertPreSelectStillValid();

      const targetThread = input.stageOnly ? structuredClone(thread) : thread;
      targetThread.executionMode = nextMode;
      targetThread.byosClient = byosClient;
      targetThread.selectedModelId = nextSelectedModelId;
      targetThread.modePolicy = modePolicy;
      targetThread.version += 1;
      targetThread.updatedAt = now;
      targetThread.auditEvents.push(auditEvent);

      return {
        thread: structuredClone(targetThread),
        preSelectZeroCall: true,
        modelCallsExecuted: 0,
        modePolicy,
        switchedMode,
        auditEvent,
      };
    } finally {
      this.inFlightByConversation.delete(thread.conversationId);
    }
  }

  appendTurn(input: AppendTurnInput): AppendTurnResult {
    const thread = this.threads.get(input.conversationId);
    if (!thread || thread.tenantId !== input.tenantId || thread.actorId !== input.actorId) {
      throw new ConversationDomainError(
        'CONVERSATION_NOT_FOUND',
        `Conversation not found: ${input.conversationId}`,
        404,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const policyEpoch = input.policyEpoch ?? thread.policyEpoch;
    const controlEpoch = input.controlEpoch ?? thread.controlEpoch;
    const zeroCall = Boolean(input.explainExistingOnly);

    if (zeroCall) {
      thread.policyEpoch = policyEpoch;
      thread.controlEpoch = controlEpoch;
      return this.commitTurnResult({
        thread,
        content: input.content,
        assistantReplyText: `[零调用依据说明] 基于已有授权记录响应：${input.content}`,
        runId: null,
        zeroCall: true,
        policyEpoch,
        controlEpoch,
        now,
      });
    }

    // P0-2 / C01: Synchronous revocation & heartbeat check before any execution
    this.assertNotRevokedForTurn();

    const runId = makeShortId('run');
    const operationId = makeShortId('op');
    if (this.executionConfig.formalToolLoop?.enabled === true && (thread.executionMode === 'byok' || thread.executionMode === 'n1x_vllm')) {
      const failEvt = this.buildAuditEvent({
        conversationId: thread.conversationId, tenantId: thread.tenantId, actorId: thread.actorId, executionMode: thread.executionMode,
        byosClient: thread.byosClient, selectedModelId: thread.selectedModelId, modePolicy: structuredClone(thread.modePolicy),
        policyEpoch, controlEpoch, action: 'turn_failed', modelCallsExecuted: 0, upstreamInvocationStarted: false, businessCommitted: false,
        recordedAt: now, runId, operationId, terminalStatus: 'failed', requestedModelId: thread.selectedModelId,
      });
      this.recordAuditEvent(thread, failEvt);
      throw new ConversationDomainError('ASYNC_TOOL_LOOP_REQUIRED', 'ASYNC_TOOL_LOOP_REQUIRED: Sync appendTurn is disabled when formalToolLoop is enabled', 400, { runId, auditEventId: failEvt.auditEventId, terminalStatus: 'failed' });
    }

    if (thread.executionMode === 'byok') {
      const byokCfg = this.executionConfig.byok;
      if (!byokCfg || !byokCfg.syncTransport) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Formal BYOK upstream transport/credentials are not configured; failing closed rather than fabricating a receipt',
          503,
        );
      }

      const rawBytes = byokCfg.syncTransport({
        model: thread.selectedModelId,
        content: input.content,
        conversationId: thread.conversationId,
        runId,
      });
      const validated = validateByokSseRawCapture(rawBytes);
      const execProof = this.consumeValidatedToolAndRunSandboxSync({
        thread,
        validated,
        runId,
        operationId,
        policyEpoch,
        controlEpoch,
      });

      return this.commitTurnResult({
        thread,
        content: input.content,
        assistantReplyText: execProof.assistantText,
        runId,
        zeroCall: false,
        policyEpoch,
        controlEpoch,
        now,
        rawCaptureSha256:
          'rawPayloadSha256' in validated.rawCapture
            ? validated.rawCapture.rawPayloadSha256
            : null,
        canonicalArgsSha256: validated.rawCapture.canonicalArgsSha256,
        ticketId: execProof.ticketId,
        sandboxMechanism: execProof.sandboxMechanism,
        sandboxProfileDigest: execProof.sandboxProfileDigest,
        lowPrivUserActive: execProof.lowPrivUserActive,
      });
    }

    if (thread.executionMode === 'n1x_vllm') {
      const vllmCfg = this.executionConfig.n1xVllm;
      if (!vllmCfg || !vllmCfg.syncTransport) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: N1X private vLLM upstream endpoint/transport is not configured; failing closed with zero fallback',
          503,
        );
      }
      assertPrivateLanVllmEndpoint(vllmCfg.endpointUrl);

      const rawBytes = vllmCfg.syncTransport({
        model: thread.selectedModelId,
        content: input.content,
        conversationId: thread.conversationId,
        runId,
      });
      const validated = validateVllmRawCapture(rawBytes, {
        serverToolParserName: vllmCfg.serverToolParserName,
        serverReserializedBoundaryExplicit: true,
        format: vllmCfg.responseFormat ?? 'json',
      });
      const execProof = this.consumeValidatedToolAndRunSandboxSync({
        thread,
        validated,
        runId,
        operationId,
        policyEpoch,
        controlEpoch,
      });

      return this.commitTurnResult({
        thread,
        content: input.content,
        assistantReplyText: execProof.assistantText,
        runId,
        zeroCall: false,
        policyEpoch,
        controlEpoch,
        now,
        rawCaptureSha256:
          'rawPayloadSha256' in validated.rawCapture
            ? validated.rawCapture.rawPayloadSha256
            : null,
        canonicalArgsSha256: validated.rawCapture.canonicalArgsSha256,
        ticketId: execProof.ticketId,
        sandboxMechanism: execProof.sandboxMechanism,
        sandboxProfileDigest: execProof.sandboxProfileDigest,
        lowPrivUserActive: execProof.lowPrivUserActive,
      });
    }

    // BYOS Internal Self-Use Mode (P0-3): NEVER return a canned receipt; require authorized BYOS transport
    const byosCfg = this.executionConfig.byos;
    if (!byosCfg || !byosCfg.syncTransport) {
      throw new ConversationDomainError(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: BYOS local CLI transport is not configured/authorized; failing closed rather than fabricating a receipt',
        503,
      );
    }

    const client: ByosClientKind = thread.byosClient ?? 'codex';
    if (client === 'agy') {
      throw new ConversationDomainError(
        'AGY_STRICT_SANDBOX_DISABLED',
        'AGY_STRICT_SANDBOX_DISABLED: Zero-relaxation policy retains only codex strict sandbox; agy execution is disabled',
        503,
      );
    }
    const workDir = createIsolatedByosWorkspace(client);
    try {
      const { env } = scrubByosEnvironment(process.env, workDir);
      const cliRes = byosCfg.syncTransport({
        client,
        content: input.content,
        cwd: workDir,
        env,
      });
      if (cliRes.exitCode !== 0) {
        throw new ConversationDomainError(
          'BYOS_EXECUTION_FAILED',
          `BYOS ${client} execution exited with code ${cliRes.exitCode}: ${cliRes.stderr}`,
          503,
        );
      }

      const sandboxProof = runInOsSandboxSync({
        runId,
        payload: {
          mode: 'byos_internal_self_use',
          client,
          stdoutDigest: sha256Hex(cliRes.stdout),
        },
      });

      return this.commitTurnResult({
        thread,
        content: input.content,
        assistantReplyText: `[${client} · ${INTERNAL_SELF_USE_NOTICE}] ${cliRes.stdout}`,
        runId,
        zeroCall: false,
        policyEpoch,
        controlEpoch,
        now,
        sandboxMechanism: sandboxProof.sandboxProfile.mechanism,
        sandboxProfileDigest:
          sandboxProof.sandboxProfile.platform === 'darwin'
            ? sandboxProof.sandboxProfile.seatbeltProfileDigest
            : null,
        lowPrivUserActive: sandboxProof.lowPrivUserActive,
      });
    } finally {
      cleanupIsolatedByosWorkspace(workDir);
    }
  }

  /**
   * P2-2: Pre-SSE locked `turn_attempted` persistence.
   * Acquires `inFlightByConversation` lock and persists the unique `turn_attempted` audit
   * BEFORE the HTTP route upgrades to `200 text/event-stream`, so DB rejection of `attempted`
   * returns HTTP `503` JSON instead of HTTP `200` SSE!
   */
  async prepareStreamAttemptAsync(
    input: AppendTurnInput,
  ): Promise<PrePersistedTurnAttempt> {
    const thread = this.assertTurnPreconditionsSync({
      tenantId: input.tenantId,
      actorId: input.actorId,
      conversationId: input.conversationId,
      content: input.content,
      explainExistingOnly: false,
      expectedVersion: input.expectedVersion,
      expectedProjectId: input.expectedProjectId,
      expectedOpportunityId: input.expectedOpportunityId,
      expectedExecutionMode: input.expectedExecutionMode,
      expectedByosClient: input.expectedByosClient,
      expectedSelectedModelId: input.expectedSelectedModelId,
      boundRevocationCheckSync: input.boundRevocationCheckSync,
      requireBoundRevocationCheck: input.requireBoundRevocationCheck,
    });
    if (this.inFlightByConversation.has(thread.conversationId)) {
      throw new ConversationDomainError(
        'CONVERSATION_IN_FLIGHT_CONFLICT',
        'A turn is already executing on this conversation',
        409,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const policyEpoch = input.policyEpoch ?? thread.policyEpoch;
    const controlEpoch = input.controlEpoch ?? thread.controlEpoch;
    const runId = makeShortId('run');
    const operationId = input.operationId ?? makeShortId('op');
    const attemptStartedAt = Date.now();
    const isByos = thread.executionMode === 'byos_internal_self_use';
    const client = isByos ? (thread.byosClient ?? 'codex') : null;
    const sandboxProfileName = isByos
      ? this.executionConfig.byos?.allowOfficialCliRuntime === true
        ? 'official_cli_byos'
        : 'byos_strict_deny_network'
      : null;

    this.inFlightByConversation.set(thread.conversationId, {
      runId,
      expectedVersion: thread.version,
    });
    let released = false;
    const releaseLock = () => {
      if (released) return;
      released = true;
      const cur = this.inFlightByConversation.get(thread.conversationId);
      if (cur && cur.runId === runId) {
        this.inFlightByConversation.delete(thread.conversationId);
      }
    };

    try {
      const attemptEvent = this.buildAuditEvent({
        conversationId: thread.conversationId,
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        executionMode: thread.executionMode,
        byosClient: thread.byosClient,
        selectedModelId: thread.selectedModelId,
        modePolicy: structuredClone(thread.modePolicy),
        policyEpoch,
        controlEpoch,
        action: 'turn_attempted',
        modelCallsExecuted: 0,
        recordedAt: now,
        runId,
        operationId,
        terminalStatus: 'attempted',
        cliProvider: client,
        requestedModelId: thread.selectedModelId,
        sandboxProfileName,
        sandboxCompatFlags: [],
        lowPrivUserActive: false,
      });
      await this.recordAuditEventAsync(
        thread,
        attemptEvent,
        !input.stageOnly,
      );
      return {
        runId,
        operationId,
        attemptStartedAt,
        now,
        lockHeld: true,
        releaseLock,
        ...(input.stageOnly ? { stagedAttemptAuditEvent: attemptEvent } : {}),
      };
    } catch (err) {
      releaseLock();
      throw err;
    }
  }

  /**
   * P0-3 Full Async Serving-Path Execution:
   * - `byok`: live `executeByokRawEgressCall` (pre-SDK raw SSE validation + `TicketEgressGuard`) + real `runInOsSandbox`
   * - `n1x_vllm`: live `executeN1xVllmRawCall` (private LAN + `validateVllmRawCapture` + `TicketEgressGuard`) + real `runInOsSandbox`
   * - `byos_internal_self_use`: sandboxed `executeRealByosCliTransport` (Seatbelt + scrubbed env + isolated workspace) + verbatim notice
   * - Fails closed (`UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED`, status `503`) if no live upstream is configured!
   */
  async executeTurn(input: AppendTurnInput): Promise<AppendTurnResult> {
    const preAttempt = input.prePersistedAttempt;
    // P0-2 + P0-4 + D10: Single synchronous critical section BEFORE any await!
    const liveCheckedThread = this.assertTurnPreconditionsSync({
      tenantId: input.tenantId,
      actorId: input.actorId,
      conversationId: input.conversationId,
      content: input.content,
      explainExistingOnly: input.explainExistingOnly,
      expectedVersion: input.expectedVersion,
      expectedProjectId: input.expectedProjectId,
      expectedOpportunityId: input.expectedOpportunityId,
      expectedExecutionMode: input.expectedExecutionMode,
      expectedByosClient: input.expectedByosClient,
      expectedSelectedModelId: input.expectedSelectedModelId,
      boundRevocationCheckSync: input.boundRevocationCheckSync,
      requireBoundRevocationCheck: input.requireBoundRevocationCheck,
      allowedInFlightRunId: preAttempt?.runId,
      stagedBaseThread: input.stagedBaseThread,
    });
    const thread = input.stagedBaseThread
      ? structuredClone(input.stagedBaseThread)
      : liveCheckedThread;
    const stagedAuditEvents: ConversationAuditEvent[] =
      preAttempt?.stagedAttemptAuditEvent
        ? [preAttempt.stagedAttemptAuditEvent]
        : [];

    const now = preAttempt?.now ?? input.now ?? new Date().toISOString();
    const policyEpoch = input.policyEpoch ?? thread.policyEpoch;
    const controlEpoch = input.controlEpoch ?? thread.controlEpoch;
    const zeroCall = Boolean(input.explainExistingOnly);
    const runId = zeroCall ? null : (preAttempt?.runId ?? makeShortId('run'));
    const lockRunId = runId ?? makeShortId('zero');
    const executionId = makeShortId('exec');
    const recoveryId = makeShortId('rec');
    const operationId =
      preAttempt?.operationId ?? input.operationId ?? makeShortId('op');
    const targetResourceId = thread.opportunityId ?? thread.projectId;
    const checkRevocationSync = this.getRevocationChecker(
      input.boundRevocationCheckSync,
    );

    // P0-2 + D01 + P2-2: Atomically acquire per-conversation in-flight lock (or adopt pre-held SSE lock)!
    if (preAttempt?.lockHeld) {
      const existingLock = this.inFlightByConversation.get(
        thread.conversationId,
      );
      if (!existingLock || existingLock.runId !== preAttempt.runId) {
        throw new ConversationDomainError(
          'CONVERSATION_IN_FLIGHT_CONFLICT',
          'Pre-acquired SSE conversation lock is no longer held',
          409,
        );
      }
    } else {
      if (this.inFlightByConversation.has(thread.conversationId)) {
        throw new ConversationDomainError(
          'CONVERSATION_IN_FLIGHT_CONFLICT',
          'A turn is already executing on this conversation',
          409,
        );
      }
      this.inFlightByConversation.set(thread.conversationId, {
        runId: lockRunId,
        expectedVersion: thread.version,
      });
    }
    const frozen = Object.freeze({
      expectedVersion: thread.version,
      executionMode: thread.executionMode,
      byosClient: thread.byosClient,
      selectedModelId: thread.selectedModelId,
      modePolicy: structuredClone(thread.modePolicy),
      policyEpoch,
      controlEpoch,
    });

    const isRevocationError = (err: unknown): boolean => {
      if (err instanceof ControlRevocationError) {
        return true;
      }
      if (typeof err === 'object' && err !== null && 'code' in err) {
        const code = String((err as { code?: unknown }).code ?? '');
        return (
          code === 'C01_REVOKED_AT_EGRESS' ||
          code === 'CONTROL_EPOCH_REVOKED' ||
          code === 'REVOKED' ||
          code === 'HEARTBEAT_EXPIRED_FAIL_CLOSED'
        );
      }
      return false;
    };

    const persistFormalTerminalAuditAsync = async (
      attemptStartMs: number,
      kind: 'aborted' | 'revoked' | 'failed' | 'timed_out',
      facts?: { upstreamInvocationStarted?: boolean; ticketId?: string | null; modelCallsExecuted?: number; pushToThread?: boolean },
    ): Promise<string | null> => {
      const invoked = Boolean(facts?.upstreamInvocationStarted);
      const actions = { revoked: 'turn_revoked', aborted: 'turn_aborted', failed: 'turn_failed', timed_out: 'turn_timed_out' } as const;
      const evt = this.buildAuditEvent({
        conversationId: thread.conversationId, tenantId: thread.tenantId, actorId: thread.actorId, executionMode: frozen.executionMode,
        byosClient: frozen.byosClient, selectedModelId: frozen.selectedModelId, modePolicy: frozen.modePolicy, policyEpoch, controlEpoch,
        action: actions[kind], modelCallsExecuted: facts?.modelCallsExecuted ?? (invoked ? 1 : 0), upstreamInvocationStarted: invoked,
        businessCommitted: false, ticketId: facts?.ticketId ?? null, recordedAt: new Date().toISOString(), runId, operationId,
        terminalStatus: kind, requestedModelId: frozen.selectedModelId, durationMs: Date.now() - attemptStartMs,
      });
      try {
        await this.recordAuditEventAsync(thread, evt, facts?.pushToThread ?? true);
        return evt.auditEventId;
      } catch (persistErr) {
        this.executionConfig.onPendingTerminalAudit?.(evt, persistErr instanceof Error ? persistErr.message : String(persistErr));
        return null;
      }
    };

    const recordFormalTerminalAsync = async (
      attemptStartMs: number,
      mode: 'byok' | 'n1x_vllm',
      kind: 'aborted' | 'revoked',
      facts?: { upstreamInvocationStarted?: boolean; ticketId?: string | null },
    ): Promise<never> => {
      const persistedAuditId = await persistFormalTerminalAuditAsync(attemptStartMs, kind, {
        ...facts,
        pushToThread: this.executionConfig.formalToolLoop?.enabled === true ? !input.stageOnly : true,
      });
      throw new ConversationDomainError(
        kind === 'revoked' ? 'CONTROL_EPOCH_REVOKED' : 'TURN_ABORTED',
        kind === 'revoked' ? `${mode} turn terminated by C01 revocation or access change` : `${mode} turn aborted by client cancellation`,
        409,
        { runId, auditEventId: persistedAuditId, terminalStatus: kind },
      );
    };

    try {
      if (zeroCall) {
        return await this.commitTurnResultAsync({
          thread,
          frozen,
          content: input.content,
          assistantReplyText: `[零调用依据说明] 基于已有授权记录响应：${input.content}`,
          runId: null,
          operationId: input.operationId ?? null,
          zeroCall: true,
          policyEpoch,
          controlEpoch,
          now,
          boundRevocationCheckSync: input.boundRevocationCheckSync,
          abortSignal: input.abortSignal,
          stageOnly: input.stageOnly,
        });
      }

      if (frozen.executionMode === 'byok') {
      const attemptStartedAt = preAttempt?.attemptStartedAt ?? Date.now();
      let byokUpstreamInvoked = false;
      let byokTicketId: string | null = null;
      const endpointUrl =
        this.executionConfig.byok?.endpointUrl ??
        (process.env.OPCORBIT_BYOK_ENDPOINT_URL?.trim() ||
          process.env.OPCORBIT_BYOK_BASE_URL?.trim() ||
          undefined);
      const apiKey =
        this.executionConfig.byok?.apiKey ??
        process.env.OPCORBIT_BYOK_API_KEY?.trim();
      const syncTransport = this.executionConfig.byok?.syncTransport;
      const transport: ByokRawTransport | undefined =
        this.executionConfig.byok?.transport ??
        (syncTransport
          ? async () =>
              syncTransport({
                model: frozen.selectedModelId,
                content: input.content,
                conversationId: thread.conversationId,
                runId: runId!,
              })
          : undefined);

      if ((!endpointUrl || !apiKey) && !transport) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Formal BYOK endpointUrl/apiKey not configured; failing closed',
          503,
        );
      }

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted');
      }

      // P0-A + D06 + P2-2: Record attempt audit (unless already pre-persisted before SSE upgrade!)
      if (!preAttempt) {
        const byokAttemptEv = this.buildAuditEvent({
          conversationId: thread.conversationId,
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          executionMode: frozen.executionMode,
          byosClient: frozen.byosClient,
          selectedModelId: frozen.selectedModelId,
          modePolicy: frozen.modePolicy,
          policyEpoch,
          controlEpoch,
          action: 'turn_attempted',
          modelCallsExecuted: 0,
          recordedAt: now,
          runId,
          operationId,
          terminalStatus: 'attempted',
          requestedModelId: frozen.selectedModelId,
        });
        await this.recordAuditEventAsync(thread, byokAttemptEv, !input.stageOnly);
        if (input.stageOnly) stagedAuditEvents.push(byokAttemptEv);
      }
      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted');
      }
      {
        const preRev = checkRevocationSync();
        if (preRev.revoked || preRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'revoked');
        }
      }
      if (this.executionConfig.formalToolLoop?.enabled === true) {
        const asyncTransport = this.executionConfig.byok?.transport;
        if ((!endpointUrl || !apiKey) && !asyncTransport) throw new ConversationDomainError('UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED', 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Formal BYOK endpointUrl/apiKey or async transport required', 503);
        const { excludeAllTrackedOperations, ...loopCommit } = await executeFormalToolLoop({
          thread, expectedVersion: frozen.expectedVersion, selectedModelId: frozen.selectedModelId, content: input.content,
          excludeHistoryMessageIds: input.excludeHistoryMessageIds, runId: runId!, executionId, operationId, targetResourceId,
          policyEpoch, controlEpoch, config: this.executionConfig.formalToolLoop,
          endpointUrl: endpointUrl ?? 'https://byok.configured.invalid/v1/chat/completions',
          apiKey: apiKey ?? 'configured-via-injected-transport', byokTransport: asyncTransport, ticketGuard: this.ticketGuard,
          checkRevocationSync, abortSignal: input.abortSignal, assertBeforeExternalTransport: input.assertBeforeExternalTransport,
          onOutputDelta: input.onOutputDelta,
          persistTerminalAudit: (kind, facts) => persistFormalTerminalAuditAsync(attemptStartedAt, kind, { ...facts, pushToThread: !input.stageOnly }),
        });
        try {
          return await this.commitTurnResultAsync({
            ...loopCommit, thread, frozen, content: input.content, runId, operationId, zeroCall: false, policyEpoch, controlEpoch, now,
            durationMs: Date.now() - attemptStartedAt, boundRevocationCheckSync: checkRevocationSync, abortSignal: input.abortSignal,
            sessionId: input.sessionId ?? null, stageOnly: input.stageOnly, stagedAuditEvents,
          });
        } catch (commitErr) {
          const isCompleted = commitErr instanceof ConversationDomainError && commitErr.terminalStatus === 'completed';
          if (!isCompleted) excludeAllTrackedOperations();
          if (commitErr instanceof ConversationDomainError && (commitErr.code === 'CONTROL_EPOCH_REVOKED' || commitErr.code === 'TURN_ABORTED')) {
            if (isCompleted) throw commitErr;
            const kind = commitErr.code === 'CONTROL_EPOCH_REVOKED' ? 'revoked' : 'aborted';
            const auditEventId = await persistFormalTerminalAuditAsync(attemptStartedAt, kind, { upstreamInvocationStarted: true, modelCallsExecuted: loopCommit.modelCallsExecuted, ticketId: loopCommit.ticketId, pushToThread: !input.stageOnly });
            throw new ConversationDomainError(commitErr.code, commitErr.message, 409, { runId, auditEventId, terminalStatus: kind });
          }
          if (commitErr instanceof ConversationDomainError && commitErr.code === 'CONVERSATION_VERSION_CONFLICT') await persistFormalTerminalAuditAsync(attemptStartedAt, 'failed', { upstreamInvocationStarted: true, modelCallsExecuted: loopCommit.modelCallsExecuted, ticketId: loopCommit.ticketId, pushToThread: !input.stageOnly });
          throw commitErr;
        }
      }
      input.assertBeforeExternalTransport?.();

      let byokRes;
      try {
        byokUpstreamInvoked = true;
        byokRes = await executeByokRawEgressCall({
          endpointUrl: endpointUrl ?? 'https://byok.configured.invalid/v1/chat/completions',
          apiKey: apiKey ?? 'configured-via-injected-transport',
          model: frozen.selectedModelId,
          requestBody: {
            messages: [{ role: 'user', content: input.content }],
          },
          tenantId: thread.tenantId,
          runId: runId!,
          operationId,
          targetResourceId,
          evidenceVersion: frozen.expectedVersion,
          purpose: 'opportunity_verify_03',
          destination: 'internal_workspace_only',
          policyEpoch,
          controlEpoch,
          approvalRef: `appr_${thread.conversationId}`,
          checkRevocationSync,
          ticketGuard: this.ticketGuard,
          abortSignal: input.abortSignal,
          transport,
        });
        byokTicketId = byokRes.issuedTickets[0]?.ticketId ?? null;
      } catch (err) {
        // D08: Normalize C01_REVOKED_AT_EGRESS / revocation errors to 409 CONTROL_EPOCH_REVOKED + revoked audit!
        if (isRevocationError(err)) {
          await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'revoked', {
            upstreamInvocationStarted: byokUpstreamInvoked,
            ticketId: byokTicketId,
          });
        }
        if (
          input.abortSignal?.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted', {
            upstreamInvocationStarted: byokUpstreamInvoked,
            ticketId: byokTicketId,
          });
        }
        throw err;
      }

      // P1-9: Check AbortSignal & revocation AFTER upstream call (preserving raw capture & tickets already issued!)
      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted', {
          upstreamInvocationStarted: true,
          ticketId: byokTicketId,
        });
      }
      {
        const midRev = checkRevocationSync();
        if (midRev.revoked || midRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'revoked', {
            upstreamInvocationStarted: true,
            ticketId: byokTicketId,
          });
        }
      }

      const primaryCall = byokRes.validated.toolCalls[0];
      const primaryTicket = byokRes.issuedTickets[0];
      let consumedTicketId: string | null = null;
      if (primaryCall && primaryTicket) {
        try {
          const consumed = this.ticketGuard.consumeTicket({
            ticketId: primaryTicket.ticketId,
            runId: runId!,
            callId: primaryCall.callId,
            operationId: primaryTicket.operationId,
            toolName: primaryCall.toolName,
            targetResourceId,
            args: primaryCall.parsedArgs,
            checkRevocationSync,
          });
          consumedTicketId = consumed.ticket.ticketId;
        } catch (err) {
          if (isRevocationError(err)) {
            await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'revoked', {
              upstreamInvocationStarted: true,
              ticketId: byokTicketId,
            });
          }
          throw err;
        }
      }

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted', {
          upstreamInvocationStarted: true,
          ticketId: consumedTicketId ?? byokTicketId,
        });
      }

      const sandboxRes = await runInOsSandbox({
        runId: runId!,
        executionId,
        recoveryId,
        tenantId: thread.tenantId,
        executionMode: 'byok',
        policyEpoch,
        controlEpoch,
        task: {
          kind: 'echo',
          message: JSON.stringify({
            channel: 'byok',
            toolCall: primaryCall?.toolName ?? 'direct_response',
            canonicalArgsSha256: byokRes.validated.rawCapture.canonicalArgsSha256,
          }),
        },
      });

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'aborted', {
          upstreamInvocationStarted: true,
          ticketId: consumedTicketId ?? byokTicketId,
        });
      }
      {
        const postRev = checkRevocationSync();
        if (postRev.revoked || postRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'byok', 'revoked', {
            upstreamInvocationStarted: true,
            ticketId: consumedTicketId ?? byokTicketId,
          });
        }
      }

      try {
        return await this.commitTurnResultAsync({
          thread,
          frozen,
          content: input.content,
          assistantReplyText: `[byok · verified raw-capture+sandbox] tool=${primaryCall?.toolName ?? 'none'} digest=${byokRes.validated.rawCapture.canonicalArgsSha256.slice(0, 16)}`,
          runId,
          operationId,
          zeroCall: false,
          policyEpoch,
          controlEpoch,
          now,
          rawCaptureSha256:
            'rawPayloadSha256' in byokRes.validated.rawCapture
              ? byokRes.validated.rawCapture.rawPayloadSha256
              : null,
          canonicalArgsSha256: byokRes.validated.rawCapture.canonicalArgsSha256,
          ticketId: consumedTicketId,
          sandboxMechanism: sandboxRes.sandboxProfile.mechanism,
          sandboxProfileDigest:
            sandboxRes.sandboxProfile.platform === 'darwin'
              ? sandboxRes.sandboxProfile.seatbeltProfileDigest
              : null,
          lowPrivUserActive: sandboxRes.lowPrivUserActive,
          boundRevocationCheckSync: checkRevocationSync,
          abortSignal: input.abortSignal,
          sessionId: input.sessionId ?? null,
          stageOnly: input.stageOnly,
          stagedAuditEvents,
        });
      } catch (commitErr) {
        if (
          commitErr instanceof ConversationDomainError &&
          (commitErr.code === 'CONTROL_EPOCH_REVOKED' ||
            commitErr.code === 'TURN_ABORTED')
        ) {
          // P1-1: If COMMIT already flushed WAL before cancellation arrived, NEVER write a second
          // contradictory `turn_revoked` row for the same runId (zero dual-terminals)!
          if (commitErr.terminalStatus === 'completed') {
            throw commitErr;
          }
          await recordFormalTerminalAsync(
            attemptStartedAt,
            'byok',
            commitErr.code === 'CONTROL_EPOCH_REVOKED' ? 'revoked' : 'aborted',
            {
              upstreamInvocationStarted: true,
              ticketId: consumedTicketId ?? byokTicketId,
            },
          );
        }
        throw commitErr;
      }
    }

    if (frozen.executionMode === 'n1x_vllm') {
      const attemptStartedAt = preAttempt?.attemptStartedAt ?? Date.now();
      if (this.executionConfig.formalToolLoop?.enabled === true) {
        const auditEventId = await persistFormalTerminalAuditAsync(attemptStartedAt, 'failed', { upstreamInvocationStarted: false, modelCallsExecuted: 0, pushToThread: !input.stageOnly });
        throw new ConversationDomainError('N1X_FORMAL_LOOP_NOT_WIRED', 'N1X_FORMAL_LOOP_NOT_WIRED: N1X formal multi-step tool loop is not wired in Stage 1 PR-0a', 503, { runId, auditEventId, terminalStatus: 'failed' });
      }
      let n1xUpstreamInvoked = false;
      let n1xTicketId: string | null = null;
      const endpointUrl =
        this.executionConfig.n1xVllm?.endpointUrl ??
        (process.env.OPCORBIT_N1X_VLLM_ENDPOINT_URL?.trim() ||
          process.env.OPCORBIT_N1X_VLLM_BASE_URL?.trim() ||
          undefined);
      const serverToolParserName =
        this.executionConfig.n1xVllm?.serverToolParserName ??
        process.env.OPCORBIT_N1X_TOOL_PARSER?.trim();
      const syncTransport = this.executionConfig.n1xVllm?.syncTransport;
      const transport: VllmRawTransport | undefined =
        this.executionConfig.n1xVllm?.transport ??
        (syncTransport
          ? async () =>
              syncTransport({
                model: frozen.selectedModelId,
                content: input.content,
                conversationId: thread.conversationId,
                runId: runId!,
              })
          : undefined);

      if (!endpointUrl || !serverToolParserName) {
        throw new ConversationDomainError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: N1X private vLLM endpointUrl/serverToolParserName not configured; failing closed',
          503,
        );
      }

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted');
      }

      if (!preAttempt) {
        const n1xAttemptEv = this.buildAuditEvent({
          conversationId: thread.conversationId,
          tenantId: thread.tenantId,
          actorId: thread.actorId,
          executionMode: frozen.executionMode,
          byosClient: frozen.byosClient,
          selectedModelId: frozen.selectedModelId,
          modePolicy: frozen.modePolicy,
          policyEpoch,
          controlEpoch,
          action: 'turn_attempted',
          modelCallsExecuted: 0,
          recordedAt: now,
          runId,
          operationId,
          terminalStatus: 'attempted',
          requestedModelId: frozen.selectedModelId,
        });
        await this.recordAuditEventAsync(thread, n1xAttemptEv, !input.stageOnly);
        if (input.stageOnly) stagedAuditEvents.push(n1xAttemptEv);
      }
      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted');
      }
      {
        const preRev = checkRevocationSync();
        if (preRev.revoked || preRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'revoked');
        }
      }
      input.assertBeforeExternalTransport?.();

      let vllmRes;
      try {
        n1xUpstreamInvoked = true;
        vllmRes = await executeN1xVllmRawCall({
          endpointUrl,
          model: frozen.selectedModelId,
          serverToolParserName,
          responseFormat: this.executionConfig.n1xVllm?.responseFormat ?? 'json',
          requestBody: {
            messages: [{ role: 'user', content: input.content }],
          },
          checkRevocationSync,
          abortSignal: input.abortSignal,
          transport,
        });
      } catch (err) {
        if (isRevocationError(err)) {
          await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'revoked', {
            upstreamInvocationStarted: n1xUpstreamInvoked,
          });
        }
        if (
          input.abortSignal?.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted', {
            upstreamInvocationStarted: n1xUpstreamInvoked,
          });
        }
        throw err;
      }

      // P1-9: Check AbortSignal & revocation AFTER upstream call (preserving raw capture evidence!)
      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted', {
          upstreamInvocationStarted: true,
        });
      }
      {
        const midRev = checkRevocationSync();
        if (midRev.revoked || midRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'revoked', {
            upstreamInvocationStarted: true,
          });
        }
      }

      const primaryCall = vllmRes.validated.toolCalls[0];
      let consumedTicketId: string | null = null;
      if (primaryCall) {
        try {
          const ticket = this.ticketGuard.issueTicket({
            tenantId: thread.tenantId,
            runId: runId!,
            callId: primaryCall.callId,
            operationId,
            toolName: primaryCall.toolName,
            targetResourceId,
            evidenceVersion: frozen.expectedVersion,
            purpose: 'opportunity_verify_03',
            destination: 'internal_workspace_only',
            policyEpoch,
            controlEpoch,
            approvalRef: `appr_${thread.conversationId}`,
            rawCapture: vllmRes.validated.rawCapture,
          });
          n1xTicketId = ticket.ticketId;
          const consumed = this.ticketGuard.consumeTicket({
            ticketId: ticket.ticketId,
            runId: runId!,
            callId: primaryCall.callId,
            operationId,
            toolName: primaryCall.toolName,
            targetResourceId,
            args: primaryCall.parsedArgs,
            checkRevocationSync,
          });
          consumedTicketId = consumed.ticket.ticketId;
        } catch (err) {
          if (isRevocationError(err)) {
            await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'revoked', {
              upstreamInvocationStarted: true,
              ticketId: n1xTicketId,
            });
          }
          throw err;
        }
      }

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted', {
          upstreamInvocationStarted: true,
          ticketId: consumedTicketId ?? n1xTicketId,
        });
      }

      const sandboxRes = await runInOsSandbox({
        runId: runId!,
        executionId,
        recoveryId,
        tenantId: thread.tenantId,
        executionMode: 'n1x_vllm',
        policyEpoch,
        controlEpoch,
        task: {
          kind: 'echo',
          message: JSON.stringify({
            channel: 'n1x_vllm',
            toolCall: primaryCall?.toolName ?? 'direct_response',
            canonicalArgsSha256: vllmRes.validated.rawCapture.canonicalArgsSha256,
          }),
        },
      });

      if (input.abortSignal?.aborted) {
        await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'aborted', {
          upstreamInvocationStarted: true,
          ticketId: consumedTicketId ?? n1xTicketId,
        });
      }
      {
        const postRev = checkRevocationSync();
        if (postRev.revoked || postRev.heartbeatExpired) {
          await recordFormalTerminalAsync(attemptStartedAt, 'n1x_vllm', 'revoked', {
            upstreamInvocationStarted: true,
            ticketId: consumedTicketId ?? n1xTicketId,
          });
        }
      }

      try {
        return await this.commitTurnResultAsync({
          thread,
          frozen,
          content: input.content,
          assistantReplyText: `[n1x_vllm · verified raw-capture+sandbox] tool=${primaryCall?.toolName ?? 'none'} digest=${vllmRes.validated.rawCapture.canonicalArgsSha256.slice(0, 16)}`,
          runId,
          operationId,
          zeroCall: false,
          policyEpoch,
          controlEpoch,
          now,
          rawCaptureSha256:
            'rawPayloadSha256' in vllmRes.validated.rawCapture
              ? vllmRes.validated.rawCapture.rawPayloadSha256
              : null,
          canonicalArgsSha256: vllmRes.validated.rawCapture.canonicalArgsSha256,
          ticketId: consumedTicketId,
          sandboxMechanism: sandboxRes.sandboxProfile.mechanism,
          sandboxProfileDigest:
            sandboxRes.sandboxProfile.platform === 'darwin'
              ? sandboxRes.sandboxProfile.seatbeltProfileDigest
              : null,
          lowPrivUserActive: sandboxRes.lowPrivUserActive,
          boundRevocationCheckSync: checkRevocationSync,
          abortSignal: input.abortSignal,
          sessionId: input.sessionId ?? null,
          stageOnly: input.stageOnly,
          stagedAuditEvents,
        });
      } catch (commitErr) {
        if (
          commitErr instanceof ConversationDomainError &&
          (commitErr.code === 'CONTROL_EPOCH_REVOKED' ||
            commitErr.code === 'TURN_ABORTED')
        ) {
          // P1-1: If COMMIT already flushed WAL before cancellation arrived, NEVER write a second
          // contradictory `turn_revoked` row for the same runId (zero dual-terminals)!
          if (commitErr.terminalStatus === 'completed') {
            throw commitErr;
          }
          await recordFormalTerminalAsync(
            attemptStartedAt,
            'n1x_vllm',
            commitErr.code === 'CONTROL_EPOCH_REVOKED' ? 'revoked' : 'aborted',
            {
              upstreamInvocationStarted: true,
              ticketId: consumedTicketId ?? n1xTicketId,
            },
          );
        }
        throw commitErr;
      }
    }

    // BYOS internal self-use mode (async): routes through OS-sandboxed official CLI wrapper
    // P0-2 invariant: hard-verify frozen policy enforces internal self-use non-deliverable boundary
    if (
      frozen.executionMode !== 'byos_internal_self_use' ||
      frozen.modePolicy.externalCustomerDeliveryBlocked !== true ||
      frozen.modePolicy.retryInterceptionSupported !== false
    ) {
      throw new ConversationDomainError(
        'BYOS_POLICY_INVARIANT_MISMATCH',
        'Refusing to execute BYOS turn with mismatched executionMode policy',
        409,
      );
    }

    const client: ByosClientKind = frozen.byosClient ?? 'codex';
    // Owner Mandate (e2022): Strict zero-relaxation — agy is unconditionally disabled!
    if (client === 'agy') {
      throw new ConversationDomainError(
        'AGY_STRICT_SANDBOX_DISABLED',
        'AGY_STRICT_SANDBOX_DISABLED: Zero-relaxation policy retains only codex strict sandbox; agy execution is disabled',
        503,
      );
    }

    const byosCfg = this.executionConfig.byos;
    if (
      !byosCfg ||
      (!byosCfg.transport && !byosCfg.syncTransport && !byosCfg.allowLocalCli)
    ) {
      throw new ConversationDomainError(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: BYOS local CLI execution is not enabled or configured; failing closed',
        503,
      );
    }

    assertNoNulBytes(input.content, 'conversation message content');

    const explicitModelFlag = resolveSupportedCliModelFlag(
      client,
      frozen.selectedModelId,
    );
    const attemptStartedAt = preAttempt?.attemptStartedAt ?? Date.now();
    let byosUpstreamInvoked = false;
    const sandboxCompatFlags: readonly OfficialCliSandboxCompatFlag[] = [];
    let sandboxProfileName: string | null =
      byosCfg.allowOfficialCliRuntime === true
        ? 'official_cli_byos'
        : 'byos_strict_deny_network';
    let sandboxProfileDigest: string | null = null;

    // P1-10 + P2-2: Await reliable pre-launch attempt audit (unless already pre-persisted before SSE upgrade!)
    if (!preAttempt) {
      const byosAttemptEv = this.buildAuditEvent({
        conversationId: thread.conversationId,
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        executionMode: frozen.executionMode,
        byosClient: frozen.byosClient,
        selectedModelId: frozen.selectedModelId,
        modePolicy: frozen.modePolicy,
        policyEpoch,
        controlEpoch,
        action: 'turn_attempted',
        modelCallsExecuted: 0,
        recordedAt: now,
        runId,
        operationId,
        terminalStatus: 'attempted',
        cliProvider: client,
        requestedModelId: frozen.selectedModelId,
        sandboxProfileName,
        sandboxCompatFlags,
        lowPrivUserActive: false,
      });
      await this.recordAuditEventAsync(thread, byosAttemptEv, !input.stageOnly);
      if (input.stageOnly) stagedAuditEvents.push(byosAttemptEv);
    }

    let terminalAuditRecorded = false;
    const recordByosTerminalFailureAsync = async (params: {
      action: 'turn_failed' | 'turn_timed_out' | 'turn_revoked' | 'turn_aborted';
      terminalStatus: ByosTerminalStatus;
      durationMs: number;
      exitCode: number | null;
      sandboxProfileName: string | null;
      sandboxProfileDigest: string | null;
    }): Promise<string | null> => {
      const invoked = byosUpstreamInvoked;
      const evt = this.buildAuditEvent({
        conversationId: thread.conversationId,
        tenantId: thread.tenantId,
        actorId: thread.actorId,
        executionMode: frozen.executionMode,
        byosClient: frozen.byosClient,
        selectedModelId: frozen.selectedModelId,
        modePolicy: frozen.modePolicy,
        policyEpoch,
        controlEpoch,
        action: params.action,
        modelCallsExecuted: invoked ? 1 : 0,
        upstreamInvocationStarted: invoked,
        businessCommitted: false,
        recordedAt: new Date().toISOString(),
        runId,
        operationId,
        terminalStatus: params.terminalStatus,
        cliProvider: client,
        requestedModelId: frozen.selectedModelId,
        reportedModelId: null,
        sandboxProfileName: params.sandboxProfileName,
        sandboxProfileDigest: params.sandboxProfileDigest,
        sandboxCompatFlags,
        lowPrivUserActive: false,
        durationMs: params.durationMs,
        exitCode: params.exitCode,
      });
      try {
        await this.recordAuditEventAsync(thread, evt);
        terminalAuditRecorded = true;
        return evt.auditEventId;
      } catch (persistErr) {
        if (
          params.action === 'turn_revoked' ||
          params.action === 'turn_aborted'
        ) {
          // P2-1: Enqueue unpersisted revocation/abort terminal into retryable pending queue!
          terminalAuditRecorded = true;
          this.executionConfig.onPendingTerminalAudit?.(
            evt,
            persistErr instanceof Error ? persistErr.message : String(persistErr),
          );
          return null;
        }
        throw persistErr;
      }
    };

    // P0-A: Re-check abort & revocation immediately AFTER async turn_attempted audit wait!
    if (input.abortSignal?.aborted) {
      const auditEventId = await recordByosTerminalFailureAsync({
        action: 'turn_aborted',
        terminalStatus: 'aborted',
        durationMs: Date.now() - attemptStartedAt,
        exitCode: null,
        sandboxProfileName,
        sandboxProfileDigest: null,
      });
      throw new ConversationDomainError(
        'TURN_ABORTED',
        'BYOS execution aborted during attempt audit',
        409,
        { runId, auditEventId, terminalStatus: 'aborted' },
      );
    }
    {
      const postAttemptRev = checkRevocationSync();
      if (postAttemptRev.revoked || postAttemptRev.heartbeatExpired) {
        const auditEventId = await recordByosTerminalFailureAsync({
          action: 'turn_revoked',
          terminalStatus: 'revoked',
          durationMs: Date.now() - attemptStartedAt,
          exitCode: null,
          sandboxProfileName,
          sandboxProfileDigest: null,
        });
        throw new ConversationDomainError(
          'CONTROL_EPOCH_REVOKED',
          'BYOS execution revoked during attempt audit',
          409,
          { runId, auditEventId, terminalStatus: 'revoked' },
        );
      }
    }

    // P1-10: Wrap workspace creation + execution + parser.finish() in unified exit handler
    // so even TMPDIR creation errors or finish() line-limit errors ALWAYS record terminal audit!
    let workDir: string | null = null;
    try {
      workDir = createIsolatedByosWorkspace(client);
      const { env } = scrubByosEnvironment(process.env, workDir, {
        OPCORBIT_BYOS_RUN_ID: runId!,
      });
      let cliReplyText = '';
      let durationMs = 0;
      let exitCode = 0;
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let reportedModelId: string | null = null;
      let sandboxMechanism = 'darwin_seatbelt';
      let lowPrivUserActive = false;

      if (byosCfg.transport || byosCfg.allowLocalCli) {
        // P1-15: NEVER auto-upgrade allowOfficialCliRuntime via `?? true`!
        const allowOfficialCliRuntime = byosCfg.allowOfficialCliRuntime === true;
        if (!byosCfg.transport && !allowOfficialCliRuntime) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs: Date.now() - attemptStartedAt,
            exitCode: null,
            sandboxProfileName: null,
            sandboxProfileDigest: null,
          });
          throw new ConversationDomainError(
            'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
            'Official CLI runtime profile is not explicitly enabled',
            503,
            { runId, auditEventId, terminalStatus: 'failed' },
          );
        }

        const runner = byosCfg.transport ?? executeRealByosCliTransport;
        let binaryPath = client as string;
        let verifiedBinaryIdentity: VerifiedBinaryFileIdentity | null = null;

        if (!byosCfg.transport) {
          // P1-3 + D03: Unified probe + publisher/SHA-256 admission + pre-spawn TOCTOU identity check!
          const admission = await verifyOfficialCliAdmission(client, process.env);
          if (!admission.allowed || !admission.resolvedRealPath || !admission.fileIdentity) {
            const auditEventId = await recordByosTerminalFailureAsync({
              action: 'turn_failed',
              terminalStatus: 'failed',
              durationMs: Date.now() - attemptStartedAt,
              exitCode: null,
              sandboxProfileName,
              sandboxProfileDigest: null,
            });
            throw new ConversationDomainError(
              admission.errorCode === 'AGY_STRICT_SANDBOX_DISABLED'
                ? 'AGY_STRICT_SANDBOX_DISABLED'
                : admission.errorCode === 'LOOPBACK_BIND_PROOF_REQUIRED'
                  ? 'LOOPBACK_BIND_PROOF_REQUIRED'
                  : 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
              `BYOS ${client} CLI failed admission verification (${admission.errorCode ?? 'NOT_READY'})`,
              503,
              { runId, auditEventId, terminalStatus: 'failed' },
            );
          }
          if (
            !verifyBinaryIdentityUnchangedSync(
              admission.resolvedRealPath,
              admission.fileIdentity,
            )
          ) {
            const auditEventId = await recordByosTerminalFailureAsync({
              action: 'turn_failed',
              terminalStatus: 'failed',
              durationMs: Date.now() - attemptStartedAt,
              exitCode: null,
              sandboxProfileName,
              sandboxProfileDigest: null,
            });
            throw new ConversationDomainError(
              'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
              `BYOS ${client} CLI binary changed or failed trust re-verification prior to spawn`,
              503,
              { runId, auditEventId, terminalStatus: 'failed' },
            );
          }
          binaryPath = admission.resolvedRealPath;
          verifiedBinaryIdentity = admission.fileIdentity;
        } else {
          binaryPath =
            byosCfg.binaryPaths?.[client] ?? byosCfg.binaryPath ?? client;
        }

        const timeoutMs = byosCfg.timeoutMs ?? 90_000;
        const args = buildCodexExecArgs({
          workDir,
          modelId: frozen.selectedModelId,
        });
        const stdinPayload = input.content;

        // P0-1 + P1-11 + P1-17 + E02: Strict structured parser with true per-event backpressure pause/resume
        let parserRevoked = false;
        let streamResumeError: unknown = null;
        let resumeWaiter: (() => void) | null = null;
        const strictStructured = byosCfg.strictStructuredOutput ?? true;
        const parser = createCliOutputStreamParser(
          client,
          (delta) => {
            if (parserRevoked || input.abortSignal?.aborted) return false;
            const rev = checkRevocationSync();
            if (rev.revoked || rev.heartbeatExpired) {
              parserRevoked = true;
              return false;
            }
            return input.onOutputDelta?.(delta);
          },
          { strictStructured },
        );
        let streamedViaCallback = false;
        let rawTransportCtrl: { pause: () => void; resume: () => void } | null =
          null;

        // P2-2 + E02: Register parser backpressure controller IMMEDIATELY before calling runner()
        // so downstream SSE pull() ALWAYS resumes paused parser frames (even if transport exits
        // quickly or does not expose its own raw stream pause/resume handle)!
        input.onStreamControlReady?.({
          pause: () => rawTransportCtrl?.pause(),
          resume: () => {
            try {
              const drained = parser.resumePending();
              if (drained) {
                rawTransportCtrl?.resume();
                if (resumeWaiter) {
                  const wake = resumeWaiter;
                  resumeWaiter = null;
                  wake();
                }
              }
            } catch (resumeErr) {
              streamResumeError = resumeErr;
              rawTransportCtrl?.pause();
              if (resumeWaiter) {
                const wake = resumeWaiter;
                resumeWaiter = null;
                wake();
              }
            }
          },
        });

        input.assertBeforeExternalTransport?.();

        let cliRes;
        try {
          byosUpstreamInvoked = true;
          cliRes = await runner({
            client,
            binaryPath,
            binaryIdentity: verifiedBinaryIdentity,
            args,
            cwd: workDir,
            env,
            prompt: stdinPayload,
            timeoutMs,
            abortSignal: input.abortSignal,
            allowOfficialCliRuntime,
            deniedPgPorts: byosCfg.deniedPgPorts,
            extraDeniedReadPaths: byosCfg.extraDeniedReadPaths,
            checkRevocationSync,
            onStreamControlReady: (rawCtrl) => {
              rawTransportCtrl = rawCtrl;
            },
            onStdoutChunk: (chunk) => {
              if (
                parserRevoked ||
                streamResumeError !== null ||
                input.abortSignal?.aborted
              ) {
                return false;
              }
              const rev = checkRevocationSync();
              if (rev.revoked || rev.heartbeatExpired) {
                parserRevoked = true;
                return false;
              }
              streamedViaCallback = true;
              return parser.push(chunk);
            },
          });
        } catch (err) {
          const elapsed = Date.now() - attemptStartedAt;
          if (
            err instanceof ByosRevocationAbortedError ||
            (typeof err === 'object' &&
              err !== null &&
              'code' in err &&
              (err as { code?: unknown }).code === 'CONTROL_EPOCH_REVOKED')
          ) {
            const isAbort =
              err instanceof ByosRevocationAbortedError &&
              err.terminalStatus === 'aborted';
            const termStatus: ByosTerminalStatus = isAbort
              ? 'aborted'
              : 'revoked';
            const auditEventId = await recordByosTerminalFailureAsync({
              action: isAbort ? 'turn_aborted' : 'turn_revoked',
              terminalStatus: termStatus,
              durationMs:
                err instanceof ByosRevocationAbortedError && err.durationMs > 0
                  ? err.durationMs
                  : elapsed,
              exitCode: null,
              sandboxProfileName:
                err instanceof ByosRevocationAbortedError
                  ? (err.sandboxProfileName ?? sandboxProfileName)
                  : sandboxProfileName,
              sandboxProfileDigest:
                err instanceof ByosRevocationAbortedError
                  ? err.sandboxProfileDigest
                  : null,
            });
            throw new ConversationDomainError(
              isAbort ? 'TURN_ABORTED' : 'CONTROL_EPOCH_REVOKED',
              isAbort
                ? 'BYOS execution was aborted by client disconnect or stop request'
                : 'BYOS execution was terminated by C01 revocation or access change',
              409,
              { runId, auditEventId, terminalStatus: termStatus },
            );
          }
          if (err instanceof ByosTimeoutError) {
            const auditEventId = await recordByosTerminalFailureAsync({
              action: 'turn_timed_out',
              terminalStatus: 'timed_out',
              durationMs: err.durationMs || elapsed,
              exitCode: null,
              sandboxProfileName: err.sandboxProfileName ?? sandboxProfileName,
              sandboxProfileDigest: err.sandboxProfileDigest,
            });
            throw new ConversationDomainError(
              'BYOS_EXECUTION_TIMEOUT',
              `BYOS ${client} execution timed out (remote state unknown; no automatic retry)`,
              504,
              { runId, auditEventId, terminalStatus: 'timed_out' },
            );
          }
          if (err instanceof ByosOutputLimitError) {
            const auditEventId = await recordByosTerminalFailureAsync({
              action: 'turn_failed',
              terminalStatus: 'output_limit_exceeded',
              durationMs: err.durationMs || elapsed,
              exitCode: null,
              sandboxProfileName: err.sandboxProfileName ?? sandboxProfileName,
              sandboxProfileDigest: err.sandboxProfileDigest,
            });
            throw new ConversationDomainError(
              'BYOS_OUTPUT_LIMIT_EXCEEDED',
              `BYOS ${client} output exceeded safety bounds and was terminated`,
              503,
              { runId, auditEventId, terminalStatus: 'output_limit_exceeded' },
            );
          }

          // P1-11: Sanitized error only — NEVER echo raw command/stdout/stderr!
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs: elapsed,
            exitCode: null,
            sandboxProfileName,
            sandboxProfileDigest: null,
          });
          throw new ConversationDomainError(
            'BYOS_EXECUTION_FAILED',
            `BYOS ${client} execution failed to complete (runId=${runId})`,
            503,
            { runId, auditEventId, terminalStatus: 'failed' },
          );
        }

        // P2-2 + E02: Enqueue any trailing unterminated final JSON frame BEFORE checking hasPending()
        // so active backpressure waits for downstream pull() to drain even when EOF omits trailing `\n`!
        try {
          parser.markEof();
        } catch (eofErr) {
          streamResumeError = eofErr;
        }

        // E02: Wait for downstream pull() to drain paused parser lines at EOF (respecting backpressure + abort/revocation)
        while (
          parser.hasPending() &&
          streamResumeError === null &&
          !parserRevoked &&
          !input.abortSignal?.aborted
        ) {
          const revCheck = checkRevocationSync();
          if (revCheck.revoked || revCheck.heartbeatExpired) {
            parserRevoked = true;
            break;
          }
          if (!input.onStreamControlReady) {
            // Non-streaming caller without pull() controller cannot drain paused queue
            break;
          }
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              resumeWaiter = null;
              resolve();
            };
            const timer = setTimeout(() => {
              resumeWaiter = null;
              input.abortSignal?.removeEventListener('abort', onAbort);
              resolve();
            }, 50);
            resumeWaiter = () => {
              clearTimeout(timer);
              input.abortSignal?.removeEventListener('abort', onAbort);
              resolve();
            };
            input.abortSignal?.addEventListener('abort', onAbort, { once: true });
          });
        }

        // P0-1 + P1-9: Re-check bound revocation & AbortSignal BEFORE committing any turn!
        if (input.abortSignal?.aborted) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_aborted',
            terminalStatus: 'aborted',
            durationMs: cliRes.durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName: cliRes.sandboxProfileName ?? sandboxProfileName,
            sandboxProfileDigest: cliRes.sandboxProfileDigest ?? null,
          });
          throw new ConversationDomainError(
            'TURN_ABORTED',
            'BYOS execution aborted before commit',
            409,
            { runId, auditEventId, terminalStatus: 'aborted' },
          );
        }

        const finalRev = checkRevocationSync();
        if (finalRev.revoked || finalRev.heartbeatExpired || parserRevoked) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_revoked',
            terminalStatus: 'revoked',
            durationMs: cliRes.durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName: cliRes.sandboxProfileName ?? sandboxProfileName,
            sandboxProfileDigest: cliRes.sandboxProfileDigest ?? null,
          });
          throw new ConversationDomainError(
            'CONTROL_EPOCH_REVOKED',
            'BYOS execution blocked at commit by C01 revocation or access change',
            409,
            { runId, auditEventId, terminalStatus: 'revoked' },
          );
        }

        durationMs = cliRes.durationMs;
        exitCode = cliRes.exitCode;
        sandboxMechanism = cliRes.sandboxMechanism ?? 'darwin_seatbelt';
        sandboxProfileName =
          cliRes.sandboxProfileName ??
          (allowOfficialCliRuntime
            ? 'official_cli_byos'
            : 'byos_strict_deny_network');
        sandboxProfileDigest = cliRes.sandboxProfileDigest ?? null;
        lowPrivUserActive = cliRes.lowPrivUserActive ?? false;

        if (cliRes.exitCode !== 0) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName,
            sandboxProfileDigest,
          });
          // P1-11: Sanitized external error — NEVER return raw stdout/stderr!
          throw new ConversationDomainError(
            'BYOS_EXECUTION_FAILED',
            `BYOS ${client} execution exited non-zero (exitCode=${cliRes.exitCode}, runId=${runId})`,
            503,
            { runId, auditEventId, terminalStatus: 'failed' },
          );
        }

        // P1-10 + P1-17 + E02: Catch line/size limit or resume errors in direct stdout push or finish()!
        let parsed;
        try {
          if (streamResumeError !== null) {
            throw streamResumeError;
          }
          if (!streamedViaCallback && cliRes.stdout.length > 0) {
            parser.push(cliRes.stdout);
          }
          parsed = parser.finish();
        } catch (parseErr) {
          const isLimit = parseErr instanceof ByosOutputLimitError;
          const termStatus: ByosTerminalStatus = isLimit
            ? 'output_limit_exceeded'
            : 'failed';
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: termStatus,
            durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName,
            sandboxProfileDigest,
          });
          throw new ConversationDomainError(
            isLimit ? 'BYOS_OUTPUT_LIMIT_EXCEEDED' : 'BYOS_INVALID_STRUCTURED_RESPONSE',
            isLimit
              ? `BYOS ${client} output exceeded safety bounds during finalization (runId=${runId})`
              : `BYOS ${client} output failed structured parsing (runId=${runId})`,
            503,
            { runId, auditEventId, terminalStatus: termStatus },
          );
        }

        if (
          parsed.resultStatus !== 'success' ||
          !parsed.text ||
          parsed.text.trim().length === 0
        ) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName,
            sandboxProfileDigest,
          });
          throw new ConversationDomainError(
            'BYOS_INVALID_STRUCTURED_RESPONSE',
            `BYOS ${client} did not produce a verified successful answer event (status=${parsed.resultStatus}, runId=${runId})`,
            503,
            { runId, auditEventId, terminalStatus: 'failed' },
          );
        }
        cliReplyText = parsed.text;
        inputTokens = parsed.inputTokens;
        outputTokens = parsed.outputTokens;
        reportedModelId = parsed.reportedModelId;
      } else if (byosCfg.syncTransport) {
        const startedAt = Date.now();
        const cliRes = byosCfg.syncTransport({
          client,
          content: input.content,
          cwd: workDir,
          env,
        });
        durationMs = Date.now() - startedAt;
        exitCode = cliRes.exitCode;
        if (cliRes.exitCode !== 0) {
          const auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs,
            exitCode: cliRes.exitCode,
            sandboxProfileName: 'seatbelt_g01',
            sandboxProfileDigest: null,
          });
          throw new ConversationDomainError(
            'BYOS_EXECUTION_FAILED',
            `BYOS ${client} execution exited non-zero (exitCode=${cliRes.exitCode}, runId=${runId})`,
            503,
            { runId, auditEventId, terminalStatus: 'failed' },
          );
        }
        cliReplyText = cliRes.stdout;
        input.onOutputDelta?.(cliReplyText);
        const sandboxRes = await runInOsSandbox({
          runId: runId!,
          executionId,
          recoveryId,
          tenantId: thread.tenantId,
          executionMode: 'byos_internal_self_use',
          policyEpoch,
          controlEpoch,
          task: {
            kind: 'echo',
            message: JSON.stringify({
              mode: 'byos_internal_self_use',
              client,
              stdoutDigest: sha256Hex(cliReplyText),
            }),
          },
        });
        sandboxMechanism = sandboxRes.sandboxProfile.mechanism;
        sandboxProfileName = 'seatbelt_g01';
        sandboxProfileDigest =
          sandboxRes.sandboxProfile.platform === 'darwin'
            ? sandboxRes.sandboxProfile.seatbeltProfileDigest
            : null;
        lowPrivUserActive = sandboxRes.lowPrivUserActive;
      }

      const modelDisplayMode:
        | 'explicit_flag'
        | 'provider_reported'
        | 'client_default' = reportedModelId
        ? 'provider_reported'
        : explicitModelFlag
          ? 'explicit_flag'
          : 'client_default';

      // P1-1 + P0-A + D06: NEVER set terminalAuditRecorded=true before COMMIT resolves!
      // If commitTurnResultAsync rolls back due to revocation/abort before COMMIT, record a
      // committed turn_revoked/turn_aborted terminal audit in a fresh transaction and rethrow 409.
      try {
        const committed = await this.commitTurnResultAsync({
          thread,
          frozen,
          content: input.content,
          assistantReplyText: cliReplyText,
          runId,
          operationId,
          zeroCall: false,
          policyEpoch,
          controlEpoch,
          now,
          cliProvider: client,
          requestedModelId: frozen.selectedModelId,
          reportedModelId,
          modelDisplayMode,
          durationMs,
          exitCode,
          terminalStatus: 'completed',
          inputTokens,
          outputTokens,
          tokenUsageSource:
            inputTokens !== null && outputTokens !== null
              ? 'provider_reported'
              : 'not_reported',
          sandboxMechanism,
          sandboxProfileName,
          sandboxProfileDigest,
          sandboxCompatFlags,
          lowPrivUserActive,
          boundRevocationCheckSync: checkRevocationSync,
          abortSignal: input.abortSignal,
          sessionId: input.sessionId ?? null,
          stageOnly: input.stageOnly,
          stagedAuditEvents,
        });
        terminalAuditRecorded = true;
        return committed;
      } catch (commitErr) {
        if (
          commitErr instanceof ConversationDomainError &&
          (commitErr.code === 'CONTROL_EPOCH_REVOKED' ||
            commitErr.code === 'TURN_ABORTED')
        ) {
          // P1-1: If COMMIT already flushed WAL before cancellation arrived, NEVER write a second
          // contradictory `turn_revoked` row for the same runId (zero dual-terminals)!
          if (commitErr.terminalStatus === 'completed') {
            terminalAuditRecorded = true;
            throw commitErr;
          }
          const isRev = commitErr.code === 'CONTROL_EPOCH_REVOKED';
          let terminalAuditId: string | null = null;
          try {
            terminalAuditId = await recordByosTerminalFailureAsync({
              action: isRev ? 'turn_revoked' : 'turn_aborted',
              terminalStatus: isRev ? 'revoked' : 'aborted',
              durationMs: Date.now() - attemptStartedAt,
              exitCode,
              sandboxProfileName,
              sandboxProfileDigest,
            });
          } catch {
            // P2-1: Revocation/abort audit persistence failure MUST NOT fall through to outer
            // catch and be rewritten as `turn_failed`! Preserve original revocation/abort reason.
            terminalAuditRecorded = true;
            terminalAuditId = null;
          }
          throw new ConversationDomainError(
            commitErr.code,
            commitErr.message,
            commitErr.status,
            {
              runId,
              auditEventId: terminalAuditId,
              terminalStatus: isRev ? 'revoked' : 'aborted',
            },
          );
        }
        throw commitErr;
      }
    } catch (unexpectedErr) {
      // P1-10 + D06 + P1-2 + P2-1: Never fabricate an unpersisted audit event or rewrite revocation/abort into turn_failed!
      if (
        unexpectedErr instanceof ConversationDomainError &&
        (unexpectedErr.code === 'AUDIT_PERSISTENCE_FAILED' ||
          unexpectedErr.code === 'AUDIT_PERSISTENCE_UNAVAILABLE' ||
          unexpectedErr.code === 'CONTROL_EPOCH_REVOKED' ||
          unexpectedErr.code === 'TURN_ABORTED' ||
          unexpectedErr.code === 'PRE_EXECUTION_LOCK_LOST')
      ) {
        throw unexpectedErr;
      }
      if (!terminalAuditRecorded) {
        let auditEventId: string | null = null;
        try {
          auditEventId = await recordByosTerminalFailureAsync({
            action: 'turn_failed',
            terminalStatus: 'failed',
            durationMs: Date.now() - attemptStartedAt,
            exitCode: null,
            sandboxProfileName,
            sandboxProfileDigest,
          });
        } catch {
          // If audit persistence itself failed, omit unpersisted auditEventId
          auditEventId = null;
        }
        if (unexpectedErr instanceof ConversationDomainError) {
          throw unexpectedErr;
        }
        throw new ConversationDomainError(
          'BYOS_EXECUTION_FAILED',
          `BYOS ${client} execution setup failed (runId=${runId})`,
          503,
          { runId, auditEventId, terminalStatus: 'failed' },
        );
      }
      throw unexpectedErr;
    } finally {
      if (workDir) {
        cleanupIsolatedByosWorkspace(workDir);
      }
    }
    } finally {
      this.inFlightByConversation.delete(thread.conversationId);
    }
  }

  private consumeValidatedToolAndRunSandboxSync(params: {
    thread: ConversationThread;
    validated: ValidatedRawCaptureResult;
    runId: string;
    operationId: string;
    policyEpoch: number;
    controlEpoch: number;
  }): {
    ticketId: string | null;
    assistantText: string;
    sandboxMechanism: string;
    sandboxProfileDigest: string | null;
    lowPrivUserActive: boolean;
  } {
    const targetResourceId = params.thread.opportunityId ?? params.thread.projectId;
    const checkRevocationSync = this.getRevocationChecker();
    const primaryCall = params.validated.toolCalls[0];
    let consumedTicketId: string | null = null;

    if (primaryCall) {
      const ticket = this.ticketGuard.issueTicket({
        tenantId: params.thread.tenantId,
        runId: params.runId,
        callId: primaryCall.callId,
        operationId: params.operationId,
        toolName: primaryCall.toolName,
        targetResourceId,
        evidenceVersion: params.thread.version,
        purpose: 'opportunity_verify_03',
        destination: 'internal_workspace_only',
        policyEpoch: params.policyEpoch,
        controlEpoch: params.controlEpoch,
        approvalRef: `appr_${params.thread.conversationId}`,
        rawCapture: params.validated.rawCapture,
      });
      const consumed = this.ticketGuard.consumeTicket({
        ticketId: ticket.ticketId,
        runId: params.runId,
        callId: primaryCall.callId,
        operationId: params.operationId,
        toolName: primaryCall.toolName,
        targetResourceId,
        args: primaryCall.parsedArgs,
        checkRevocationSync,
      });
      consumedTicketId = consumed.ticket.ticketId;
    }

    const sandboxProof = runInOsSandboxSync({
      runId: params.runId,
      payload: {
        channel: params.thread.executionMode,
        toolName: primaryCall?.toolName ?? 'none',
        canonicalArgsSha256: params.validated.rawCapture.canonicalArgsSha256,
      },
    });

    return {
      ticketId: consumedTicketId,
      assistantText: `[${params.thread.executionMode} · verified raw-capture+sandbox] tool=${primaryCall?.toolName ?? 'none'} digest=${params.validated.rawCapture.canonicalArgsSha256.slice(0, 16)}`,
      sandboxMechanism: sandboxProof.sandboxProfile.mechanism,
      sandboxProfileDigest:
        sandboxProof.sandboxProfile.platform === 'darwin'
          ? sandboxProof.sandboxProfile.seatbeltProfileDigest
          : null,
      lowPrivUserActive: sandboxProof.lowPrivUserActive,
    };
  }

  private commitTurnResult(params: {
    thread: ConversationThread;
    frozen?: Readonly<{
      expectedVersion: number;
      executionMode: ExecutionMode;
      byosClient: ByosClientKind | null;
      selectedModelId: string;
      modePolicy: ExecutionModePolicy;
      policyEpoch: number;
      controlEpoch: number;
    }>;
    content: string;
    assistantReplyText: string;
    runId: string | null;
    operationId?: string | null;
    zeroCall: boolean;
    modelCallsExecuted?: number;
    policyEpoch: number;
    controlEpoch: number;
    now: string;
    cliProvider?: ByosClientKind | null;
    requestedModelId?: string | null;
    reportedModelId?: string | null;
    modelDisplayMode?: 'explicit_flag' | 'provider_reported' | 'client_default';
    durationMs?: number | null;
    exitCode?: number | null;
    terminalStatus?: ByosTerminalStatus;
    inputTokens?: number | null;
    outputTokens?: number | null;
    tokenUsageSource?: 'provider_reported' | 'not_reported';
    rawCaptureSha256?: string | null;
    canonicalArgsSha256?: string | null;
    ticketId?: string | null;
    consumedTicketIds?: string[]; executedToolNames?: string[]; toolLoopSteps?: number; stepRawCaptureSha256s?: string[];
    sandboxMechanism?: string | null;
    sandboxProfileName?: string | null;
    sandboxProfileDigest?: string | null;
    sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
    lowPrivUserActive?: boolean;
  }): AppendTurnResult {
    const built = this.prepareTurnCommit(params);
    const { thread, auditEvent, userMessage, assistantMessage, receipt, now, zeroCall } = built;
    thread.policyEpoch = params.policyEpoch;
    thread.controlEpoch = params.controlEpoch;
    if (!zeroCall) thread.modelCallCount += receipt.modelCallsExecuted;
    thread.messages.push(userMessage, assistantMessage);
    this.recordAuditEvent(thread, auditEvent);
    thread.version += 1;
    thread.updatedAt = now;
    return {
      thread: structuredClone(thread),
      userMessage,
      assistantMessage,
      receipt,
      auditEvent,
    };
  }

  /**
   * P0-A + P1-10 + D06: Async commit that re-checks revocation/abort BEFORE AND IMMEDIATELY AFTER
   * awaiting durable audit persistence BEFORE mutating thread messages/version!
   * If revoked/access-lost/aborted during the audit wait, zero messages are committed and thread.version stays unchanged.
   */
  private async commitTurnResultAsync(
    params: Parameters<ConversationService['commitTurnResult']>[0] & {
      boundRevocationCheckSync?: SyncRevocationChecker;
      abortSignal?: AbortSignal;
      sessionId?: string | null;
      stageOnly?: boolean;
      stagedAuditEvents?: ConversationAuditEvent[];
    },
  ): Promise<AppendTurnResult> {
    if (params.abortSignal?.aborted) {
      throw new ConversationDomainError(
        'TURN_ABORTED',
        'Turn aborted prior to commit',
        409,
        { runId: params.runId, terminalStatus: 'aborted' },
      );
    }
    if (params.boundRevocationCheckSync) {
      this.assertNotRevokedForTurn(params.boundRevocationCheckSync);
    }

    const built = this.prepareTurnCommit(params);
    const { thread, auditEvent, userMessage, assistantMessage, receipt, now, zeroCall } = built;

    const assertCommitStillValid = () => {
      if (params.abortSignal?.aborted) {
        throw new ConversationDomainError(
          'TURN_ABORTED',
          'Turn aborted while awaiting commit audit persistence',
          409,
          { runId: params.runId, terminalStatus: 'aborted' },
        );
      }
      if (params.boundRevocationCheckSync) {
        this.assertNotRevokedForTurn(params.boundRevocationCheckSync);
      }
      if (params.frozen && thread.version !== params.frozen.expectedVersion) {
        throw new ConversationDomainError(
          'CONVERSATION_VERSION_CONFLICT',
          `Conversation version changed during commit audit wait (expected v${params.frozen.expectedVersion}, actual v${thread.version})`,
          409,
          { runId: params.runId, terminalStatus: 'failed' },
        );
      }
    };

    // P1-1 + P0-A: Persist inside transactional beforeCommitSync + mid-COMMIT cancellation gate.
    // Track whether PG COMMIT actually flushed to WAL so post-COMMIT checks NEVER emit a second
    // contradictory `turn_revoked` terminal for the same runId while still blocking body disclosure!
    let completedAuditCommitted = false;
    await this.recordAuditEventAsync(thread, auditEvent, false, {
      beforeCommitSync: assertCommitStillValid,
      onCommitted: () => {
        completedAuditCommitted = true;
      },
      opportunityId: thread.opportunityId,
      sessionId: params.sessionId ?? null,
    });
    try {
      assertCommitStillValid();
    } catch (postCommitErr) {
      if (
        completedAuditCommitted &&
        postCommitErr instanceof ConversationDomainError &&
        (postCommitErr.code === 'CONTROL_EPOCH_REVOKED' ||
          postCommitErr.code === 'TURN_ABORTED')
      ) {
        throw new ConversationDomainError(
          postCommitErr.code,
          postCommitErr.message,
          postCommitErr.status,
          {
            runId: params.runId,
            auditEventId: auditEvent.auditEventId,
            terminalStatus: 'completed',
          },
        );
      }
      throw postCommitErr;
    }

    const targetThread = params.stageOnly ? structuredClone(thread) : thread;
    if (params.stageOnly && params.stagedAuditEvents && params.stagedAuditEvents.length > 0) {
      const existingIds = new Set(targetThread.auditEvents.map((e) => e.auditEventId));
      for (const ev of params.stagedAuditEvents) {
        if (!existingIds.has(ev.auditEventId)) {
          targetThread.auditEvents.push(ev);
          existingIds.add(ev.auditEventId);
        }
      }
    }
    targetThread.auditEvents.push(auditEvent);
    targetThread.policyEpoch = params.policyEpoch;
    targetThread.controlEpoch = params.controlEpoch;
    if (!zeroCall) targetThread.modelCallCount += receipt.modelCallsExecuted;
    targetThread.messages.push(userMessage, assistantMessage);
    targetThread.version += 1;
    targetThread.updatedAt = now;

    return {
      thread: structuredClone(targetThread),
      userMessage,
      assistantMessage,
      receipt,
      auditEvent,
    };
  }

  private prepareTurnCommit(params: {
    thread: ConversationThread;
    frozen?: {
      expectedVersion: number;
      executionMode: ExecutionMode;
      byosClient: ByosClientKind | null;
      selectedModelId: string;
      modePolicy: ExecutionModePolicy;
      policyEpoch: number;
      controlEpoch: number;
    };
    content: string;
    assistantReplyText: string;
    runId: string | null;
    operationId?: string | null;
    zeroCall: boolean;
    modelCallsExecuted?: number;
    policyEpoch: number;
    controlEpoch: number;
    now: string;
    cliProvider?: ByosClientKind | null;
    requestedModelId?: string | null;
    reportedModelId?: string | null;
    modelDisplayMode?: 'explicit_flag' | 'provider_reported' | 'client_default';
    durationMs?: number | null;
    exitCode?: number | null;
    terminalStatus?: ByosTerminalStatus;
    inputTokens?: number | null;
    outputTokens?: number | null;
    tokenUsageSource?: 'provider_reported' | 'not_reported';
    rawCaptureSha256?: string | null;
    canonicalArgsSha256?: string | null;
    ticketId?: string | null;
    consumedTicketIds?: string[]; executedToolNames?: string[]; toolLoopSteps?: number; stepRawCaptureSha256s?: string[];
    sandboxMechanism?: string | null;
    sandboxProfileName?: string | null;
    sandboxProfileDigest?: string | null;
    sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
    lowPrivUserActive?: boolean;
  }) {
    const { thread, zeroCall, policyEpoch, controlEpoch, now } = params;

    // P0-2: Version CAS & frozen snapshot enforcement — NEVER let concurrent mutations alter receipt/audit!
    if (params.frozen && thread.version !== params.frozen.expectedVersion) {
      throw new ConversationDomainError(
        'CONVERSATION_VERSION_CONFLICT',
        `Conversation version changed during turn execution (expected v${params.frozen.expectedVersion}, actual v${thread.version})`,
        409,
      );
    }

    const effectiveMode = params.frozen?.executionMode ?? thread.executionMode;
    const effectiveByosClient =
      params.frozen !== undefined ? params.frozen.byosClient : thread.byosClient;
    const effectiveSelectedModelId =
      params.frozen?.selectedModelId ?? thread.selectedModelId;
    const effectiveModePolicy = params.frozen?.modePolicy ?? thread.modePolicy;

    // Hard BYOS policy invariant check before commit
    if (
      params.cliProvider &&
      (effectiveMode !== 'byos_internal_self_use' ||
        effectiveModePolicy.externalCustomerDeliveryBlocked !== true ||
        effectiveModePolicy.retryInterceptionSupported !== false)
    ) {
      throw new ConversationDomainError(
        'BYOS_POLICY_INVARIANT_MISMATCH',
        'Refusing to commit BYOS CLI output under non-BYOS delivery policy',
        409,
      );
    }

    const modelCallsExecuted = params.modelCallsExecuted ?? (zeroCall ? 0 : 1);
    const isByos = effectiveMode === 'byos_internal_self_use';
    const turnId = makeShortId('turn');
    const resolvedCliProvider =
      params.cliProvider ?? (isByos ? effectiveByosClient : null);

    const receipt: ConversationTurnReceipt = {
      turnId,
      conversationId: thread.conversationId,
      runId: params.runId,
      operationId: params.operationId ?? null,
      executionMode: effectiveMode,
      byosClient: effectiveByosClient,
      cliProvider: resolvedCliProvider,
      selectedModelId: effectiveSelectedModelId,
      requestedModelId: params.requestedModelId ?? effectiveSelectedModelId,
      reportedModelId: params.reportedModelId ?? null,
      modelDisplayMode:
        params.modelDisplayMode ??
        (isByos ? 'client_default' : 'explicit_flag'),
      preSelectZeroCall: zeroCall,
      modelCallsExecuted,
      internalSelfUseNotice: isByos ? INTERNAL_SELF_USE_NOTICE : null,
      retryInterceptionGuaranteed: !isByos,
      retryInterceptionSupported: effectiveModePolicy.retryInterceptionSupported,
      rawProviderCaptureRequired: effectiveModePolicy.rawProviderCaptureRequired,
      externalCustomerDeliveryBlocked:
        effectiveModePolicy.externalCustomerDeliveryBlocked,
      policyEpoch,
      controlEpoch,
      recordedAt: now,
      durationMs: params.durationMs ?? null,
      exitCode: params.exitCode ?? null,
      terminalStatus: params.terminalStatus ?? 'completed',
      inputTokens: params.inputTokens ?? null,
      outputTokens: params.outputTokens ?? null,
      tokenUsageSource:
        params.tokenUsageSource ??
        (params.inputTokens !== null &&
        params.inputTokens !== undefined &&
        params.outputTokens !== null &&
        params.outputTokens !== undefined
          ? 'provider_reported'
          : 'not_reported'),
      rawCaptureSha256: params.rawCaptureSha256 ?? null,
      canonicalArgsSha256: params.canonicalArgsSha256 ?? null,
      ticketId: params.ticketId ?? null,
      ...(params.consumedTicketIds !== undefined ? { consumedTicketIds: params.consumedTicketIds, executedToolNames: params.executedToolNames, toolLoopSteps: params.toolLoopSteps, stepRawCaptureSha256s: params.stepRawCaptureSha256s } : {}),
      sandboxMechanism: params.sandboxMechanism ?? null,
      sandboxProfileName: params.sandboxProfileName ?? null,
      sandboxProfileDigest: params.sandboxProfileDigest ?? null,
      sandboxCompatFlags: params.sandboxCompatFlags ?? [],
      lowPrivUserActive: params.lowPrivUserActive ?? false,
    };

    const auditEvent = this.buildAuditEvent({
      conversationId: thread.conversationId,
      tenantId: thread.tenantId,
      actorId: thread.actorId,
      executionMode: effectiveMode,
      byosClient: effectiveByosClient,
      selectedModelId: effectiveSelectedModelId,
      modePolicy: effectiveModePolicy,
      policyEpoch,
      controlEpoch,
      action: zeroCall ? 'explain_existing_zero_call' : 'turn_executed',
      modelCallsExecuted,
      upstreamInvocationStarted: !zeroCall,
      businessCommitted: true,
      ticketId: params.ticketId ?? null,
      recordedAt: now,
      runId: params.runId,
      operationId: params.operationId ?? makeShortId('op_turn'),
      terminalStatus: params.terminalStatus ?? 'completed',
      cliProvider: resolvedCliProvider,
      requestedModelId: params.requestedModelId ?? effectiveSelectedModelId,
      reportedModelId: params.reportedModelId ?? null,
      sandboxProfileName: params.sandboxProfileName ?? null,
      sandboxProfileDigest: params.sandboxProfileDigest ?? null,
      sandboxCompatFlags: params.sandboxCompatFlags ?? [],
      lowPrivUserActive: params.lowPrivUserActive ?? false,
      durationMs: params.durationMs ?? null,
      exitCode: params.exitCode ?? null,
    });

    const userMessage: ConversationMessage = {
      messageId: makeShortId('msg'),
      role: 'user',
      content: params.content,
      createdAt: now,
      receipt: null,
    };

    const assistantMessage: ConversationMessage = {
      messageId: makeShortId('msg'),
      role: 'assistant',
      content: params.assistantReplyText,
      createdAt: now,
      receipt,
    };

    return {
      thread,
      zeroCall,
      now,
      receipt,
      auditEvent,
      userMessage,
      assistantMessage,
    };
  }

  /**
   * R0 Pre-Frozen Dual-Target Handoff:
   * Atomically creates distinct handoffIds per target, persists frozen R0 fields
   * (`sourceId`, `targetIds`, `handoffEpoch`, `selectionDigest`, `receiptStatus`),
   * and registers canonical source mirror without duplicating count.
   */
  createHandoffR0(rawInput: HandoffCreate): HandoffR0Record {
    const input = HandoffCreateSchema.parse(rawInput);
    if (this.handoffGroups.has(input.handoffGroupId)) {
      throw new ConversationDomainError(
        'HANDOFF_GROUP_EXISTS',
        `Handoff group "${input.handoffGroupId}" already exists`,
      );
    }

    const handoffIdsByTarget: Record<string, string> = {};
    const receipts: HandoffReceipt[] = [];

    for (const target of input.targets) {
      const handoffId = `hof_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      handoffIdsByTarget[target.targetThreadId] = handoffId;
      this.handoffIdToGroupId.set(handoffId, input.handoffGroupId);

      const receipt = HandoffReceiptSchema.parse({
        receiptId: makeShortId('rcpt'),
        handoffId,
        targetThreadId: target.targetThreadId,
        deliveryStatus:
          target.targetKind === 'in_product_thread' ? 'dispatched' : 'draft_only',
        sourceVersionAtDispatch: input.sourceVersion,
        observedAt: input.createdAt,
      });
      receipts.push(receipt);
    }

    const primaryMirror = SourceMirrorRecordSchema.parse({
      mirrorId: makeShortId('mir'),
      tenantId: input.tenantId,
      canonicalSourceId: input.sourceThreadId,
      sourceSystem: 'opcorbit_native',
      officialReceiptId: receipts[0]?.receiptId ?? null,
      dedupeKey: `${input.tenantId}:${input.workItemId}:${input.sourceThreadId}:v${input.sourceVersion}`,
      requestCountVerified: 0,
      costCentsVerified: 0,
      costStatus: 'verified',
      capturedAt: input.createdAt,
    });

    const record: HandoffR0Record = {
      handoffGroupId: input.handoffGroupId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      workItemId: input.workItemId,
      sourceId: input.sourceThreadId,
      sourceThreadId: input.sourceThreadId,
      targetIds: input.targets.map((t) => t.targetThreadId),
      handoffEpoch: input.policyEpoch,
      policyEpoch: input.policyEpoch,
      sourceVersion: input.sourceVersion,
      approvalVersion: input.approvalVersion,
      selectionDigest: input.sharedExcerptDigest,
      sharedExcerptDigest: input.sharedExcerptDigest,
      receiptStatus: receipts.every((r) => r.deliveryStatus === 'dispatched')
        ? 'dispatched'
        : 'draft_only',
      requestedByActorId: input.requestedByActorId,
      targets: input.targets.map((t) => ({
        ...t,
        requiredReturnFields: [...t.requiredReturnFields],
      })),
      handoffIdsByTarget,
      receipts,
      returns: [],
      sourceMirrors: [primaryMirror],
      canonicalSourceCount: 1,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    };

    this.handoffGroups.set(input.handoffGroupId, record);
    return structuredClone(record);
  }

  /**
   * Records a handoff return/reply and enforces frozen sourceVersion gating:
   * stale returns (returnedForSourceVersion !== currentSourceVersion) CANNOT unlock the gate.
   */
  recordHandoffReply(input: RecordHandoffReplyInput): {
    record: HandoffR0Record;
    handoffReturn: HandoffReturn;
  } {
    const groupId = this.handoffIdToGroupId.get(input.handoffId);
    if (!groupId) {
      throw new ConversationDomainError(
        'HANDOFF_NOT_FOUND',
        `Handoff not found: ${input.handoffId}`,
      );
    }
    const record = this.handoffGroups.get(groupId);
    if (!record || record.tenantId !== input.tenantId) {
      throw new ConversationDomainError(
        'HANDOFF_NOT_FOUND',
        `Handoff not found: ${input.handoffId}`,
      );
    }

    const receipt = record.receipts.find((r) => r.handoffId === input.handoffId);
    if (!receipt || receipt.targetThreadId !== input.targetThreadId) {
      throw new ConversationDomainError(
        'HANDOFF_TARGET_MISMATCH',
        `Target thread "${input.targetThreadId}" does not match handoff "${input.handoffId}"`,
      );
    }

    const now = input.now ?? new Date().toISOString();
    const versionMatches = input.returnedForSourceVersion === record.sourceVersion;

    const handoffReturn = HandoffReturnSchema.parse({
      returnId: makeShortId('ret'),
      handoffId: input.handoffId,
      gateId: input.gateId,
      targetThreadId: input.targetThreadId,
      returnedForSourceVersion: input.returnedForSourceVersion,
      currentSourceVersion: record.sourceVersion,
      returnPayloadDigest: input.returnPayloadDigest,
      returnLocation: input.returnLocation,
      unlocksGate: versionMatches,
      acceptedByActorId: versionMatches ? input.acceptedByActorId : null,
      returnedAt: now,
    });

    receipt.deliveryStatus = versionMatches
      ? 'acknowledged'
      : 'superseded_by_version_change';
    receipt.observedAt = now;

    record.returns.push(handoffReturn);
    record.receiptStatus = this.deriveAggregateReceiptStatus(record.receipts);
    record.updatedAt = now;

    return {
      record: structuredClone(record),
      handoffReturn,
    };
  }

  /**
   * Registers an additional external mirror for the same canonical source without
   * duplicating canonical work-item count (always 1 canonical source per handoff group).
   */
  registerSourceMirror(input: RegisterSourceMirrorInput): HandoffR0Record {
    const record = this.handoffGroups.get(input.handoffGroupId);
    if (!record || record.tenantId !== input.tenantId) {
      throw new ConversationDomainError(
        'HANDOFF_NOT_FOUND',
        `Handoff group not found: ${input.handoffGroupId}`,
      );
    }

    const existing = record.sourceMirrors.find((m) => m.dedupeKey === input.dedupeKey);
    if (existing) {
      return structuredClone(record);
    }

    const now = input.now ?? new Date().toISOString();
    const mirror = SourceMirrorRecordSchema.parse({
      mirrorId: makeShortId('mir'),
      tenantId: input.tenantId,
      canonicalSourceId: record.sourceThreadId,
      sourceSystem: input.sourceSystem,
      officialReceiptId: input.officialReceiptId ?? record.receipts[0]?.receiptId ?? null,
      dedupeKey: input.dedupeKey,
      requestCountVerified: input.requestCountVerified ?? null,
      costCentsVerified: input.costCentsVerified ?? null,
      costStatus:
        input.costCentsVerified !== undefined && input.costCentsVerified !== null
          ? 'verified'
          : 'unknown',
      capturedAt: now,
    });

    record.sourceMirrors.push(mirror);
    record.canonicalSourceCount = 1;
    record.updatedAt = now;
    return structuredClone(record);
  }

  getHandoffReceipt(
    tenantId: string,
    handoffGroupIdOrHandoffId: string,
  ): HandoffR0Record | null {
    const groupId =
      this.handoffGroups.has(handoffGroupIdOrHandoffId)
        ? handoffGroupIdOrHandoffId
        : this.handoffIdToGroupId.get(handoffGroupIdOrHandoffId);
    if (!groupId) return null;
    const record = this.handoffGroups.get(groupId);
    if (!record || record.tenantId !== tenantId) return null;
    return structuredClone(record);
  }

  listHandoffsForWorkItem(tenantId: string, workItemId: string): HandoffR0Record[] {
    const items: HandoffR0Record[] = [];
    for (const record of this.handoffGroups.values()) {
      if (record.tenantId === tenantId && record.workItemId === workItemId) {
        items.push(structuredClone(record));
      }
    }
    return items.sort((a, b) => a.handoffGroupId.localeCompare(b.handoffGroupId));
  }

  supersedeHandoffsForWorkItem(
    tenantId: string,
    workItemId: string,
    newSourceVersion: number,
    now?: string,
  ): number {
    const timestamp = now ?? new Date().toISOString();
    let updated = 0;
    for (const record of this.handoffGroups.values()) {
      if (record.tenantId !== tenantId || record.workItemId !== workItemId) continue;
      if (record.sourceVersion < newSourceVersion) {
        record.sourceVersion = newSourceVersion;
        for (const receipt of record.receipts) {
          if (receipt.sourceVersionAtDispatch < newSourceVersion) {
            receipt.deliveryStatus = 'superseded_by_version_change';
            receipt.observedAt = timestamp;
          }
        }
        record.receiptStatus = this.deriveAggregateReceiptStatus(record.receipts);
        record.updatedAt = timestamp;
        updated += 1;
      }
    }
    return updated;
  }

  private deriveAggregateReceiptStatus(
    receipts: HandoffReceipt[],
  ): HandoffReceipt['deliveryStatus'] {
    if (receipts.some((r) => r.deliveryStatus === 'superseded_by_version_change')) {
      return 'superseded_by_version_change';
    }
    if (receipts.every((r) => r.deliveryStatus === 'acknowledged')) {
      return 'acknowledged';
    }
    if (receipts.some((r) => r.deliveryStatus === 'unknown_pending_recheck')) {
      return 'unknown_pending_recheck';
    }
    if (receipts.some((r) => r.deliveryStatus === 'delivered')) {
      return 'delivered';
    }
    if (receipts.some((r) => r.deliveryStatus === 'dispatched')) {
      return 'dispatched';
    }
    return 'draft_only';
  }

  private buildAuditEvent(params: {
    conversationId: string;
    tenantId: string;
    actorId: string;
    executionMode: ExecutionMode;
    byosClient?: ByosClientKind | null;
    selectedModelId?: string | null;
    modePolicy: ExecutionModePolicy;
    policyEpoch: number;
    controlEpoch: number;
    action: ConversationAuditEvent['action'];
    modelCallsExecuted: number;
    recordedAt: string;
    runId?: string | null;
    operationId?: string | null;
    terminalStatus?: ByosTerminalStatus | 'attempted';
    cliProvider?: ByosClientKind | null;
    requestedModelId?: string | null;
    reportedModelId?: string | null;
    sandboxProfileName?: string | null;
    sandboxProfileDigest?: string | null;
    sandboxCompatFlags?: readonly OfficialCliSandboxCompatFlag[];
    lowPrivUserActive?: boolean;
    durationMs?: number | null;
    exitCode?: number | null;
    upstreamInvocationStarted?: boolean;
    businessCommitted?: boolean | null;
    ticketId?: string | null;
  }): ConversationAuditEvent {
    const base = ExecutionAuditMetadataSchema.parse({
      auditEventId: makeShortId('aud'),
      tenantId: params.tenantId,
      actorId: params.actorId,
      executionMode: params.executionMode,
      internalSelfUseNotice: params.modePolicy.internalSelfUseNotice,
      retryInterceptionSupported: params.modePolicy.retryInterceptionSupported,
      externalCustomerDeliveryBlocked:
        params.modePolicy.externalCustomerDeliveryBlocked,
      policyEpoch: params.policyEpoch,
      controlEpoch: params.controlEpoch,
      recordedAt: params.recordedAt,
    });

    return {
      ...base,
      conversationId: params.conversationId,
      action: params.action,
      retryInterceptionGuaranteed: base.retryInterceptionSupported,
      modelCallsExecuted: params.modelCallsExecuted,
      runId: params.runId ?? null,
      operationId: params.operationId ?? null,
      terminalStatus: params.terminalStatus,
      cliProvider: params.cliProvider ?? null,
      byosClient: params.byosClient ?? null,
      selectedModelId: params.selectedModelId ?? null,
      requestedModelId: params.requestedModelId ?? null,
      reportedModelId: params.reportedModelId ?? null,
      sandboxProfileName: params.sandboxProfileName ?? null,
      sandboxProfileDigest: params.sandboxProfileDigest ?? null,
      sandboxCompatFlags: params.sandboxCompatFlags ?? [],
      lowPrivUserActive: params.lowPrivUserActive ?? false,
      durationMs: params.durationMs ?? null,
      exitCode: params.exitCode ?? null,
      upstreamInvocationStarted: params.upstreamInvocationStarted ?? false,
      businessCommitted: params.businessCommitted ?? null,
      ticketId: params.ticketId ?? null,
    };
  }
}
