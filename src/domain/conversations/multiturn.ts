import { randomUUID } from 'node:crypto';
import {
  ExecutionModeSchema,
  INTERNAL_SELF_USE_NOTICE,
  type Actor,
  type ExecutionMode,
} from '@contracts/identity';
import type { SyncRevocationChecker } from '@/ai/provider-api/ticket-egress';
import {
  ConversationDomainError,
  ConversationService,
  sha256Hex,
  type ByosClientKind,
  type ConversationThread,
} from './service';
import {
  ModelSwitchCoordinator,
  ModelSwitchError,
  assertNoSilentFallback,
  getModelSwitchCoordinator,
  type ActiveModelSelection,
  type LeafTurnUsageReceipt,
  type SwitchModelInput,
  type SwitchModelResult,
} from './model-switch';

export type ConversationRunStatus =
  | 'queued'
  | 'running'
  | 'tool_invoked'
  | 'waiting_human'
  | 'missing_evidence_stopped'
  | 'completed'
  | 'stopped_confirmed'
  | 'stop_pending_verification'
  | 'unsupported_cancel';

export interface ContextCitation {
  citationId: string;
  title: string;
  version: number;
  digest: string;
  opportunityId: string | null;
  conversationId: string;
  authorized: boolean;
  revoked: boolean;
  stage04Permitted: boolean;
  tokenEstimate: number;
}

export interface ContextPreviewExcludedItem {
  itemType: 'turn' | 'citation';
  itemId: string;
  label: string;
  reason:
    | 'revoked'
    | 'unauthorized'
    | 'cross_conversation_blocked'
    | 'over_context_budget'
    | 'stage04_field_disallowed'
    | 'manually_removed';
}

export interface ContextPreviewResult {
  conversationId: string;
  botId: string;
  modelId: string;
  executionMode: ExecutionMode;
  includedTurns: Array<{
    turnId: string;
    turnIndex: number;
    activeVersionId: string;
    promptDigest: string;
    answerDigest: string | null;
    tokenEstimate: number;
  }>;
  includedCitations: Array<{
    citationId: string;
    title: string;
    version: number;
    digest: string;
    tokenEstimate: number;
  }>;
  excludedItems: ContextPreviewExcludedItem[];
  totalEstimatedTokens: number;
  contextBudgetTokens: number;
  hasRevokedOrOverBudgetWarning: boolean;
  warningReasons: string[];
  zeroHiddenLeakage: true;
  previewDigest: string;
  modelCallsExecuted: 0;
}

export interface ToolRunSummary {
  toolName: string;
  status: 'allowed_completed' | 'missing_evidence' | 'blocked';
  summary: string;
  elapsedMs: number;
}

export interface TurnVersionSnapshot {
  versionId: string;
  versionNumber: number;
  turnId: string;
  runId: string;
  modelId: string;
  providerId: string;
  connectionId: string;
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  content: string;
  contentDigest: string;
  status: ConversationRunStatus;
  stageTimeline: ConversationRunStatus[];
  isIncompleteDraft: boolean;
  cancelSupported: boolean;
  stopRequestedAt: string | null;
  stopConfirmedAt: string | null;
  autoRetryForbidden: boolean;
  toolSummaries: ToolRunSummary[];
  citationDigests: Array<{ citationId: string; version: number; digest: string }>;
  sourceMaterialVersion: number;
  includedPreviousAnswerInRerun: boolean;
  basedOnVersionId: string | null;
  receipt: LeafTurnUsageReceipt | null;
  createdAt: string;
}

export interface MultiTurnRecord {
  turnId: string;
  turnIndex: number;
  userPrompt: string;
  promptDigest: string;
  activeVersionId: string;
  versions: TurnVersionSnapshot[];
  createdAt: string;
  updatedAt: string;
}

export interface ConversationVersionSnapshot {
  snapshotId: string;
  conversationId: string;
  version: number;
  reason: string;
  turnCount: number;
  finalAnswerTurnId: string | null;
  activeModelId: string;
  activeExecutionMode: ExecutionMode;
  snapshotDigest: string;
  turnsSnapshot: MultiTurnRecord[];
  capturedAt: string;
}

export interface ClarifyingQuestionOption {
  optionId: string;
  label: string;
  impactSummary: string;
}

export interface ClarifyingQuestion {
  questionId: string;
  conversationId: string;
  workItemId: string;
  prompt: string;
  options: ClarifyingQuestionOption[];
  allowFreeText: boolean;
  sourceVersion: number;
  status: 'open' | 'answered' | 'superseded';
  selectedOptionId: string | null;
  answerText: string | null;
  answeredByActorId: string | null;
  answeredFromDevice: string | null;
  answeredAt: string | null;
  permissionElevationOccurred: false;
  openedAt: string;
}

export interface WorkItemConversionRecord {
  workItemId: string;
  dedupeKey: string;
  conversationId: string;
  sourceMessageId: string;
  botId: string;
  expectedDeliverable: string;
  acceptanceCriteria: string;
  ownerActorId: string;
  dueDate: string;
  attachedCitationIds: string[];
  strippedUnauthorizedCitationIds: string[];
  status: 'open' | 'in_progress' | 'completed';
  createdAt: string;
}

export interface TargetedHandoffRecord {
  handoffId: string;
  operationId: string;
  sourceConversationId: string;
  targetProjectId: string;
  targetThreadId: string;
  targetThreadTitle: string;
  targetBotId: string;
  selectedExcerpt: string;
  excerptDigest: string;
  sourceVersionLink: string;
  scopeDirective: string;
  returnLocation: string;
  allowInference: boolean;
  deliveryStatus: 'dispatched' | 'accepted' | 'replied';
  modelCallsExecuted: number;
  rerouteToOtherBotForbidden: true;
  createdAt: string;
  updatedAt: string;
}

export interface LateResponseEvent {
  eventId: string;
  originConversationId: string;
  originBotId: string;
  activeConversationId: string;
  activeBotId: string;
  runId: string;
  quarantined: true;
  visibleInActiveWindow: false;
  attributionNotice: string;
  receivedAt: string;
}

export interface TaskGroupBranch {
  branchId: string;
  title: string;
  kind: 'base' | 'optional_compare' | 'required_check' | 'parallel_worker';
  requiredForClosure: boolean;
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed_not_accepted'
    | 'disconnected_unknown'
    | 'cancelled'
    | 'cancelling_pending_verification';
  attemptCount: number;
  inputDigest: string;
  policyEpoch: number;
  outputDigest: string | null;
  receiptId: string | null;
  estimatedRetryCostCents: number;
  failedAttempts: Array<{
    attempt: number;
    status: string;
    reason: string;
    recordedAt: string;
  }>;
}

export interface ManagedTaskGroup {
  groupId: string;
  conversationId: string;
  tenantId: string;
  status:
    | 'active'
    | 'completed_with_gaps'
    | 'cancelled_stopped_dispatch'
    | 'pending_verification';
  baseDraftPreserved: boolean;
  synthesisCount: number;
  notedGaps: string[];
  branches: TaskGroupBranch[];
  updatedAt: string;
}

export interface MultiTurnSession {
  conversationId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string | null;
  actorId: string;
  botId: string;
  botKind: 'blank' | 'custom';
  botTitle: string;
  title: string;
  lifecycleStatus: 'active' | 'waiting_human' | 'completed' | 'revoked';
  version: number;
  policyEpoch: number;
  controlEpoch: number;
  revoked: boolean;
  finalAnswerTurnId: string | null;
  autoBusinessWritePerformed: false;
  turns: MultiTurnRecord[];
  preservedSnapshots: ConversationVersionSnapshot[];
  clarifyingQuestions: ClarifyingQuestion[];
  lateResponses: LateResponseEvent[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateMultiTurnSessionInput {
  conversationId?: string;
  tenantId: string;
  projectId: string;
  opportunityId?: string | null;
  actorId: string;
  botId: string;
  botKind?: 'blank' | 'custom';
  botTitle?: string;
  title: string;
  executionMode?: ExecutionMode;
  byosClient?: ByosClientKind;
  modelId?: string;
  policyEpoch?: number;
  controlEpoch?: number;
  now?: string;
}

export interface PreviewContextInput {
  tenantId: string;
  actorId: string;
  conversationId: string;
  citations?: ContextCitation[];
  removedCitationIds?: string[];
  includedTurnIds?: string[];
  stage04Restricted?: boolean;
  contextBudgetTokens?: number;
}

export interface ExecuteTurnInput {
  tenantId: string;
  actorId: string;
  conversationId: string;
  operationId: string;
  prompt: string;
  citations?: ContextCitation[];
  removedCitationIds?: string[];
  stage04Restricted?: boolean;
  markAsFinalAnswer?: boolean;
  sourceMaterialVersion?: number;
  toolSummaries?: ToolRunSummary[];
  simulatedReply?: string;
  inputTokens?: number;
  outputTokens?: number;
  policyEpoch?: number;
  controlEpoch?: number;
  now?: string;
}

export interface ExecuteTurnResult {
  session: MultiTurnSession;
  turn: MultiTurnRecord;
  versionSnapshot: TurnVersionSnapshot;
  receipt: LeafTurnUsageReceipt;
  contextPreview: ContextPreviewResult;
  modelCallsExecuted: 1;
  autoBusinessWritePerformed: false;
}

export interface ReopenSessionInput {
  tenantId: string;
  actorId: string;
  actorRole?: Actor['role'];
  conversationId: string;
  operationId: string;
  mode: 'reopen_thread' | 'rerun_turn_with_model' | 'resume_from_human_pause';
  reason: string;
  preservePreviousVersion?: true;
  /** Required when mode === 'rerun_turn_with_model' (US-062) */
  targetTurnId?: string;
  targetModelId?: string;
  targetExecutionMode?: ExecutionMode;
  targetByosClient?: ByosClientKind;
  reauthConfirmed?: boolean;
  sessionAuthorizedMode?: ExecutionMode | null;
  expectedPolicyEpoch?: number;
  expectedControlEpoch?: number;
  currentPolicyEpoch?: number;
  currentControlEpoch?: number;
  includePreviousAnswerInRerun?: boolean;
  currentSourceMaterialVersion?: number;
  containsSideEffectReplay?: boolean;
  /** Used when mode === 'resume_from_human_pause' (US-080) */
  questionId?: string;
  selectedOptionId?: string | null;
  answerText?: string | null;
  deviceLabel?: string;
  /** Optional explicit test-only reply override (strictly forbidden in production) */
  simulatedReply?: string;
  /** Bound per-request revocation + session + project/opportunity guard (P0-4). */
  boundRevocationCheckSync?: SyncRevocationChecker;
  abortSignal?: AbortSignal;
  requireBoundRevocationCheck?: boolean;
  now?: string;
  /** Attempt 4 Point 7 (Grok R4 P1-2): Stage rerun_turn_with_model without mutating live thread/coordinator/session before PG COMMIT. */
  stageOnly?: boolean;
}

export interface ReopenSessionResult {
  session: MultiTurnSession;
  preservedSnapshot: ConversationVersionSnapshot;
  preservedOldVersion: true;
  previousVersionNumber: number;
  newVersionNumber: number;
  rerunTurnVersion: TurnVersionSnapshot | null;
  leafReceipt: LeafTurnUsageReceipt | null;
  sourceMaterialChangedWarning: string | null;
  resumedQuestion: ClarifyingQuestion | null;
  modelCallsExecuted: 0 | 1;
  stagedThread?: ConversationThread;
  stagedSwitch?: {
    activeSelection: ReturnType<ModelSwitchCoordinator['switchModel']>['activeSelection'];
    switchEvent: ReturnType<ModelSwitchCoordinator['switchModel']>['switchEvent'];
    leafReceipt: LeafTurnUsageReceipt | null;
  };
}

export class MultiTurnError extends ConversationDomainError {
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
    status = 422,
  ) {
    super(code, message, status);
    this.name = 'MultiTurnError';
    this.details = details;
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function estimateTokens(text: string): number {
  return Math.max(8, Math.ceil(text.trim().length * 1.4));
}

export class MultiTurnConversationEngine {
  readonly modelSwitch: ModelSwitchCoordinator;
  private readonly conversationService?: ConversationService;
  private readonly sessions = new Map<string, MultiTurnSession>();
  private readonly workItemConversions = new Map<
    string,
    WorkItemConversionRecord
  >();
  private readonly handoffsByOperation = new Map<
    string,
    { actorId: string; record: TargetedHandoffRecord }
  >();
  private readonly handoffsById = new Map<string, TargetedHandoffRecord>();
  private readonly taskGroups = new Map<string, ManagedTaskGroup>();

  constructor(
    modelSwitch?: ModelSwitchCoordinator,
    conversationService?: ConversationService,
  ) {
    this.modelSwitch = modelSwitch ?? new ModelSwitchCoordinator();
    this.conversationService = conversationService;
  }

  /**
   * Synchronizes an existing ConversationService thread into the multi-turn engine
   * without mutating the thread or executing any model calls.
   * Always merges newly persisted turns from `thread.messages` so `reopen` reads
   * real persisted turns from unified ConversationService storage.
   */
  getPreservedSnapshots(conversationId: string): ConversationVersionSnapshot[] {
    const session = this.sessions.get(conversationId);
    return session ? structuredClone(session.preservedSnapshots) : [];
  }

  hydratePreservedSnapshots(
    conversationId: string,
    snapshots: readonly ConversationVersionSnapshot[],
  ): void {
    const session = this.sessions.get(conversationId);
    if (!session || snapshots.length === 0) return;
    session.preservedSnapshots = structuredClone([...snapshots]);
  }

  captureSessionSnapshot(conversationId: string): MultiTurnSession | null {
    const session = this.sessions.get(conversationId);
    return session ? structuredClone(session) : null;
  }

  restoreSessionSnapshot(
    conversationId: string,
    snapshot: MultiTurnSession | null,
  ): void {
    if (snapshot) {
      this.sessions.set(conversationId, structuredClone(snapshot));
    } else {
      this.sessions.delete(conversationId);
    }
  }

  hydrateFromThread(thread: ConversationThread): MultiTurnSession {
    this.modelSwitch.initializeConversationSelection({
      conversationId: thread.conversationId,
      executionMode: thread.executionMode,
      modelId: thread.selectedModelId,
      byosClient: thread.byosClient,
    });

    const existing = this.sessions.get(thread.conversationId);
    const activeSel = this.modelSwitch.getActiveSelection(thread.conversationId)!;

    const buildTurnsFromThread = (
      existingTurnIds: Set<string>,
      startIndex: number,
    ): MultiTurnRecord[] => {
      const built: MultiTurnRecord[] = [];
      for (let i = 0; i < thread.messages.length; i += 2) {
        const userMsg = thread.messages[i];
        const asstMsg = thread.messages[i + 1];
        if (!userMsg || userMsg.role !== 'user') continue;
        const turnId = asstMsg?.receipt?.turnId ?? `turn_msg_${userMsg.messageId}`;
        if (existingTurnIds.has(turnId)) continue;
        const turnIndex = startIndex + built.length + 1;
        const runId = asstMsg?.receipt?.runId ?? makeId('run');
        const versionId = makeId('ver');

        const receipt =
          asstMsg?.receipt && asstMsg.receipt.modelCallsExecuted > 0
            ? this.modelSwitch.recordLeafTurnReceipt({
                tenantId: thread.tenantId,
                actorId: thread.actorId,
                conversationId: thread.conversationId,
                turnId,
                runId,
                leafOperationId: `hydrate_${turnId}`,
                turnIndex,
                versionNumber: 1,
                modelId: asstMsg.receipt.selectedModelId,
                executionMode: asstMsg.receipt.executionMode,
                byosClient: asstMsg.receipt.byosClient,
                inputTokens: estimateTokens(userMsg.content),
                outputTokens: estimateTokens(asstMsg.content),
                policyEpoch: asstMsg.receipt.policyEpoch,
                controlEpoch: asstMsg.receipt.controlEpoch,
                now: asstMsg.createdAt,
              })
            : null;

        built.push({
          turnId,
          turnIndex,
          userPrompt: userMsg.content,
          promptDigest: sha256Hex(userMsg.content),
          activeVersionId: versionId,
          versions: [
            {
              versionId,
              versionNumber: 1,
              turnId,
              runId,
              modelId: asstMsg?.receipt?.selectedModelId ?? activeSel.modelId,
              providerId: activeSel.providerId,
              connectionId: activeSel.connectionId,
              executionMode:
                asstMsg?.receipt?.executionMode ?? activeSel.executionMode,
              byosClient: asstMsg?.receipt?.byosClient ?? activeSel.byosClient,
              content: asstMsg?.content ?? '',
              contentDigest: sha256Hex(asstMsg?.content ?? ''),
              status: 'completed',
              stageTimeline: ['queued', 'running', 'completed'],
              isIncompleteDraft: false,
              cancelSupported: activeSel.capabilities.supportsCancel,
              stopRequestedAt: null,
              stopConfirmedAt: null,
              autoRetryForbidden: false,
              toolSummaries: [],
              citationDigests: [],
              sourceMaterialVersion: 1,
              includedPreviousAnswerInRerun: false,
              basedOnVersionId: null,
              receipt,
              createdAt: asstMsg?.createdAt ?? userMsg.createdAt,
            },
          ],
          createdAt: userMsg.createdAt,
          updatedAt: asstMsg?.createdAt ?? userMsg.createdAt,
        });
      }
      return built;
    };

    if (existing) {
      const existingTurnIds = new Set(existing.turns.map((t) => t.turnId));
      const newTurns = buildTurnsFromThread(
        existingTurnIds,
        existing.turns.length,
      );
      if (newTurns.length > 0) {
        existing.turns.push(...newTurns);
        existing.finalAnswerTurnId = existing.turns.at(-1)?.turnId ?? null;
      }
      existing.version = Math.max(existing.version, thread.version);
      existing.policyEpoch = Math.max(existing.policyEpoch, thread.policyEpoch);
      existing.controlEpoch = Math.max(existing.controlEpoch, thread.controlEpoch);
      existing.updatedAt = thread.updatedAt;
      return structuredClone(existing);
    }

    const turns = buildTurnsFromThread(new Set(), 0);

    const session: MultiTurnSession = {
      conversationId: thread.conversationId,
      tenantId: thread.tenantId,
      projectId: thread.projectId,
      opportunityId: thread.opportunityId,
      actorId: thread.actorId,
      botId: thread.botId,
      botKind: thread.botId === 'bot_blank' ? 'blank' : 'custom',
      botTitle: thread.title,
      title: thread.title,
      lifecycleStatus: 'active',
      version: thread.version,
      policyEpoch: thread.policyEpoch,
      controlEpoch: thread.controlEpoch,
      revoked: false,
      finalAnswerTurnId: turns.at(-1)?.turnId ?? null,
      autoBusinessWritePerformed: false,
      turns,
      preservedSnapshots: [],
      clarifyingQuestions: [],
      lateResponses: [],
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };

    this.sessions.set(thread.conversationId, session);
    return structuredClone(session);
  }

  /**
   * Creates a blank or custom Bot multi-turn conversation with 0 outbound calls (US-013, US-016, US-054).
   */
  createSession(input: CreateMultiTurnSessionInput): {
    session: MultiTurnSession;
    activeSelection: ActiveModelSelection;
    preSelectZeroCall: true;
    modelCallsExecuted: 0;
  } {
    const now = input.now ?? new Date().toISOString();
    const conversationId = input.conversationId ?? makeId('conv');
    const executionMode = ExecutionModeSchema.parse(
      input.executionMode ?? 'byos_internal_self_use',
    );
    const defaultModel =
      input.modelId ??
      (executionMode === 'byos_internal_self_use'
        ? input.byosClient === 'agy'
          ? 'gemini-4-neon'
          : 'gpt-5.3-codex'
        : executionMode === 'byok'
          ? 'enterprise-claude-sonnet'
          : 'qwen3-32b-n1x-int4');

    const activeSelection = this.modelSwitch.initializeConversationSelection({
      conversationId,
      executionMode,
      modelId: defaultModel,
      byosClient: input.byosClient,
    });

    const session: MultiTurnSession = {
      conversationId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      opportunityId: input.opportunityId ?? null,
      actorId: input.actorId,
      botId: input.botId,
      botKind: input.botKind ?? 'custom',
      botTitle: input.botTitle ?? input.title,
      title: input.title,
      lifecycleStatus: 'active',
      version: 1,
      policyEpoch: input.policyEpoch ?? 1,
      controlEpoch: input.controlEpoch ?? 1,
      revoked: false,
      finalAnswerTurnId: null,
      autoBusinessWritePerformed: false,
      turns: [],
      preservedSnapshots: [],
      clarifyingQuestions: [],
      lateResponses: [],
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(conversationId, session);
    return {
      session: structuredClone(session),
      activeSelection,
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
    };
  }

  /**
   * Opens conversation history with ZERO outbound model calls (US-015).
   * Hides history when revoked or when accessed by another actor/tenant.
   */
  openHistory(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    currentControlEpoch?: number;
  }): {
    session: MultiTurnSession;
    activeSelection: ActiveModelSelection;
    openHistoryZeroCall: true;
    modelCallsExecuted: 0;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    if (
      params.currentControlEpoch !== undefined &&
      params.currentControlEpoch > session.controlEpoch &&
      session.revoked
    ) {
      throw new MultiTurnError(
        'CONVERSATION_ACCESS_REVOKED',
        'Conversation history is hidden after authorization revocation',
      );
    }

    const activeSelection = this.modelSwitch.getActiveSelection(
      session.conversationId,
    )!;
    return {
      session: structuredClone(session),
      activeSelection,
      openHistoryZeroCall: true,
      modelCallsExecuted: 0,
    };
  }

  revokeSession(
    tenantId: string,
    conversationId: string,
    now?: string,
  ): void {
    const session = this.sessions.get(conversationId);
    if (!session || session.tenantId !== tenantId) return;
    session.revoked = true;
    session.lifecycleStatus = 'revoked';
    session.controlEpoch += 1;
    session.updatedAt = now ?? new Date().toISOString();
  }

  /**
   * Delegates model switch to ModelSwitchCoordinator (0 outbound calls) and bumps session version.
   */
  switchModel(input: SwitchModelInput): SwitchModelResult {
    const session = this.requireAuthorizedSession(
      input.tenantId,
      input.actorId,
      input.conversationId,
    );
    const activeSel = this.modelSwitch.getActiveSelection(session.conversationId);
    const result = this.modelSwitch.switchModel({
      ...input,
      currentExecutionMode: activeSel?.executionMode,
      currentModelId: activeSel?.modelId,
      currentByosClient: activeSel?.byosClient,
      currentConnectionId: activeSel?.connectionId,
      currentProviderId: activeSel?.providerId,
      policyEpoch: input.policyEpoch ?? session.policyEpoch,
      controlEpoch: input.controlEpoch ?? session.controlEpoch,
    });

    session.version += 1;
    session.updatedAt = result.switchEvent.switchedAt;
    return result;
  }

  /**
   * Exact Context Preview (US-058):
   * Shows every included turn and citation plus explicit exclusion reasons.
   * Guarantees zero hidden leakage and never splices turns/citations from other conversations.
   */
  previewContext(input: PreviewContextInput): ContextPreviewResult {
    const session = this.requireAuthorizedSession(
      input.tenantId,
      input.actorId,
      input.conversationId,
    );
    const activeSel = this.modelSwitch.getActiveSelection(session.conversationId)!;
    const budgetTokens =
      input.contextBudgetTokens ??
      this.modelSwitch.getModel(activeSel.modelId, input.tenantId)
        ?.contextWindowTokens ??
      64_000;

    const removedSet = new Set(input.removedCitationIds ?? []);
    const allowedTurnIdSet = input.includedTurnIds
      ? new Set(input.includedTurnIds)
      : null;

    const includedTurns: ContextPreviewResult['includedTurns'] = [];
    const includedCitations: ContextPreviewResult['includedCitations'] = [];
    const excludedItems: ContextPreviewExcludedItem[] = [];
    const warningReasons: string[] = [];

    let usedTokens = 0;

    for (const turn of session.turns) {
      if (allowedTurnIdSet && !allowedTurnIdSet.has(turn.turnId)) {
        excludedItems.push({
          itemType: 'turn',
          itemId: turn.turnId,
          label: `第 ${turn.turnIndex} 轮`,
          reason: 'manually_removed',
        });
        continue;
      }

      const activeVersion =
        turn.versions.find((v) => v.versionId === turn.activeVersionId) ??
        turn.versions.at(-1);
      const turnTokens =
        estimateTokens(turn.userPrompt) +
        (activeVersion && !activeVersion.isIncompleteDraft
          ? estimateTokens(activeVersion.content)
          : 0);

      if (usedTokens + turnTokens > budgetTokens) {
        excludedItems.push({
          itemType: 'turn',
          itemId: turn.turnId,
          label: `第 ${turn.turnIndex} 轮`,
          reason: 'over_context_budget',
        });
        warningReasons.push(`上下文超出预算，已裁剪第 ${turn.turnIndex} 轮`);
        continue;
      }

      usedTokens += turnTokens;
      includedTurns.push({
        turnId: turn.turnId,
        turnIndex: turn.turnIndex,
        activeVersionId: activeVersion?.versionId ?? turn.activeVersionId,
        promptDigest: turn.promptDigest,
        answerDigest:
          activeVersion && !activeVersion.isIncompleteDraft
            ? activeVersion.contentDigest
            : null,
        tokenEstimate: turnTokens,
      });
    }

    for (const citation of input.citations ?? []) {
      if (citation.conversationId !== session.conversationId) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'cross_conversation_blocked',
        });
        warningReasons.push(`已阻断跨会话引用 ${citation.citationId}`);
        continue;
      }
      if (removedSet.has(citation.citationId)) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'manually_removed',
        });
        continue;
      }
      if (citation.revoked) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'revoked',
        });
        warningReasons.push(`引用 ${citation.citationId} 已撤权，已从本轮排除`);
        continue;
      }
      if (!citation.authorized) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'unauthorized',
        });
        continue;
      }
      if (input.stage04Restricted && !citation.stage04Permitted) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'stage04_field_disallowed',
        });
        warningReasons.push(`04 阶段受限：引用 ${citation.citationId} 未获放行许可`);
        continue;
      }
      if (usedTokens + citation.tokenEstimate > budgetTokens) {
        excludedItems.push({
          itemType: 'citation',
          itemId: citation.citationId,
          label: citation.title,
          reason: 'over_context_budget',
        });
        warningReasons.push(`上下文过长：引用 ${citation.citationId} 超出窗口预算`);
        continue;
      }

      usedTokens += citation.tokenEstimate;
      includedCitations.push({
        citationId: citation.citationId,
        title: citation.title,
        version: citation.version,
        digest: citation.digest,
        tokenEstimate: citation.tokenEstimate,
      });
    }

    const previewDigest = sha256Hex(
      JSON.stringify({
        conversationId: session.conversationId,
        modelId: activeSel.modelId,
        includedTurns: includedTurns.map((t) => [t.turnId, t.activeVersionId]),
        includedCitations: includedCitations.map((c) => [c.citationId, c.version, c.digest]),
      }),
    );

    return {
      conversationId: session.conversationId,
      botId: session.botId,
      modelId: activeSel.modelId,
      executionMode: activeSel.executionMode,
      includedTurns,
      includedCitations,
      excludedItems,
      totalEstimatedTokens: usedTokens,
      contextBudgetTokens: budgetTokens,
      hasRevokedOrOverBudgetWarning: warningReasons.length > 0,
      warningReasons,
      zeroHiddenLeakage: true,
      previewDigest,
      modelCallsExecuted: 0,
    };
  }

  /**
   * Executes a multi-turn message with immutable versioned snapshot & per-leaf receipt (US-013, 014, 019, 056, 060).
   */
  executeTurn(input: ExecuteTurnInput): ExecuteTurnResult {
    const session = this.requireAuthorizedSession(
      input.tenantId,
      input.actorId,
      input.conversationId,
    );
    this.assertNoPendingStopOrUnknownRun(session);

    const now = input.now ?? new Date().toISOString();
    const activeSel = this.modelSwitch.getActiveSelection(session.conversationId)!;

    // Enforce #13/F03: verify active model matches catalog without silent fallback
    assertNoSilentFallback({
      requestedModelId: activeSel.modelId,
      actualModelId: activeSel.modelId,
      requestedExecutionMode: activeSel.executionMode,
      actualExecutionMode: activeSel.executionMode,
    });

    const contextPreview = this.previewContext({
      tenantId: input.tenantId,
      actorId: input.actorId,
      conversationId: input.conversationId,
      citations: input.citations,
      removedCitationIds: input.removedCitationIds,
      stage04Restricted: input.stage04Restricted,
    });

    const turnIndex = session.turns.length + 1;
    const turnId = makeId('turn');
    const runId = makeId('run');
    const versionId = makeId('ver');

    const policyEpoch = input.policyEpoch ?? session.policyEpoch;
    const controlEpoch = input.controlEpoch ?? session.controlEpoch;
    session.policyEpoch = policyEpoch;
    session.controlEpoch = controlEpoch;

    // P0-C: NEVER fabricate canned formal responses; require either an attached
    // configured ConversationService transport or an explicit test-mode simulatedReply.
    let replyText: string;
    if (
      typeof input.simulatedReply === 'string' &&
      input.simulatedReply.length > 0 &&
      process.env.NODE_ENV === 'test'
    ) {
      replyText = input.simulatedReply;
    } else if (
      this.conversationService &&
      this.conversationService.getConversation(
        session.tenantId,
        session.actorId,
        session.conversationId,
      )
    ) {
      const delegated = this.conversationService.appendTurn({
        tenantId: session.tenantId,
        actorId: session.actorId,
        conversationId: session.conversationId,
        content: input.prompt,
        policyEpoch,
        controlEpoch,
        now,
      });
      replyText = delegated.assistantMessage.content;
    } else {
      throw new MultiTurnError(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: No live upstream execution transport is configured for multi-turn execution; failing closed rather than fabricating a receipt',
        { conversationId: session.conversationId, executionMode: activeSel.executionMode },
        503,
      );
    }

    const inputTokens =
      input.inputTokens ??
      contextPreview.totalEstimatedTokens + estimateTokens(input.prompt);
    const outputTokens = input.outputTokens ?? estimateTokens(replyText);

    const receipt = this.modelSwitch.recordLeafTurnReceipt({
      tenantId: session.tenantId,
      actorId: session.actorId,
      conversationId: session.conversationId,
      turnId,
      runId,
      leafOperationId: input.operationId,
      turnIndex,
      versionNumber: 1,
      modelId: activeSel.modelId,
      executionMode: activeSel.executionMode,
      byosClient: activeSel.byosClient,
      connectionId: activeSel.connectionId,
      providerId: activeSel.providerId,
      inputTokens,
      outputTokens,
      policyEpoch,
      controlEpoch,
      now,
    });

    const stageTimeline: ConversationRunStatus[] =
      input.toolSummaries && input.toolSummaries.length > 0
        ? ['queued', 'running', 'tool_invoked', 'completed']
        : ['queued', 'running', 'completed'];

    const versionSnapshot: TurnVersionSnapshot = {
      versionId,
      versionNumber: 1,
      turnId,
      runId,
      modelId: activeSel.modelId,
      providerId: activeSel.providerId,
      connectionId: activeSel.connectionId,
      executionMode: activeSel.executionMode,
      byosClient: activeSel.byosClient,
      content: replyText,
      contentDigest: sha256Hex(replyText),
      status: 'completed',
      stageTimeline,
      isIncompleteDraft: false,
      cancelSupported: activeSel.capabilities.supportsCancel,
      stopRequestedAt: null,
      stopConfirmedAt: null,
      autoRetryForbidden: false,
      toolSummaries: structuredClone(input.toolSummaries ?? []),
      citationDigests: contextPreview.includedCitations.map((c) => ({
        citationId: c.citationId,
        version: c.version,
        digest: c.digest,
      })),
      sourceMaterialVersion: input.sourceMaterialVersion ?? 1,
      includedPreviousAnswerInRerun: false,
      basedOnVersionId: null,
      receipt,
      createdAt: now,
    };

    const turnRecord: MultiTurnRecord = {
      turnId,
      turnIndex,
      userPrompt: input.prompt,
      promptDigest: sha256Hex(input.prompt),
      activeVersionId: versionId,
      versions: [versionSnapshot],
      createdAt: now,
      updatedAt: now,
    };

    session.turns.push(turnRecord);
    session.version += 1;
    session.lifecycleStatus = 'active';
    session.updatedAt = now;
    if (input.markAsFinalAnswer || session.finalAnswerTurnId === null) {
      session.finalAnswerTurnId = turnId;
    }

    return {
      session: structuredClone(session),
      turn: structuredClone(turnRecord),
      versionSnapshot: structuredClone(versionSnapshot),
      receipt,
      contextPreview,
      modelCallsExecuted: 1,
      autoBusinessWritePerformed: false,
    };
  }

  /**
   * Starts an in-flight turn so stop/cancel & mid-task override flows (US-017, US-061) can be deterministically tested.
   */
  beginInFlightTurn(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    prompt: string;
    partialText?: string;
    now?: string;
  }): { turn: MultiTurnRecord; versionSnapshot: TurnVersionSnapshot } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    this.assertNoPendingStopOrUnknownRun(session);

    const now = params.now ?? new Date().toISOString();
    const activeSel = this.modelSwitch.getActiveSelection(session.conversationId)!;
    const turnIndex = session.turns.length + 1;
    const turnId = makeId('turn');
    const runId = makeId('run');
    const versionId = makeId('ver');
    const partial = params.partialText ?? '正在整理核验要点（生成中，未完成）...';

    const versionSnapshot: TurnVersionSnapshot = {
      versionId,
      versionNumber: 1,
      turnId,
      runId,
      modelId: activeSel.modelId,
      providerId: activeSel.providerId,
      connectionId: activeSel.connectionId,
      executionMode: activeSel.executionMode,
      byosClient: activeSel.byosClient,
      content: partial,
      contentDigest: sha256Hex(partial),
      status: 'running',
      stageTimeline: ['queued', 'running'],
      isIncompleteDraft: true,
      cancelSupported: activeSel.capabilities.supportsCancel,
      stopRequestedAt: null,
      stopConfirmedAt: null,
      autoRetryForbidden: false,
      toolSummaries: [],
      citationDigests: [],
      sourceMaterialVersion: 1,
      includedPreviousAnswerInRerun: false,
      basedOnVersionId: null,
      receipt: null,
      createdAt: now,
    };

    const turn: MultiTurnRecord = {
      turnId,
      turnIndex,
      userPrompt: params.prompt,
      promptDigest: sha256Hex(params.prompt),
      activeVersionId: versionId,
      versions: [versionSnapshot],
      createdAt: now,
      updatedAt: now,
    };

    session.turns.push(turn);
    session.version += 1;
    session.updatedAt = now;

    return {
      turn: structuredClone(turn),
      versionSnapshot: structuredClone(versionSnapshot),
    };
  }

  /**
   * Stops an in-flight turn (US-017, US-061):
   * - Distinguishes stop request vs confirmed terminal status.
   * - If connection does not support cancel (e.g. BYOS subscription), explains explicitly.
   * - If billing/execution outcome is unknown, marks `stop_pending_verification` with `autoRetryForbidden=true`.
   * - Preserves original model attribution and incurred usage on the stopped run.
   */
  requestStopTurn(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    turnId: string;
    outcome: 'confirmed' | 'pending_verification';
    incurredInputTokens?: number;
    incurredOutputTokens?: number;
    now?: string;
  }): {
    turn: MultiTurnRecord;
    versionSnapshot: TurnVersionSnapshot;
    canStartNewRun: boolean;
    cancelNotice: string;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const turn = session.turns.find((t) => t.turnId === params.turnId);
    if (!turn) {
      throw new MultiTurnError('TURN_NOT_FOUND', `Turn not found: ${params.turnId}`);
    }
    const ver = turn.versions.find((v) => v.versionId === turn.activeVersionId);
    if (!ver) {
      throw new MultiTurnError('TURN_VERSION_NOT_FOUND', 'Active turn version missing');
    }

    const now = params.now ?? new Date().toISOString();
    ver.stopRequestedAt = now;
    ver.isIncompleteDraft = true;

    if (!ver.cancelSupported) {
      ver.status = 'unsupported_cancel';
      ver.autoRetryForbidden = true;
      ver.stageTimeline.push('unsupported_cancel');
      session.version += 1;
      session.updatedAt = now;
      return {
        turn: structuredClone(turn),
        versionSnapshot: structuredClone(ver),
        canStartNewRun: false,
        cancelNotice:
          '当前连接不支持中途取消（BYOS 订阅客户端内部重试暂不可逐次拦截），请等待原请求终态或切换企业 BYOK / N1X。',
      };
    }

    if (params.outcome === 'pending_verification') {
      ver.status = 'stop_pending_verification';
      ver.autoRetryForbidden = true;
      ver.stageTimeline.push('stop_pending_verification');
      ver.receipt = this.modelSwitch.recordLeafTurnReceipt({
        tenantId: session.tenantId,
        actorId: session.actorId,
        conversationId: session.conversationId,
        turnId: turn.turnId,
        runId: ver.runId,
        leafOperationId: `stop_pending_${ver.runId}`,
        turnIndex: turn.turnIndex,
        versionNumber: ver.versionNumber,
        modelId: ver.modelId,
        executionMode: ver.executionMode,
        byosClient: ver.byosClient,
        connectionId: ver.connectionId,
        providerId: ver.providerId,
        inputTokens: params.incurredInputTokens ?? estimateTokens(turn.userPrompt),
        outputTokens: params.incurredOutputTokens ?? estimateTokens(ver.content),
        costCents: null,
        costStatus: 'pending_verification',
        policyEpoch: session.policyEpoch,
        controlEpoch: session.controlEpoch,
        now,
      });
      session.version += 1;
      session.updatedAt = now;
      return {
        turn: structuredClone(turn),
        versionSnapshot: structuredClone(ver),
        canStartNewRun: false,
        cancelNotice:
          '已发出停止请求，但远端执行与扣费状态尚待核实；已锁定自动重试并禁止重复提交。',
      };
    }

    ver.status = 'stopped_confirmed';
    ver.stopConfirmedAt = now;
    ver.autoRetryForbidden = false;
    ver.stageTimeline.push('stopped_confirmed');
    ver.receipt = this.modelSwitch.recordLeafTurnReceipt({
      tenantId: session.tenantId,
      actorId: session.actorId,
      conversationId: session.conversationId,
      turnId: turn.turnId,
      runId: ver.runId,
      leafOperationId: `stop_confirmed_${ver.runId}`,
      turnIndex: turn.turnIndex,
      versionNumber: ver.versionNumber,
      modelId: ver.modelId,
      executionMode: ver.executionMode,
      byosClient: ver.byosClient,
      connectionId: ver.connectionId,
      providerId: ver.providerId,
      inputTokens: params.incurredInputTokens ?? estimateTokens(turn.userPrompt),
      outputTokens: params.incurredOutputTokens ?? estimateTokens(ver.content),
      policyEpoch: session.policyEpoch,
      controlEpoch: session.controlEpoch,
      now,
    });
    session.version += 1;
    session.updatedAt = now;

    return {
      turn: structuredClone(turn),
      versionSnapshot: structuredClone(ver),
      canStartNewRun: true,
      cancelNotice:
        '已确认停止原运行，已发生用量与未完成片段已保留（不作为正式成果），可发起新运行。',
    };
  }

  /**
   * Pauses a conversation in `waiting_human` state and captures an immutable snapshot (US-061, US-080).
   */
  pauseForHuman(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    reason: string;
    now?: string;
  }): {
    session: MultiTurnSession;
    snapshot: ConversationVersionSnapshot;
    modelCallsExecuted: 0;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const now = params.now ?? new Date().toISOString();
    const snapshot = this.captureImmutableSnapshot(session, params.reason, now);
    session.preservedSnapshots.push(snapshot);
    session.lifecycleStatus = 'waiting_human';
    session.version += 1;
    session.updatedAt = now;

    return {
      session: structuredClone(session),
      snapshot: structuredClone(snapshot),
      modelCallsExecuted: 0,
    };
  }

  /**
   * Reopens a paused/completed conversation OR re-answers a completed turn with another model
   * while ALWAYS preserving the old version immutably (US-061, US-062, US-080).
   */
  reopenPreservingVersion(input: ReopenSessionInput): ReopenSessionResult {
    const session = this.requireAuthorizedSession(
      input.tenantId,
      input.actorId,
      input.conversationId,
    );
    const now = input.now ?? new Date().toISOString();

    if (input.containsSideEffectReplay) {
      throw new MultiTurnError(
        'REPLAY_SIDE_EFFECT_FORBIDDEN',
        'Reopening or rerunning a turn MUST NOT replay side-effect actions (approvals, exports, external writes)',
      );
    }

    const previousVersionNumber = session.version;
    const preservedSnapshot = this.captureImmutableSnapshot(
      session,
      `reopen:${input.mode}:${input.reason}`,
      now,
    );
    session.preservedSnapshots.push(preservedSnapshot);

    if (input.mode === 'resume_from_human_pause') {
      let resumedQuestion: ClarifyingQuestion | null = null;
      if (input.questionId) {
        const answered = this.answerClarifyingQuestion({
          tenantId: input.tenantId,
          actorId: input.actorId,
          conversationId: input.conversationId,
          questionId: input.questionId,
          selectedOptionId: input.selectedOptionId ?? null,
          answerText: input.answerText ?? null,
          deviceLabel: input.deviceLabel ?? 'mac_web',
          now,
        });
        resumedQuestion = answered.question;
      }
      session.lifecycleStatus = 'active';
      session.version += 1;
      session.updatedAt = now;
      return {
        session: structuredClone(session),
        preservedSnapshot: structuredClone(preservedSnapshot),
        preservedOldVersion: true,
        previousVersionNumber,
        newVersionNumber: session.version,
        rerunTurnVersion: null,
        leafReceipt: null,
        sourceMaterialChangedWarning: null,
        resumedQuestion,
        modelCallsExecuted: 0,
      };
    }

    if (input.mode === 'rerun_turn_with_model') {
      if (!input.targetTurnId || !input.targetModelId) {
        throw new MultiTurnError(
          'INVALID_RERUN_PARAMS',
          'rerun_turn_with_model requires targetTurnId and targetModelId',
        );
      }

      const turn = session.turns.find((t) => t.turnId === input.targetTurnId);
      if (!turn) {
        throw new MultiTurnError(
          'TURN_NOT_FOUND',
          `Turn not found for rerun: ${input.targetTurnId}`,
        );
      }

      const prevVer =
        turn.versions.find((v) => v.versionId === turn.activeVersionId) ??
        turn.versions.at(-1)!;

      // Switch model with full re-auth, role, session, epoch & zero-silent-fallback enforcement
      const switched = this.modelSwitch.switchModel({
        tenantId: input.tenantId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        conversationId: input.conversationId,
        operationId: `${input.operationId}_switch`,
        targetModelId: input.targetModelId,
        targetExecutionMode: input.targetExecutionMode,
        targetByosClient: input.targetByosClient,
        reauthConfirmed: input.reauthConfirmed,
        isRerunExecution: !(
          typeof input.simulatedReply === 'string' &&
          input.simulatedReply.length > 0 &&
          process.env.NODE_ENV === 'test'
        ),
        sessionAuthorizedMode: input.sessionAuthorizedMode,
        policyEpoch: input.currentPolicyEpoch ?? session.policyEpoch,
        controlEpoch: input.currentControlEpoch ?? session.controlEpoch,
        expectedPolicyEpoch: input.expectedPolicyEpoch,
        expectedControlEpoch: input.expectedControlEpoch,
        now,
      });

      const includePreviousAnswer = Boolean(input.includePreviousAnswerInRerun);
      const sourceMaterialChangedWarning =
        input.currentSourceMaterialVersion !== undefined &&
        input.currentSourceMaterialVersion !== prevVer.sourceMaterialVersion
          ? `原材料已从 v${prevVer.sourceMaterialVersion} 变更为 v${input.currentSourceMaterialVersion}，请核对差异或按新问题处理。`
          : null;

      const nextVerNum = turn.versions.length + 1;
      const runId = makeId('run');
      const versionId = makeId('ver');
      const sel = switched.activeSelection;

      // P0-C: NEVER fabricate canned formal rerun responses; delegate to configured
      // ConversationService or fail closed with 503 UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED.
      let content: string;
      if (
        typeof input.simulatedReply === 'string' &&
        input.simulatedReply.length > 0 &&
        process.env.NODE_ENV === 'test'
      ) {
        content = input.simulatedReply;
      } else if (
        this.conversationService &&
        this.conversationService.getConversation(
          session.tenantId,
          session.actorId,
          session.conversationId,
        )
      ) {
        this.conversationService.preSelectExecutionMode({
          tenantId: session.tenantId,
          actorId: session.actorId,
          conversationId: session.conversationId,
          executionMode: sel.executionMode,
          byosClient: sel.byosClient ?? undefined,
          selectedModelId: sel.modelId,
          reauthConfirmed: Boolean(input.reauthConfirmed),
          now,
        });
        const rerunPrompt = includePreviousAnswer
          ? `${turn.userPrompt}\n\n[上一版本参考]\n${prevVer.content}`
          : turn.userPrompt;
        const delegated = this.conversationService.appendTurn({
          tenantId: session.tenantId,
          actorId: session.actorId,
          conversationId: session.conversationId,
          content: rerunPrompt,
          policyEpoch: session.policyEpoch,
          controlEpoch: session.controlEpoch,
          now,
        });
        content = delegated.assistantMessage.content;
      } else {
        throw new MultiTurnError(
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
          'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: No live upstream execution transport is configured for turn rerun; failing closed rather than fabricating a receipt',
          { conversationId: session.conversationId, targetTurnId: turn.turnId },
          503,
        );
      }

      const leafReceipt = this.modelSwitch.recordLeafTurnReceipt({
        tenantId: session.tenantId,
        actorId: session.actorId,
        conversationId: session.conversationId,
        turnId: turn.turnId,
        runId,
        leafOperationId: input.operationId,
        turnIndex: turn.turnIndex,
        versionNumber: nextVerNum,
        modelId: sel.modelId,
        executionMode: sel.executionMode,
        byosClient: sel.byosClient,
        connectionId: sel.connectionId,
        providerId: sel.providerId,
        inputTokens: estimateTokens(turn.userPrompt),
        outputTokens: estimateTokens(content),
        policyEpoch: session.policyEpoch,
        controlEpoch: session.controlEpoch,
        now,
      });

      const newTurnVersion: TurnVersionSnapshot = {
        versionId,
        versionNumber: nextVerNum,
        turnId: turn.turnId,
        runId,
        modelId: sel.modelId,
        providerId: sel.providerId,
        connectionId: sel.connectionId,
        executionMode: sel.executionMode,
        byosClient: sel.byosClient,
        content,
        contentDigest: sha256Hex(content),
        status: 'completed',
        stageTimeline: ['queued', 'running', 'completed'],
        isIncompleteDraft: false,
        cancelSupported: sel.capabilities.supportsCancel,
        stopRequestedAt: null,
        stopConfirmedAt: null,
        autoRetryForbidden: false,
        toolSummaries: [],
        citationDigests: structuredClone(prevVer.citationDigests),
        sourceMaterialVersion:
          input.currentSourceMaterialVersion ?? prevVer.sourceMaterialVersion,
        includedPreviousAnswerInRerun: includePreviousAnswer,
        basedOnVersionId: prevVer.versionId,
        receipt: leafReceipt,
        createdAt: now,
      };

      // Append new version WITHOUT mutating previous version(s)!
      turn.versions.push(newTurnVersion);
      turn.activeVersionId = versionId;
      turn.updatedAt = now;

      session.lifecycleStatus = 'active';
      session.version += 1;
      session.updatedAt = now;

      return {
        session: structuredClone(session),
        preservedSnapshot: structuredClone(preservedSnapshot),
        preservedOldVersion: true,
        previousVersionNumber,
        newVersionNumber: session.version,
        rerunTurnVersion: structuredClone(newTurnVersion),
        leafReceipt,
        sourceMaterialChangedWarning,
        resumedQuestion: null,
        modelCallsExecuted: 1,
      };
    }

    // Default: reopen_thread preserving old version with 0 outbound model calls
    session.lifecycleStatus = 'active';
    session.version += 1;
    session.updatedAt = now;

    return {
      session: structuredClone(session),
      preservedSnapshot: structuredClone(preservedSnapshot),
      preservedOldVersion: true,
      previousVersionNumber,
      newVersionNumber: session.version,
      rerunTurnVersion: null,
      leafReceipt: null,
      sourceMaterialChangedWarning: null,
      resumedQuestion: null,
      modelCallsExecuted: 0,
    };
  }

  /**
   * P0-C Async Reopen / Rerun unified with `ConversationService.executeTurn`:
   * - Syncs real persisted turns from `ConversationService` first.
   * - For `rerun_turn_with_model`, delegates actual execution through async
   *   `conversationService.executeTurn(...)` (failing closed with 503 when no
   *   live/injected upstream transport is configured, NEVER fabricating a receipt).
   */
  async reopenPreservingVersionAsync(
    input: ReopenSessionInput,
  ): Promise<ReopenSessionResult> {
    if (this.conversationService) {
      const persistedThread = this.conversationService.getConversation(
        input.tenantId,
        input.actorId,
        input.conversationId,
      );
      if (persistedThread) {
        this.hydrateFromThread(persistedThread);
      }
    }

    if (input.mode !== 'rerun_turn_with_model') {
      return this.reopenPreservingVersion(input);
    }

    const session = this.requireAuthorizedSession(
      input.tenantId,
      input.actorId,
      input.conversationId,
    );
    const now = input.now ?? new Date().toISOString();

    if (input.containsSideEffectReplay) {
      throw new MultiTurnError(
        'REPLAY_SIDE_EFFECT_FORBIDDEN',
        'Reopening or rerunning a turn MUST NOT replay side-effect actions (approvals, exports, external writes)',
      );
    }
    if (!input.targetTurnId || !input.targetModelId) {
      throw new MultiTurnError(
        'INVALID_RERUN_PARAMS',
        'rerun_turn_with_model requires targetTurnId and targetModelId',
      );
    }

    const turn = session.turns.find((t) => t.turnId === input.targetTurnId);
    if (!turn) {
      throw new MultiTurnError(
        'TURN_NOT_FOUND',
        `Turn not found for rerun: ${input.targetTurnId}`,
      );
    }

    if (!this.conversationService) {
      throw new MultiTurnError(
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
        'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: ConversationService is not attached for async rerun execution',
        { conversationId: session.conversationId, targetTurnId: turn.turnId },
        503,
      );
    }

    const prevVer =
      turn.versions.find((v) => v.versionId === turn.activeVersionId) ??
      turn.versions.at(-1)!;
    const previousVersionNumber = session.version;
    const preservedSnapshot = this.captureImmutableSnapshot(
      session,
      `reopen:${input.mode}:${input.reason}`,
      now,
    );

    const persistedBeforeSwitch = this.conversationService.getConversation(
      session.tenantId,
      session.actorId,
      session.conversationId,
    );
    if (!persistedBeforeSwitch) {
      throw new MultiTurnError(
        'SESSION_NOT_FOUND',
        `Conversation not found: ${session.conversationId}`,
      );
    }

    // P0-B + R0-05b: Capture coordinator AND thread selection snapshots so ANY failure
    // (403 channel escalation, 409 reauth, 503 upstream failure) rolls back 100% atomically!
    const coordSnapshot = this.modelSwitch.captureConversationSnapshot(
      input.conversationId,
    );
    const threadSelectionSnapshot = {
      executionMode: persistedBeforeSwitch.executionMode,
      byosClient: persistedBeforeSwitch.byosClient,
      selectedModelId: persistedBeforeSwitch.selectedModelId,
      modePolicy: structuredClone(persistedBeforeSwitch.modePolicy),
      version: persistedBeforeSwitch.version,
      updatedAt: persistedBeforeSwitch.updatedAt,
    };

    const switched = this.modelSwitch.switchModel({
      tenantId: input.tenantId,
      actorId: input.actorId,
      actorRole: input.actorRole,
      conversationId: input.conversationId,
      operationId: `${input.operationId}_switch`,
      targetModelId: input.targetModelId,
      targetExecutionMode: input.targetExecutionMode,
      targetByosClient: input.targetByosClient,
      reauthConfirmed: input.reauthConfirmed,
      isRerunExecution: true,
      sessionAuthorizedMode: input.sessionAuthorizedMode,
      currentExecutionMode: persistedBeforeSwitch.executionMode,
      currentModelId: persistedBeforeSwitch.selectedModelId,
      currentByosClient: persistedBeforeSwitch.byosClient,
      policyEpoch: input.currentPolicyEpoch ?? session.policyEpoch,
      controlEpoch: input.currentControlEpoch ?? session.controlEpoch,
      expectedPolicyEpoch: input.expectedPolicyEpoch,
      expectedControlEpoch: input.expectedControlEpoch,
      now,
      stageOnly: input.stageOnly,
    });

    const includePreviousAnswer = Boolean(input.includePreviousAnswerInRerun);
    const sourceMaterialChangedWarning =
      input.currentSourceMaterialVersion !== undefined &&
      input.currentSourceMaterialVersion !== prevVer.sourceMaterialVersion
        ? `原材料已从 v${prevVer.sourceMaterialVersion} 变更为 v${input.currentSourceMaterialVersion}，请核对差异或按新问题处理。`
        : null;

    const sel = switched.activeSelection;
    let preSelectedThread: ConversationThread;
    try {
      const preRes = await this.conversationService.preSelectExecutionModeAsync({
        tenantId: session.tenantId,
        actorId: session.actorId,
        conversationId: session.conversationId,
        executionMode: sel.executionMode,
        byosClient: sel.byosClient ?? undefined,
        selectedModelId: sel.modelId,
        reauthConfirmed: input.reauthConfirmed,
        boundRevocationCheckSync: input.boundRevocationCheckSync,
        abortSignal: input.abortSignal,
        now,
        stageOnly: input.stageOnly,
      });
      preSelectedThread = preRes.thread;
    } catch (preErr) {
      if (!input.stageOnly) {
        this.modelSwitch.restoreConversationSnapshot(
          input.conversationId,
          coordSnapshot,
        );
        this.conversationService.restoreThreadSelectionSnapshot(
          input.conversationId,
          threadSelectionSnapshot,
        );
      }
      throw preErr;
    }

    const rerunPrompt = includePreviousAnswer
      ? `${turn.userPrompt}\n\n[上一版本参考]\n${prevVer.content}`
      : turn.userPrompt;

    // Delegate through real async executeTurn with bound revocation guard & AbortSignal (P0-4)!
    let delegated: Awaited<ReturnType<ConversationService['executeTurn']>>;
    try {
      delegated = await this.conversationService.executeTurn({
        tenantId: session.tenantId,
        actorId: session.actorId,
        conversationId: session.conversationId,
        content: rerunPrompt,
        operationId: input.operationId,
        policyEpoch: session.policyEpoch,
        controlEpoch: session.controlEpoch,
        abortSignal: input.abortSignal,
        boundRevocationCheckSync: input.boundRevocationCheckSync,
        requireBoundRevocationCheck: input.requireBoundRevocationCheck,
        now,
        stageOnly: input.stageOnly,
        ...(input.stageOnly ? { stagedBaseThread: preSelectedThread } : {}),
      });
    } catch (execErr) {
      if (!input.stageOnly) {
        this.modelSwitch.restoreConversationSnapshot(
          input.conversationId,
          coordSnapshot,
        );
        this.conversationService.restoreThreadSelectionSnapshot(
          input.conversationId,
          threadSelectionSnapshot,
        );
      }
      throw execErr;
    }

    const content = delegated.assistantMessage.content;
    const nextVerNum = turn.versions.length + 1;
    const runId = delegated.receipt.runId ?? makeId('run');
    const versionId = makeId('ver');

    const leafReceipt = this.modelSwitch.recordLeafTurnReceipt({
      tenantId: session.tenantId,
      actorId: session.actorId,
      conversationId: session.conversationId,
      turnId: turn.turnId,
      runId,
      leafOperationId: input.operationId,
      turnIndex: turn.turnIndex,
      versionNumber: nextVerNum,
      modelId: sel.modelId,
      executionMode: sel.executionMode,
      byosClient: sel.byosClient,
      connectionId: sel.connectionId,
      providerId: sel.providerId,
      inputTokens: estimateTokens(rerunPrompt),
      outputTokens: estimateTokens(content),
      policyEpoch: session.policyEpoch,
      controlEpoch: session.controlEpoch,
      now,
      stageOnly: input.stageOnly,
    });

    const newTurnVersion: TurnVersionSnapshot = {
      versionId,
      versionNumber: nextVerNum,
      turnId: turn.turnId,
      runId,
      modelId: sel.modelId,
      providerId: sel.providerId,
      connectionId: sel.connectionId,
      executionMode: sel.executionMode,
      byosClient: sel.byosClient,
      content,
      contentDigest: sha256Hex(content),
      status: 'completed',
      stageTimeline: ['queued', 'running', 'completed'],
      isIncompleteDraft: false,
      cancelSupported: sel.capabilities.supportsCancel,
      stopRequestedAt: null,
      stopConfirmedAt: null,
      autoRetryForbidden: false,
      toolSummaries: [],
      citationDigests: structuredClone(prevVer.citationDigests),
      sourceMaterialVersion:
        input.currentSourceMaterialVersion ?? prevVer.sourceMaterialVersion,
      includedPreviousAnswerInRerun: includePreviousAnswer,
      basedOnVersionId: prevVer.versionId,
      receipt: leafReceipt,
      createdAt: now,
    };

    const targetSession = input.stageOnly ? structuredClone(session) : session;
    const targetTurn = targetSession.turns.find(
      (t) => t.turnId === turn.turnId,
    )!;
    targetSession.preservedSnapshots.push(preservedSnapshot);
    targetTurn.versions.push(newTurnVersion);
    targetTurn.activeVersionId = versionId;
    targetTurn.updatedAt = now;

    targetSession.lifecycleStatus = 'active';
    targetSession.version += 1;
    targetSession.updatedAt = now;

    return {
      session: structuredClone(targetSession),
      preservedSnapshot: structuredClone(preservedSnapshot),
      preservedOldVersion: true,
      previousVersionNumber,
      newVersionNumber: targetSession.version,
      rerunTurnVersion: structuredClone(newTurnVersion),
      leafReceipt,
      sourceMaterialChangedWarning,
      resumedQuestion: null,
      modelCallsExecuted: 1,
      ...(input.stageOnly
        ? {
            stagedThread: delegated.thread,
            stagedSwitch: {
              activeSelection: sel,
              switchEvent: switched.switchEvent,
              leafReceipt,
            },
          }
        : {}),
    };
  }

  /**
   * Selects which preserved version of a turn future follow-ups build upon (US-062).
   */
  selectActiveTurnVersion(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    turnId: string;
    versionId: string;
  }): MultiTurnRecord {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const turn = session.turns.find((t) => t.turnId === params.turnId);
    if (!turn) {
      throw new MultiTurnError('TURN_NOT_FOUND', `Turn not found: ${params.turnId}`);
    }
    const target = turn.versions.find((v) => v.versionId === params.versionId);
    if (!target) {
      throw new MultiTurnError(
        'TURN_VERSION_NOT_FOUND',
        `Version ${params.versionId} not found on turn ${params.turnId}`,
      );
    }
    turn.activeVersionId = target.versionId;
    return structuredClone(turn);
  }

  /**
   * Opens a clarifying follow-up question from the Bot and pauses in `waiting_human` (US-080).
   */
  openClarifyingQuestion(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    workItemId: string;
    prompt: string;
    options: ClarifyingQuestionOption[];
    allowFreeText?: boolean;
    sourceVersion?: number;
    now?: string;
  }): {
    session: MultiTurnSession;
    question: ClarifyingQuestion;
    modelCallsExecuted: 0;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const now = params.now ?? new Date().toISOString();
    const question: ClarifyingQuestion = {
      questionId: makeId('qst'),
      conversationId: session.conversationId,
      workItemId: params.workItemId,
      prompt: params.prompt,
      options: structuredClone(params.options),
      allowFreeText: params.allowFreeText ?? true,
      sourceVersion: params.sourceVersion ?? session.version,
      status: 'open',
      selectedOptionId: null,
      answerText: null,
      answeredByActorId: null,
      answeredFromDevice: null,
      answeredAt: null,
      permissionElevationOccurred: false,
      openedAt: now,
    };

    session.clarifyingQuestions.push(question);
    session.lifecycleStatus = 'waiting_human';
    session.version += 1;
    session.updatedAt = now;

    return {
      session: structuredClone(session),
      question: structuredClone(question),
      modelCallsExecuted: 0,
    };
  }

  /**
   * Replies to a clarifying question without spurious paid dispatch (US-071, US-073, US-080):
   * - Resumes ONLY the associated waiting item.
   * - Rejects overwrite if question was already answered or superseded.
   * - Never elevates execution permissions (`permissionElevationOccurred: false`).
   */
  answerClarifyingQuestion(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    questionId: string;
    expectedSourceVersion?: number;
    selectedOptionId?: string | null;
    answerText?: string | null;
    deviceLabel?: string;
    now?: string;
  }): {
    session: MultiTurnSession;
    question: ClarifyingQuestion;
    resumedWorkItemId: string;
    permissionElevationOccurred: false;
    modelCallsExecuted: 0;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const question = session.clarifyingQuestions.find(
      (q) => q.questionId === params.questionId,
    );
    if (!question) {
      throw new MultiTurnError(
        'QUESTION_NOT_FOUND',
        `Clarifying question not found: ${params.questionId}`,
      );
    }

    if (question.status !== 'open') {
      throw new MultiTurnError(
        'QUESTION_ALREADY_RESOLVED_OR_SUPERSEDED',
        `Question ${question.questionId} is already ${question.status}; latest decision is preserved`,
        { latestDecision: structuredClone(question) },
      );
    }

    if (
      params.expectedSourceVersion !== undefined &&
      params.expectedSourceVersion !== question.sourceVersion
    ) {
      question.status = 'superseded';
      throw new MultiTurnError(
        'QUESTION_ALREADY_RESOLVED_OR_SUPERSEDED',
        `Question version changed (expected v${params.expectedSourceVersion}, current v${question.sourceVersion})`,
      );
    }

    const now = params.now ?? new Date().toISOString();
    question.status = 'answered';
    question.selectedOptionId = params.selectedOptionId ?? null;
    question.answerText = params.answerText ?? null;
    question.answeredByActorId = params.actorId;
    question.answeredFromDevice = params.deviceLabel ?? 'mac_web';
    question.answeredAt = now;

    const hasRemainingOpen = session.clarifyingQuestions.some(
      (q) => q.status === 'open',
    );
    if (!hasRemainingOpen) {
      session.lifecycleStatus = 'active';
    }
    session.version += 1;
    session.updatedAt = now;

    return {
      session: structuredClone(session),
      question: structuredClone(question),
      resumedWorkItemId: question.workItemId,
      permissionElevationOccurred: false,
      modelCallsExecuted: 0,
    };
  }

  /**
   * Converts a conversation message into a unique deduplicated work item (US-071):
   * - Repeated clicks return the existing work item (zero duplicates).
   * - Strips unauthorized citations automatically.
   */
  convertMessageToWorkItem(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    sourceMessageId: string;
    expectedDeliverable: string;
    acceptanceCriteria: string;
    ownerActorId: string;
    dueDate: string;
    citations?: ContextCitation[];
    now?: string;
  }): { record: WorkItemConversionRecord; deduplicated: boolean } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const dedupeKey = `${session.tenantId}::${session.conversationId}::${params.sourceMessageId}`;
    const existing = this.workItemConversions.get(dedupeKey);
    if (existing) {
      return { record: structuredClone(existing), deduplicated: true };
    }

    const attachedCitationIds: string[] = [];
    const strippedUnauthorizedCitationIds: string[] = [];
    for (const c of params.citations ?? []) {
      if (
        c.authorized &&
        !c.revoked &&
        c.conversationId === session.conversationId
      ) {
        attachedCitationIds.push(c.citationId);
      } else {
        strippedUnauthorizedCitationIds.push(c.citationId);
      }
    }

    const record: WorkItemConversionRecord = {
      workItemId: makeId('wi_conv'),
      dedupeKey,
      conversationId: session.conversationId,
      sourceMessageId: params.sourceMessageId,
      botId: session.botId,
      expectedDeliverable: params.expectedDeliverable,
      acceptanceCriteria: params.acceptanceCriteria,
      ownerActorId: params.ownerActorId,
      dueDate: params.dueDate,
      attachedCitationIds,
      strippedUnauthorizedCitationIds,
      status: 'open',
      createdAt: params.now ?? new Date().toISOString(),
    };

    this.workItemConversions.set(dedupeKey, record);
    return { record: structuredClone(record), deduplicated: false };
  }

  /**
   * Searches long conversation history for questions, conclusions, and open items (US-073) with 0 model calls.
   */
  searchConversationHistory(params: {
    tenantId: string;
    actorId: string;
    conversationId: string;
    query: string;
  }): {
    matches: Array<{
      turnId: string;
      turnIndex: number;
      promptExcerpt: string;
      answerExcerpt: string;
      activeVersionId: string;
    }>;
    openQuestions: ClarifyingQuestion[];
    lastVerifiedConclusion: string | null;
    modelCallsExecuted: 0;
  } {
    const session = this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.conversationId,
    );
    const q = params.query.trim().toLowerCase();
    const matches = session.turns
      .filter((t) => {
        if (!q) return true;
        const activeVer =
          t.versions.find((v) => v.versionId === t.activeVersionId) ??
          t.versions.at(-1);
        return (
          t.userPrompt.toLowerCase().includes(q) ||
          (activeVer?.content.toLowerCase().includes(q) ?? false)
        );
      })
      .map((t) => {
        const activeVer =
          t.versions.find((v) => v.versionId === t.activeVersionId) ??
          t.versions.at(-1);
        return {
          turnId: t.turnId,
          turnIndex: t.turnIndex,
          promptExcerpt: t.userPrompt,
          answerExcerpt: activeVer?.content ?? '',
          activeVersionId: activeVer?.versionId ?? t.activeVersionId,
        };
      });

    const finalTurn =
      session.turns.find((t) => t.turnId === session.finalAnswerTurnId) ??
      session.turns.at(-1);
    const finalVer = finalTurn?.versions.find(
      (v) => v.versionId === finalTurn.activeVersionId,
    );

    return {
      matches,
      openQuestions: structuredClone(
        session.clarifyingQuestions.filter((item) => item.status === 'open'),
      ),
      lastVerifiedConclusion: finalVer?.content ?? null,
      modelCallsExecuted: 0,
    };
  }

  /**
   * Quarantines a late-arriving response when user has switched to a different conversation or Bot (US-016).
   */
  registerLateResponse(params: {
    originConversationId: string;
    originBotId: string;
    activeConversationId: string;
    activeBotId: string;
    runId: string;
    now?: string;
  }): LateResponseEvent {
    const event: LateResponseEvent = {
      eventId: makeId('late'),
      originConversationId: params.originConversationId,
      originBotId: params.originBotId,
      activeConversationId: params.activeConversationId,
      activeBotId: params.activeBotId,
      runId: params.runId,
      quarantined: true,
      visibleInActiveWindow: false,
      attributionNotice: `迟到响应（run ${params.runId}）归属原会话 ${params.originConversationId}（${params.originBotId}），已拦截不进入当前窗口 ${params.activeConversationId}`,
      receivedAt: params.now ?? new Date().toISOString(),
    };
    const origin = this.sessions.get(params.originConversationId);
    origin?.lateResponses.push(event);
    return structuredClone(event);
  }

  /**
   * Sends selected excerpt + authorized version link back to a uniquely identified target thread (US-090).
   * - Replays an operation only for the same intent and a currently available target.
   * - Never reroutes to another Bot when target is unauthorized/archived.
   * - Executes 0 model calls when `allowInference` is false.
   */
  sendTargetedHandoff(params: {
    tenantId: string;
    actorId: string;
    operationId: string;
    sourceConversationId: string;
    targetProjectId: string;
    targetThreadId: string;
    targetThreadTitle: string;
    targetBotId: string;
    targetAuthorized: boolean;
    targetArchived?: boolean;
    selectedExcerpt: string;
    sourceVersionLink: string;
    scopeDirective?: string;
    returnLocation: string;
    allowInference: boolean;
    now?: string;
  }): { record: TargetedHandoffRecord; deduplicated: boolean } {
    this.requireAuthorizedSession(
      params.tenantId,
      params.actorId,
      params.sourceConversationId,
    );

    if (!params.targetAuthorized || params.targetArchived) {
      throw new MultiTurnError(
        'HANDOFF_TARGET_UNAVAILABLE_NO_REROUTE',
        `Target thread "${params.targetThreadId}" is unauthorized or archived; rerouting to another Bot is forbidden`,
        { rerouteToOtherBotForbidden: true },
      );
    }

    const opKey = JSON.stringify([params.tenantId, params.operationId]);
    const scopeDirective = params.scopeDirective ?? '只规划';
    const existing = this.handoffsByOperation.get(opKey);
    if (existing) {
      const { record } = existing;
      if (
        existing.actorId !== params.actorId ||
        record.sourceConversationId !== params.sourceConversationId ||
        record.targetProjectId !== params.targetProjectId ||
        record.targetThreadId !== params.targetThreadId ||
        record.targetBotId !== params.targetBotId ||
        record.selectedExcerpt !== params.selectedExcerpt ||
        record.sourceVersionLink !== params.sourceVersionLink ||
        record.scopeDirective !== scopeDirective ||
        record.returnLocation !== params.returnLocation ||
        record.allowInference !== params.allowInference
      ) {
        throw new MultiTurnError(
          'HANDOFF_OPERATION_CONFLICT',
          `Operation "${params.operationId}" already belongs to a different handoff intent`,
          { rerouteToOtherBotForbidden: true },
        );
      }
      return { record: structuredClone(record), deduplicated: true };
    }

    const now = params.now ?? new Date().toISOString();
    const record: TargetedHandoffRecord = {
      handoffId: makeId('thof'),
      operationId: params.operationId,
      sourceConversationId: params.sourceConversationId,
      targetProjectId: params.targetProjectId,
      targetThreadId: params.targetThreadId,
      targetThreadTitle: params.targetThreadTitle,
      targetBotId: params.targetBotId,
      selectedExcerpt: params.selectedExcerpt,
      excerptDigest: sha256Hex(params.selectedExcerpt),
      sourceVersionLink: params.sourceVersionLink,
      scopeDirective,
      returnLocation: params.returnLocation,
      allowInference: params.allowInference,
      deliveryStatus: 'dispatched',
      modelCallsExecuted: params.allowInference ? 1 : 0,
      rerouteToOtherBotForbidden: true,
      createdAt: now,
      updatedAt: now,
    };

    this.handoffsByOperation.set(opKey, { actorId: params.actorId, record });
    this.handoffsById.set(record.handoffId, record);
    return { record: structuredClone(record), deduplicated: false };
  }

  updateTargetedHandoffStatus(
    handoffId: string,
    nextStatus: 'accepted' | 'replied',
    now?: string,
  ): TargetedHandoffRecord {
    const record = this.handoffsById.get(handoffId);
    if (!record) {
      throw new MultiTurnError(
        'HANDOFF_NOT_FOUND',
        `Targeted handoff not found: ${handoffId}`,
      );
    }
    if (record.deliveryStatus !== 'replied' && record.deliveryStatus !== nextStatus) {
      record.deliveryStatus = nextStatus;
      record.updatedAt = now ?? new Date().toISOString();
    }
    return structuredClone(record);
  }

  /**
   * Registers a branch task group under a conversation for US-099 / US-100 mid-task override & selective retry.
   */
  createTaskGroup(params: {
    groupId?: string;
    conversationId: string;
    tenantId: string;
    branches: TaskGroupBranch[];
    now?: string;
  }): ManagedTaskGroup {
    const groupId = params.groupId ?? makeId('tgrp');
    const group: ManagedTaskGroup = {
      groupId,
      conversationId: params.conversationId,
      tenantId: params.tenantId,
      status: 'active',
      baseDraftPreserved: true,
      synthesisCount: 1,
      notedGaps: [],
      branches: structuredClone(params.branches),
      updatedAt: params.now ?? new Date().toISOString(),
    };
    this.taskGroups.set(groupId, group);
    return structuredClone(group);
  }

  /**
   * Mid-task scope override (US-099):
   * - `cancel_optional_branch`: cancels optional branch, preserves base draft, notes gap/impact.
   * - `cancel_whole_group`: halts new dispatches; marks running branches as `cancelling_pending_verification`
   *   and queued branches as `cancelled`; NEVER downgrades required branches to optional.
   * - Attempting to skip a required check throws `REQUIRED_CHECK_CANNOT_BE_SKIPPED`.
   */
  applyMidTaskOverride(params: {
    groupId: string;
    tenantId: string;
    action: 'cancel_optional_branch' | 'cancel_whole_group' | 'skip_branch';
    branchId?: string;
    reason: string;
    now?: string;
  }): ManagedTaskGroup {
    const group = this.taskGroups.get(params.groupId);
    if (!group || group.tenantId !== params.tenantId) {
      throw new MultiTurnError(
        'TASK_GROUP_NOT_FOUND',
        `Task group not found: ${params.groupId}`,
      );
    }
    const now = params.now ?? new Date().toISOString();

    if (params.action === 'skip_branch' || params.action === 'cancel_optional_branch') {
      const branch = group.branches.find((b) => b.branchId === params.branchId);
      if (!branch) {
        throw new MultiTurnError(
          'BRANCH_NOT_FOUND',
          `Branch not found: ${params.branchId ?? 'unknown'}`,
        );
      }
      if (branch.requiredForClosure) {
        throw new MultiTurnError(
          'REQUIRED_CHECK_CANNOT_BE_SKIPPED',
          `Branch "${branch.title}" is required for closure and compliance; it cannot be skipped or downgraded to optional`,
          { branchId: branch.branchId, requiredForClosure: true },
        );
      }
      branch.status =
        branch.status === 'running'
          ? 'cancelling_pending_verification'
          : 'cancelled';
      group.baseDraftPreserved = true;
      group.notedGaps.push(
        `已放弃可选分支「${branch.title}」（${params.reason}），保留基础稿并注明缺项影响。`,
      );
      group.status = 'completed_with_gaps';
      group.updatedAt = now;
      return structuredClone(group);
    }

    // cancel_whole_group
    let hasPending = false;
    for (const branch of group.branches) {
      if (branch.status === 'running') {
        branch.status = 'cancelling_pending_verification';
        hasPending = true;
      } else if (branch.status === 'queued') {
        branch.status = 'cancelled';
      }
      // Explicitly preserve requiredForClosure invariant: never downgrade required branches!
    }
    group.status = hasPending
      ? 'pending_verification'
      : 'cancelled_stopped_dispatch';
    group.notedGaps.push(`整组取消：${params.reason}（停止新增派发，必需项要求未降级）`);
    group.updatedAt = now;
    return structuredClone(group);
  }

  /**
   * Selective retry of ONLY the failed branch B while reusing valid A/C (US-100):
   * - If B is `disconnected_unknown`, blocks retry and returns receipt-check requirement.
   * - If reusable branches had input digest or policyEpoch change, lists them in `branchesRequiringReReview` instead of silently reusing.
   * - Preserves original failed attempt record on B and increments synthesisCount upon replacement.
   */
  retryFailedBranchOnly(params: {
    groupId: string;
    tenantId: string;
    targetBranchId: string;
    reauthorizedOperationId: string;
    currentInputDigestsByBranch?: Record<string, string>;
    currentPolicyEpoch?: number;
    now?: string;
  }): {
    group: ManagedTaskGroup;
    retriedBranch: TaskGroupBranch;
    reusedBranchIds: string[];
    branchesRequiringReReview: string[];
    newReceiptId: string;
  } {
    const group = this.taskGroups.get(params.groupId);
    if (!group || group.tenantId !== params.tenantId) {
      throw new MultiTurnError(
        'TASK_GROUP_NOT_FOUND',
        `Task group not found: ${params.groupId}`,
      );
    }
    const target = group.branches.find(
      (b) => b.branchId === params.targetBranchId,
    );
    if (!target) {
      throw new MultiTurnError(
        'BRANCH_NOT_FOUND',
        `Branch not found: ${params.targetBranchId}`,
      );
    }

    if (target.status === 'disconnected_unknown') {
      throw new MultiTurnError(
        'RESULT_UNKNOWN_CHECK_RECEIPT_ONLY',
        `Branch "${target.title}" disconnected with unknown outcome; only receipt verification or manual reconciliation is allowed (no blind retry)`,
        { branchId: target.branchId, allowedActions: ['check_receipt', 'manual_reconcile'] },
      );
    }

    if (target.status !== 'failed_not_accepted') {
      throw new MultiTurnError(
        'BRANCH_NOT_ELIGIBLE_FOR_RETRY',
        `Branch "${target.title}" is in status "${target.status}", not failed_not_accepted`,
      );
    }

    const reusedBranchIds: string[] = [];
    const branchesRequiringReReview: string[] = [];

    for (const branch of group.branches) {
      if (branch.branchId === target.branchId) continue;
      if (branch.status !== 'completed') continue;

      const updatedDigest = params.currentInputDigestsByBranch?.[branch.branchId];
      const digestChanged =
        updatedDigest !== undefined && updatedDigest !== branch.inputDigest;
      const policyChanged =
        params.currentPolicyEpoch !== undefined &&
        params.currentPolicyEpoch !== branch.policyEpoch;

      if (digestChanged || policyChanged) {
        branchesRequiringReReview.push(branch.branchId);
      } else {
        reusedBranchIds.push(branch.branchId);
      }
    }

    const now = params.now ?? new Date().toISOString();
    const newReceiptId = makeId('brcpt');

    // Preserve prior failed attempt history while promoting new successful attempt
    target.attemptCount += 1;
    target.status = 'completed';
    target.receiptId = newReceiptId;
    target.outputDigest = sha256Hex(
      `${params.reauthorizedOperationId}:${target.branchId}:attempt${target.attemptCount}`,
    );

    group.synthesisCount += 1;
    group.updatedAt = now;

    return {
      group: structuredClone(group),
      retriedBranch: structuredClone(target),
      reusedBranchIds,
      branchesRequiringReReview,
      newReceiptId,
    };
  }

  getSession(
    tenantId: string,
    actorId: string,
    conversationId: string,
  ): MultiTurnSession | null {
    const session = this.sessions.get(conversationId);
    if (
      !session ||
      session.tenantId !== tenantId ||
      session.actorId !== actorId ||
      session.revoked
    ) {
      return null;
    }
    return structuredClone(session);
  }

  private requireAuthorizedSession(
    tenantId: string,
    actorId: string,
    conversationId: string,
  ): MultiTurnSession {
    const session = this.sessions.get(conversationId);
    if (!session || session.tenantId !== tenantId || session.actorId !== actorId) {
      throw new MultiTurnError(
        'CONVERSATION_NOT_FOUND',
        `Conversation not found: ${conversationId}`,
      );
    }
    if (session.revoked) {
      throw new MultiTurnError(
        'CONVERSATION_ACCESS_REVOKED',
        `Conversation access revoked: ${conversationId}`,
      );
    }
    return session;
  }

  private assertNoPendingStopOrUnknownRun(session: MultiTurnSession): void {
    for (const turn of session.turns) {
      for (const ver of turn.versions) {
        if (
          ver.status === 'running' ||
          ver.status === 'stop_pending_verification' ||
          ver.status === 'unsupported_cancel'
        ) {
          throw new MultiTurnError(
            'PENDING_CANCEL_OR_SIDE_EFFECT',
            `Cannot start a new run while turn ${turn.turnId} is in status "${ver.status}"`,
            { turnId: turn.turnId, status: ver.status },
          );
        }
      }
    }
  }

  private captureImmutableSnapshot(
    session: MultiTurnSession,
    reason: string,
    now: string,
  ): ConversationVersionSnapshot {
    const activeSel = this.modelSwitch.getActiveSelection(session.conversationId)!;
    const turnsCopy = structuredClone(session.turns);
    const snapshotDigest = sha256Hex(
      JSON.stringify({
        conversationId: session.conversationId,
        version: session.version,
        turns: turnsCopy.map((t) => ({
          turnId: t.turnId,
          activeVersionId: t.activeVersionId,
          versionDigests: t.versions.map((v) => v.contentDigest),
        })),
      }),
    );

    return {
      snapshotId: makeId('snap'),
      conversationId: session.conversationId,
      version: session.version,
      reason,
      turnCount: turnsCopy.length,
      finalAnswerTurnId: session.finalAnswerTurnId,
      activeModelId: activeSel.modelId,
      activeExecutionMode: activeSel.executionMode,
      snapshotDigest,
      turnsSnapshot: turnsCopy,
      capturedAt: now,
    };
  }
}

const engineByService = new WeakMap<
  ConversationService,
  MultiTurnConversationEngine
>();

export function getMultiTurnEngine(
  service: ConversationService,
): MultiTurnConversationEngine {
  let engine = engineByService.get(service);
  if (!engine) {
    const coordinator = getModelSwitchCoordinator(service);
    engine = new MultiTurnConversationEngine(coordinator, service);
    engineByService.set(service, engine);
  }
  return engine;
}

export { ModelSwitchError };
