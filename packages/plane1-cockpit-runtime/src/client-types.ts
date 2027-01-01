import type { Ip01CockpitStatus, Ip01MessageScope, Ip01SourcePointer } from '../../plane1-cockpit-ui/src/types';
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure browser/HTTP client types for Plane 1 Thin Hosts (Web `/cockpit` and
 * Tauri `OpcOrbit Desktop`). Strictly ZERO imports of Node built-ins or local
 * CLI/browser/worktree/quota driver packages so frontend bundles stay 100%
 * pure HTTP/SSE clients (`R4-01` clean).
 */

import type {
  BrowserOpsState,
  CockpitEngineId,
  CockpitMessage,
  DiffFileItem,
  DiffLineAnnotation,
  EngineOption,
  EngineSelection,
  ExecutionMode,
  NeedsYouDecisionItem,
  PersistentBotItem,
  QuotaBucketItem,
  SessionSummaryItem,
  SingleActiveOwnership,
  WorktreeItem,
} from '../../plane1-cockpit-ui/src/index';

export const PLANE1_SESSION_TOKEN_HEADER = 'x-opcorbit-session-token' as const;
export const PLANE1_DISABLE_DEFAULT_SESSION_HEADER = 'x-opcorbit-disable-default-session' as const;
export const PLANE1_CSRF_HEADER = 'x-opcorbit-csrf' as const;
export const PLANE1_HUMAN_CONFIRM_TOKEN_HEADER =
  'x-opcorbit-human-confirm-token' as const;

export const IP01_INTERNAL_MODE = 'byos_internal_self_use';
export const IP01_INTERNAL_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';

export const IP01_VIEWS = [
  'story_review', 'today', 'project', 'bot_chat', 'history', 'favorites', 'drafts',
  'workspace', 'focus', 'diff', 'terminal', 'browser', 'needs_you', 'command_palette', 'preview_details', 'review_reports',
] as const;
export type Ip01View = (typeof IP01_VIEWS)[number];

export type Ip01Role = 'owner' | 'reviewer';

export interface Ip01HealthStatus extends Ip01CockpitStatus {
  readonly deploymentId: string;
  readonly mode: typeof IP01_INTERNAL_MODE;
  readonly notice: typeof IP01_INTERNAL_NOTICE;
  readonly retryInterceptionSupported: false;
  readonly externalCustomerDeliveryBlocked: true;
}

export interface Plane1ClientHealthResponse {
  readonly ok: true;
  readonly plane: 'plane1';
  readonly ip01?: Ip01HealthStatus;
  readonly wb30Enabled?: boolean;
  readonly wb30LiveByosEnabled?: boolean;
  readonly executionMode: ExecutionMode;
  readonly formalExecutorReady?: {
    readonly byok: boolean;
    readonly n1x_vllm: boolean;
  };
  readonly host: string;
  readonly port: number;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly activeRunCount: number;
  readonly uptimeMs: number;
  readonly serverTime: string;
  readonly packagesWired: readonly string[];
}

export interface Plane1ClientQuotaResponse {
  readonly ok: true;
  readonly quotaRefresh?: {
    readonly state: 'idle' | 'refreshing' | 'ready' | 'degraded';
    readonly refreshing: boolean;
    readonly stale: boolean;
    readonly lastCompletedAt: string | null;
    readonly collectorErrors: Partial<Record<'agy' | 'grok' | 'codex', string>>;
  };
  readonly snapshot?: { readonly buckets: readonly {
    readonly sourceCli: string;
    readonly providerFamily: string;
    readonly usedPercent: number;
  }[] };
  readonly buckets: readonly QuotaBucketItem[];
  readonly singleActiveOwnership: SingleActiveOwnership;
}

export interface Plane1ClientBotsResponse {
  readonly ok: true;
  readonly bots: readonly PersistentBotItem[];
  readonly engines: readonly EngineOption[];
  readonly defaultEngineSelection: EngineSelection;
}

export interface Plane1WorktreesResponse {
  readonly ok: true;
  readonly worktrees: readonly WorktreeItem[];
  readonly repos: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly rootPath: string;
    readonly defaultBranch: string;
  }>;
}

export interface Plane1DiffResponse {
  readonly ok: true;
  readonly worktreeId: string;
  readonly files: readonly DiffFileItem[];
  readonly annotations: readonly DiffLineAnnotation[];
}

export interface Plane1ClientDecisionsResponse {
  readonly ok: true;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly decisions: readonly NeedsYouDecisionItem[];
}

export interface Plane1MessagesResponse {
  readonly sourceLinksByMessageId?: readonly [string, Ip01SourcePointer][];
  readonly sourceScope?: Ip01MessageScope | null;
  readonly ok: true;
  readonly botId: string | null;
  readonly messages: readonly CockpitMessage[];
  readonly sessions: readonly SessionSummaryItem[];
}

export interface Plane1BrowserPreviewResponse {
  readonly ok: true;
  readonly sessionId: string;
  readonly browserOps: BrowserOpsState;
}

export interface Plane1ClientStreamEvent {
  readonly type: string;
  readonly delta?: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}

export interface Plane1ClientTurnSsePayload {
  readonly runId: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly event: Plane1ClientStreamEvent;
}

export interface WorkspaceIndex {
  projectId: string;
  preferenceScope: string;
  threads: Array<{ conversationId: string; botId: string; title: string; updatedAt: string }>;
  work: Array<{ conversationId: string; botId: string; workItemId: string; title: string;
    revision: number; originalMessageId: string; currentMessageId: string; updatedAt: string }>;
}

/**
 * Public non-sensitive bootstrap metadata embedded in `GET /` HTML.
 * Strictly NEVER contains `sessionToken` or `humanConfirmToken` (passed out-of-band
 * via Tauri IPC / Web BFF / test init script).
 */
export interface Plane1HostBootstrapConfig {
  readonly apiBaseUrl: string;
  readonly ip01Reports?: boolean;
  readonly ip01Preview?: boolean;
  readonly webWorkspace?: { readonly displayName: string; readonly projectName?: string };
  readonly executionMode: ExecutionMode;
  readonly initialBotId: string | null;
  readonly initialWorktreeId: string | null;
  readonly initialBrowserSessionId: string;
  readonly initialBrowserTargetUrl: string | null;
}

/**
 * Out-of-band session token bridge ONLY. Strictly excludes `humanConfirmToken`
 * so ordinary read/write session tokens are never co-located with high-risk
 * human confirmation credentials.
 */
export interface Plane1HostBridge {
  readonly getSessionToken: () => string;
}

export interface Plane1HumanConfirmContext {
  readonly action: 'browser_irreversible' | 'pr_merge';
  readonly actionId: string;
  readonly sessionId: string;
  readonly target?: string;
  readonly summary?: string;
}

export type Plane1HumanConfirmProvider = (
  context: Plane1HumanConfirmContext,
) => Promise<string | null> | string | null;

/**
 * Independent high-risk human confirmation bridge (e.g., Tauri native confirmation
 * dialog IPC `confirm_human_action` or dedicated interactive confirmation flow).
 * Kept strictly separate from `Plane1HostBridge` / `sessionToken`.
 */
export interface Plane1HumanConfirmBridge {
  readonly requestHumanConfirmToken: Plane1HumanConfirmProvider;
}

export interface Plane1CockpitClientState {
  readonly ip01?: Ip01HealthStatus;
  readonly sourceLinksByMessageId?: readonly [string, Ip01SourcePointer][];
  readonly activeSourceScope?: Ip01MessageScope | null;
  readonly sourceTarget?: Ip01SourcePointer | null;
  readonly executionMode: ExecutionMode;
  readonly bots: readonly PersistentBotItem[];
  readonly activeBotId: string | null;
  readonly worktrees: readonly WorktreeItem[];
  readonly activeWorktreeId: string | null;
  readonly sessions: readonly SessionSummaryItem[];
  readonly quotaRefresh?: Plane1ClientQuotaResponse['quotaRefresh'];
  readonly measuredQuota?: readonly string[];
  readonly wb30LiveByosEnabled?: boolean;
  readonly quotas: readonly QuotaBucketItem[];
  readonly singleActiveOwnership: SingleActiveOwnership;
  readonly engines: readonly EngineOption[];
  readonly engineSelection: EngineSelection;
  readonly messages: readonly CockpitMessage[];
  readonly decisions: readonly NeedsYouDecisionItem[];
  readonly diffFiles: readonly DiffFileItem[];
  readonly diffAnnotations: readonly DiffLineAnnotation[];
  readonly browserOps: BrowserOpsState | null;
  readonly isTurnRunning: boolean;
  readonly activeRunId: string | null;
  readonly lastRevocationReason: string | null;
  readonly errorMessage: string | null;
}

export type Plane1CockpitStateListener = (state: Plane1CockpitClientState) => void;

export interface Plane1EngineSwitchEvent {
  readonly engine: CockpitEngineId;
  readonly model: string;
  readonly effort: EngineSelection['effort'];
}

// ---------------------------------------------------------------------------
// WB30 Typed Client Response Envelope & Pure Contract Re-exports (Browser-Safe)
// ---------------------------------------------------------------------------

import type {
  Wb30Error,
  Wb30ErrorCode,
} from './wb30/core/contracts.ts';

export type Wb30ClientErrorCode = Wb30ErrorCode | 'NETWORK_ERROR' | 'HTTP_ERROR';

export interface Wb30ClientError {
  readonly code: Wb30ClientErrorCode;
  readonly httpStatus: number;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly currentRevision?: string | null;
  readonly operationId?: string;
}

/**
 * Explicit typed HTTP response envelope for `/api/plane1/ip01/wb30/**`.
 * Always preserves exact HTTP status and distinct error codes (NEVER collapses
 * 409 variants such as REVISION_CONFLICT / IDEMPOTENCY_PAYLOAD_MISMATCH /
 * DECISION_RECEIPT_UNVERIFIED / OPERATION_PENDING into one error).
 */
export type Wb30ClientResponse<T> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly code: 'OK';
      readonly replayed?: boolean;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: Wb30ClientErrorCode;
      readonly message: string;
      readonly retryable: boolean;
      readonly error: Wb30ClientError;
    };

export type Wb30WireResponse<T> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly code: 'OK';
      readonly replayed?: boolean;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: Wb30ErrorCode;
      readonly message: string;
      readonly retryable: boolean;
      readonly error: Wb30Error;
    };

export type {
  BotCapabilities,
  BotLifecycleState,
  BotRuntimeState,
  ConfirmBotPreferenceCmd,
  CopyBotCmd,
  CopyBotResult,
  CreateArtifactCmd,
  CreateAttachmentCmd,
  CreateAttachmentResult,
  CreateBookmarkCmd,
  CreateBookmarkResult,
  CreateBotCmd,
  CreateBotPreferenceCmd,
  CreateBotPreferenceResult,
  CreateBotPreviewCmd,
  CreateBotPreviewResult,
  CreateBotResult,
  CreateBotTrialCmd,
  CreateBotTrialResult,
  CreateBranchCmd,
  CreateBranchResult,
  CreateConversationCmd,
  CreateConversationResult,
  CreatePlanTasksCmd,
  CreatePlanTasksResult,
  CreateTurnCmd,
  CreateTurnResult,
  DecisionReconcileResult,
  GetArtifactPlanResult,
  GetArtifactResult,
  GetAttachmentSelectionResult,
  GetBotAccessAuditResult,
  GetBotAccessResult,
  GetBotKnowledgeResult,
  GetBotModelResult,
  GetBotOverviewResult,
  GetBotRoleResult,
  GetBotTemplatesResult,
  GetBotUsageQuery,
  GetBotUsageResult,
  GetBotsQuery,
  GetBotsResult,
  GetConversationResult,
  GetDecisionSourceResult,
  GetHomeQuery,
  GetHomeResult,
  GetMessageEvidenceResult,
  GetPlanResult,
  GetRunResult,
  PatchBotAccessCmd,
  PatchBotAccessResult,
  PatchBotKnowledgeCmd,
  PatchBotKnowledgeResult,
  PatchBotModelCmd,
  PatchBotModelResult,
  PatchBotRoleCmd,
  PatchBotRoleResult,
  PauseBotCmd,
  PauseBotResult,
  ResumeBotCmd,
  ResumeBotResult,
  RevokeBotPreferenceCmd,
  SetDecisionDeferralCmd,
  SetDecisionDeferralResult,
  SetTaskCompletionCmd,
  SetTaskCompletionResult,
  StageContextCmd,
  StageContextResult,
  StopRunCmd,
  StopRunResult,
  UpdateBotPreferenceStateResult,
  Wb30AccessAuditEntry,
  Wb30ActorContext,
  Wb30ActorRole,
  Wb30ArtifactLinkSummary,
  Wb30ArtifactVisibility,
  Wb30AttachmentRange,
  Wb30AttachmentSelectionSpec,
  Wb30BotConfigDraft,
  Wb30BotLibraryRef,
  Wb30BotOverviewConversation,
  Wb30BotOverviewWork,
  Wb30BotPartitionRevisions,
  Wb30BotPreferenceRecord,
  Wb30BotPreviewMode,
  Wb30BotSkillAccess,
  Wb30BotSummary,
  Wb30BotTemplate,
  Wb30BotToolAccess,
  Wb30BranchSummary,
  Wb30Cmd,
  Wb30ConversationMessage,
  Wb30Error,
  Wb30ErrorCode,
  Wb30EvidenceCitation,
  Wb30ExecutionChannel,
  Wb30HomeBrief,
  Wb30HomeDecisionItem,
  Wb30HomeDecisionState,
  Wb30HomeTaskItem,
  Wb30KnowledgeContextRef,
  Wb30MessageInput,
  Wb30OperationRecord,
  Wb30OperationState,
  Wb30PlanTaskItemIntent,
  Wb30PlanTaskItemOutcome,
  Wb30PlanTaskPreview,
  Wb30PreferenceState,
  Wb30QuoteRef,
  Wb30Receipt,
  Wb30Ref,
  Wb30RunState,
  Wb30RunStep,
  Wb30RunUsage,
  Wb30SourceLink,
  Wb30Space,
  Wb30ToolAccessMode,
  Wb30UnconfirmedSubmissionResolution,
  Wb30UsageLedgerEntry,
} from './wb30/core/contracts.ts';

export type {
  Wb30ConversationAttachmentSummary,
  Wb30ThreadConversationResult,
  Wb30ThreadRunResult,
} from './wb30/thread/service.ts';
export type {
  BotRoleDraftInput,
  CreateBotTrialInput,
  CreateBotTrialViewResult,
  GetBotRoleViewResult,
  PatchBotRoleInput,
  PatchBotRoleViewResult,
  RoleRevisionHistoryEntry,
} from './wb30/role/types.ts';
export type {
  AccessAuditEntryView,
  AccessAuditResult,
  AccessPatchResult,
  AccessSkillView,
  AccessToolView,
  AccessViewResult,
} from './wb30/access/service.ts';
export type {
  BotUsageLedgerEntry,
  BotUsageResult,
  ModelConfigResult,
  ModelConnectionStatus,
} from './wb30/model/types.ts';
export type {
  GetBotKnowledgeProjectionResult,
  GetBotPreferenceAuditResult,
} from './wb30/knowledge/service.ts';
export type { BotPreferenceAuditRecord } from './wb30/knowledge/store.ts';
