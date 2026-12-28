import { z } from 'zod';
import type {
  AgentRevision,
  BotRecord,
} from '@contracts/agents';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';

export type AgentSourceKind = 'template' | 'blank' | 'natural_language_draft';

export type AgentAuthorizationStatus =
  | 'unauthorized'
  | 'pending_reauthorization'
  | 'authorized';

export type AgentExecutionReadiness =
  | 'not_ready'
  | 'needs_authorization'
  | 'needs_channel_config'
  | 'ready_internal_only'
  | 'ready_controlled_production'
  | 'blocked_paused_or_deactivated'
  | 'blocked_by_policy';

/**
 * Strictly decouples configuration persistence, authorization state,
 * and runtime execution readiness (US-011 / US-012 / US-020).
 */
export interface AgentStateSeparation {
  configSaved: boolean;
  authorizationStatus: AgentAuthorizationStatus;
  executionReadiness: AgentExecutionReadiness;
  eligibilityReason: string | null;
}

export interface BotProvenance {
  originKind: AgentSourceKind | 'zero_inheritance_clone';
  sourceTemplateId: string | null;
  sourceTemplateVersion: number | null;
  clonedFromBotId: string | null;
  clonedFromRevisionId: string | null;
  clonedFromDisplayName: string | null;
  provenanceBadge: string;
}

/**
 * Runtime state attached to a specific Bot instance.
 * ALL fields here MUST be strictly stripped on zero-inheritance clone (#05 / US-011 / US-111).
 */
export interface BotSensitiveRuntimeBindings {
  activeGrantIds: string[];
  customerInstructions: string | null;
  conversationHistoryTurnIds: string[];
  credentialRefs: string[];
  linkedOpportunityIds: string[];
  pendingLateFeeCents: number;
  lateFeeNote: string | null;
}

export interface BotAuditEntry {
  auditId: string;
  botId: string;
  tenantId: string;
  actorId: string;
  action:
    | 'bot_created_from_template'
    | 'bot_created_independent_instance'
    | 'bot_created_blank'
    | 'bot_created_from_nl_draft'
    | 'revision_published'
    | 'bot_authorized'
    | 'preferred_channel_saved'
    | 'preferred_channel_invalidated'
    | 'bot_paused'
    | 'bot_resumed'
    | 'bot_deactivated'
    | 'bot_cloned_zero_inheritance'
    | 'late_write_rejected'
    | 'restricted_reference_blocked';
  executionMode: ExecutionMode;
  internalSelfUseNotice: string | null;
  summary: string;
  revisionId: string | null;
  policyEpoch: number;
  recordedAt: string;
}

export interface BotInstanceAggregate {
  bot: BotRecord;
  canonicalIdentity: string;
  sourceKind: AgentSourceKind;
  activeRevision: AgentRevision;
  revisions: AgentRevision[];
  outputFormat: string;
  requiresOpportunity: boolean;
  channelConfigured: boolean;
  stateSeparation: AgentStateSeparation;
  provenance: BotProvenance;
  runtimeBindings: BotSensitiveRuntimeBindings;
  preferredExecutionMode: ExecutionMode;
  preferredChannelVersion: number;
  preferredChannelStatus: 'available' | 'invalidated';
  preferredChannelInvalidReason: string | null;
  /** Bound execution channel snapshot for existing tasks (US-020: never mutated by future preference saves). */
  existingTaskChannelBindings: Array<{
    taskId: string;
    executionMode: ExecutionMode;
    boundAt: string;
  }>;
  auditTrail: BotAuditEntry[];
}

export interface NaturalLanguageBotDraft {
  draftId: string;
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  naturalLanguagePrompt: string;
  suggestedDisplayName: string;
  suggestedSystemPrompt: string;
  suggestedOutputFormat: string;
  suggestedOutputExample: string;
  suggestedAllowedTools: string[];
  excludedUnauthorizedTools: Array<{
    tool: string;
    reason: string;
  }>;
  defaultExecutionMode: ExecutionMode;
  previewOnly: true;
  saved: false;
  autoAuthorized: false;
  requiresExplicitSave: true;
  configGenerationBillingAccount: 'config_setup_metering';
  workExecutionBillingAccount: 'work_execution_metering';
  estimatedConfigCostCents: number;
  internalSelfUseNotice: string | null;
  createdAt: string;
}

export interface ZeroInheritanceCloneResult {
  clonedBot: BotInstanceAggregate;
  sourceBotId: string;
  sourceRevisionId: string;
  inheritedPermissionsCount: 0;
  inheritedHistoryCount: 0;
  inheritedCredentialsCount: 0;
  inheritedCustomerInstructionsCount: 0;
  inheritedLinkedOpportunitiesCount: 0;
  requiresFreshAuthorization: true;
  provenanceBadge: string;
  strippedSummary: {
    strippedGrantCount: number;
    strippedHistoryCount: number;
    strippedCredentialCount: number;
    strippedCustomerInstructions: boolean;
    strippedOpportunityCount: number;
  };
}

export interface ConnectedCapabilityChannel {
  channelId: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
  executionMode: ExecutionMode;
  displayName: string;
  categoryLabel: string;
  connectionStatus: 'connected' | 'ready_to_configure' | 'unavailable';
  externalCustomerDeliveryAllowed: boolean;
  retryInterceptionSupported: boolean;
  rawProviderCaptureEnabled: boolean;
  autoConnectForbidden: true;
  silentFallbackForbidden: true;
  explicitReauthRequiredOnSwitch: true;
  notice: string;
  models: string[];
}

export const CONNECTED_CAPABILITY_CHANNELS: readonly ConnectedCapabilityChannel[] =
  [
    {
      channelId: 'byos_internal_self_use',
      executionMode: 'byos_internal_self_use',
      displayName: '内部自用订阅路径（本地官方客户端）',
      categoryLabel: '仅限内部自用',
      connectionStatus: 'connected',
      externalCustomerDeliveryAllowed: false,
      retryInterceptionSupported: false,
      rawProviderCaptureEnabled: false,
      autoConnectForbidden: true,
      silentFallbackForbidden: true,
      explicitReauthRequiredOnSwitch: true,
      notice: INTERNAL_SELF_USE_NOTICE,
      models: ['本地官方订阅默认模型（内部自用）'],
    },
    {
      channelId: 'byok',
      executionMode: 'byok',
      displayName: '企业自有密钥路径（受控企业通道）',
      categoryLabel: '正式受控路径',
      connectionStatus: 'ready_to_configure',
      externalCustomerDeliveryAllowed: true,
      retryInterceptionSupported: true,
      rawProviderCaptureEnabled: true,
      autoConnectForbidden: true,
      silentFallbackForbidden: true,
      explicitReauthRequiredOnSwitch: true,
      notice:
        '企业自有密钥正式路径：保留原始供应商凭据采集与逐次撤权闸口，须显式配置并授权后启用，禁止静默自动连接。',
      models: ['企业获准通用模型 A', '企业获准长文本模型 B'],
    },
    {
      channelId: 'n1x_vllm',
      executionMode: 'n1x_vllm',
      displayName: '内网私有算力路径（本地私有化推理）',
      categoryLabel: '保密资料留内网',
      connectionStatus: 'ready_to_configure',
      externalCustomerDeliveryAllowed: true,
      retryInterceptionSupported: true,
      rawProviderCaptureEnabled: true,
      autoConnectForbidden: true,
      silentFallbackForbidden: true,
      explicitReauthRequiredOnSwitch: true,
      notice:
        '内网私有算力正式路径：保密材料不出内网，保留逐次撤权与完整运行回执，须显式授权绑定后使用。',
      models: ['内网私有推理模型（本地部署）'],
    },
  ];

export type RestrictedReferenceKind =
  | 'public_note'
  | 'stage04_only_asset'
  | 'restricted_summary'
  | 'stale_file_link';

export interface SubmittedBotReference {
  referenceId: string;
  kind: RestrictedReferenceKind;
  /** Sensitive title is NEVER echoed back in rejection messages for restricted items. */
  internalTitle?: string;
  midFlightRevoked?: boolean;
}

export interface BotReferenceGuardDecision {
  allowed: boolean;
  blockedReferenceIds: string[];
  blockedReasons: string[];
  recommendedWorkflowNotice: string | null;
  leakedRestrictedTitles: false;
}

export const BotReferenceGuardInputSchema = z.object({
  references: z.array(
    z.object({
      referenceId: z.string().min(1).max(128),
      kind: z.enum([
        'public_note',
        'stage04_only_asset',
        'restricted_summary',
        'stale_file_link',
      ]),
      internalTitle: z.string().max(200).optional(),
      midFlightRevoked: z.boolean().optional(),
    }),
  ),
});

export type AgentDomainErrorCode =
  | 'BOT_NOT_FOUND'
  | 'TEMPLATE_NOT_FOUND'
  | 'BOT_IMPERSONATION_REJECTED'
  | 'BOT_VALIDATION_FAILED'
  | 'BOT_PRECONDITION_MISMATCH'
  | 'BOT_DEACTIVATED'
  | 'BOT_PAUSED_LATE_WRITE_REJECTED'
  | 'BOT_UNRECONCILED_LATE_FEE'
  | 'BOT_UNAUTHORIZED_EXECUTION'
  | 'BOT_DELEGATION_ISOLATION_VIOLATION'
  | 'BOT_ZERO_INHERITANCE_VIOLATION';

export class AgentDomainError extends Error {
  readonly code: AgentDomainErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 412 | 422;
  readonly fieldErrors?: Record<string, string>;
  readonly preservedDraft?: Record<string, unknown>;

  constructor(params: {
    code: AgentDomainErrorCode;
    message: string;
    httpStatus: 403 | 404 | 409 | 412 | 422;
    fieldErrors?: Record<string, string>;
    preservedDraft?: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = 'AgentDomainError';
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.fieldErrors = params.fieldErrors;
    this.preservedDraft = params.preservedDraft;
  }
}
