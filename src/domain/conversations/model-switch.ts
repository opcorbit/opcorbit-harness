import { randomUUID } from 'node:crypto';
import {
  ByosClientKindSchema,
  ExecutionAuditMetadataSchema,
  ExecutionModeSchema,
  INTERNAL_SELF_USE_NOTICE,
  type Actor,
  type ExecutionAuditMetadata,
  type ExecutionMode,
  type ExecutionModePolicy,
} from '@contracts/identity';
import { evaluateByosChannelPolicy } from '@/delegation/common/protocol';
import {
  ConversationDomainError,
  ConversationService,
  buildExecutionModePolicy,
  type ByosClientKind,
} from './service';

export type ModelAvailabilityStatus =
  | 'available'
  | 'missing_capability'
  | 'quota_exhausted'
  | 'missing_budget_cap'
  | 'channel_unavailable';

export type MeteringType =
  | 'byos_local_subscription'
  | 'byok_enterprise_api'
  | 'n1x_private_vllm';

export interface ModelCapabilities {
  supportsTools: boolean;
  supportsAttachments: boolean;
  supportsCancel: boolean;
}

export interface ConnectionModelEntry {
  modelId: string;
  versionOrAlias: string;
  label: string;
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  executionMode: ExecutionMode;
  byosClient?: ByosClientKind;
  meteringType: MeteringType;
  capabilities: ModelCapabilities;
  availabilityStatus: ModelAvailabilityStatus;
  unavailableReason: string | null;
  contextWindowTokens: number;
  estimatedCostPer1kCents: number;
  authorizedTenantIds?: string[];
  accessibleMaterialIds?: string[];
}

export interface ConnectionModelGroup {
  connectionId: string;
  connectionLabel: string;
  executionMode: ExecutionMode;
  providerId: string;
  models: ConnectionModelEntry[];
}

export interface ModelSwitchEvent {
  switchId: string;
  conversationId: string;
  tenantId: string;
  actorId: string;
  operationId: string;
  fromExecutionMode: ExecutionMode;
  toExecutionMode: ExecutionMode;
  fromConnectionId: string;
  toConnectionId: string;
  fromProviderId: string;
  toProviderId: string;
  fromModelId: string;
  toModelId: string;
  toByosClient: ByosClientKind | null;
  sameConnection: boolean;
  crossedExecutionMode: boolean;
  reauthConfirmed: boolean;
  preSelectZeroCall: true;
  modelCallsExecuted: 0;
  silentFallbackForbidden: true;
  internalSelfUseNotice: string | null;
  externalCustomerDeliveryBlocked: boolean;
  switchedAt: string;
}

export interface LeafTurnUsageReceipt {
  receiptId: string;
  turnId: string;
  runId: string;
  leafOperationId: string;
  conversationId: string;
  tenantId: string;
  actorId: string;
  turnIndex: number;
  versionNumber: number;
  connectionId: string;
  providerId: string;
  modelId: string;
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  inputTokens: number;
  outputTokens: number;
  costCents: number | null;
  costStatus:
    | 'verified'
    | 'byos_subscription_estimate'
    | 'n1x_local_zero_cloud'
    | 'pending_verification';
  internalSelfUseNotice: string | null;
  retryInterceptionSupported: boolean;
  retryInterceptionGuaranteed: boolean;
  rawProviderCaptureRequired: boolean;
  externalCustomerDeliveryBlocked: boolean;
  silentFallbackForbidden: true;
  policyEpoch: number;
  controlEpoch: number;
  recordedAt: string;
}

export interface ModelUsageRollup {
  modelId: string;
  providerId: string;
  connectionId: string;
  executionMode: ExecutionMode;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  totalCostCents: number;
  receiptIds: string[];
}

export interface SwitchModelInput {
  tenantId: string;
  actorId: string;
  actorRole?: Actor['role'];
  conversationId: string;
  operationId: string;
  targetModelId: string;
  targetExecutionMode?: ExecutionMode;
  targetByosClient?: ByosClientKind;
  targetConnectionId?: string;
  reauthConfirmed?: boolean;
  /** True when switchModel is invoked as part of a replay/rerun execution (strictly blocks disabled channels like agy with 403). */
  isRerunExecution?: boolean;
  /** Optional explicit session-bound executionMode lock (blocks unauthorized channel switch with 403). */
  sessionAuthorizedMode?: ExecutionMode | null;
  requireTools?: boolean;
  requireAttachments?: boolean;
  requiredMaterialIds?: string[];
  /** Optional explicit initial state when hydrating an existing thread */
  currentExecutionMode?: ExecutionMode;
  currentModelId?: string;
  currentByosClient?: ByosClientKind | null;
  currentConnectionId?: string;
  currentProviderId?: string;
  policyEpoch?: number;
  controlEpoch?: number;
  expectedPolicyEpoch?: number;
  expectedControlEpoch?: number;
  now?: string;
  /** Attempt 4 Point 7 (Codex R4 B5 + Grok R4 P2-3): Compute switch without mutating live coordinator state before PG COMMIT. */
  stageOnly?: boolean;
}

export interface SwitchModelResult {
  conversationId: string;
  switchEvent: ModelSwitchEvent;
  activeSelection: ActiveModelSelection;
  modePolicy: ExecutionModePolicy;
  auditEvent: ExecutionAuditMetadata;
  preSelectZeroCall: true;
  modelCallsExecuted: 0;
  preSelectOutboundCalls: 0;
  preSelectionChangeCount: number;
  switchHistory: ModelSwitchEvent[];
}

export interface ActiveModelSelection {
  executionMode: ExecutionMode;
  byosClient: ByosClientKind | null;
  connectionId: string;
  providerId: string;
  modelId: string;
  versionOrAlias: string;
  capabilities: ModelCapabilities;
  modePolicy: ExecutionModePolicy;
  preSelectOutboundCalls: 0;
  preSelectionChangeCount: number;
}

export interface RecordLeafReceiptInput {
  tenantId: string;
  actorId: string;
  conversationId: string;
  turnId: string;
  runId: string;
  leafOperationId: string;
  turnIndex: number;
  versionNumber?: number;
  modelId: string;
  executionMode: ExecutionMode;
  byosClient?: ByosClientKind | null;
  connectionId?: string;
  providerId?: string;
  inputTokens: number;
  outputTokens: number;
  costCents?: number | null;
  costStatus?: LeafTurnUsageReceipt['costStatus'];
  policyEpoch?: number;
  controlEpoch?: number;
  now?: string;
  /** Attempt 4 Point 7: Compute leaf receipt without mutating live coordinator state before PG COMMIT. */
  stageOnly?: boolean;
}

export class ModelSwitchError extends ConversationDomainError {
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
    status = 422,
  ) {
    super(code, message, status);
    this.name = 'ModelSwitchError';
    this.details = details;
  }
}

export const DEFAULT_CONNECTION_MODELS: readonly ConnectionModelEntry[] = [
  {
    modelId: 'gemini-4-neon',
    versionOrAlias: 'gemini-4-neon-2026',
    label: 'Gemini Neon (agy 官方订阅)',
    connectionId: 'conn_byos_local',
    connectionLabel: '本地官方订阅连接（仅内部自用）',
    providerId: 'byos_agy',
    executionMode: 'byos_internal_self_use',
    byosClient: 'agy',
    meteringType: 'byos_local_subscription',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: false,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 200_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'gpt-5.3-codex',
    versionOrAlias: 'gpt-5.3-codex-2026',
    label: 'GPT-5.3 Codex (Codex 官方订阅)',
    connectionId: 'conn_byos_local',
    connectionLabel: '本地官方订阅连接（仅内部自用）',
    providerId: 'byos_codex',
    executionMode: 'byos_internal_self_use',
    byosClient: 'codex',
    meteringType: 'byos_local_subscription',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: false,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 192_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'agy-local-subscription',
    versionOrAlias: 'agy-default',
    label: 'agy 默认订阅模型',
    connectionId: 'conn_byos_local',
    connectionLabel: '本地官方订阅连接（仅内部自用）',
    providerId: 'byos_agy',
    executionMode: 'byos_internal_self_use',
    byosClient: 'agy',
    meteringType: 'byos_local_subscription',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: false,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 200_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'codex-local-subscription',
    versionOrAlias: 'codex-default',
    label: 'Codex 默认订阅模型',
    connectionId: 'conn_byos_local',
    connectionLabel: '本地官方订阅连接（仅内部自用）',
    providerId: 'byos_codex',
    executionMode: 'byos_internal_self_use',
    byosClient: 'codex',
    meteringType: 'byos_local_subscription',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: false,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 192_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'enterprise-claude-sonnet',
    versionOrAlias: 'claude-sonnet-4.5-ent',
    label: 'Enterprise Sonnet (企业独立 API)',
    connectionId: 'conn_byok_enterprise_primary',
    connectionLabel: '企业 BYOK 主连接',
    providerId: 'byok_anthropic',
    executionMode: 'byok',
    meteringType: 'byok_enterprise_api',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 200_000,
    estimatedCostPer1kCents: 18,
  },
  {
    modelId: 'enterprise-gpt-4.1',
    versionOrAlias: 'gpt-4.1-2026-ent',
    label: 'Enterprise GPT-4.1 (企业独立 API)',
    connectionId: 'conn_byok_enterprise_primary',
    connectionLabel: '企业 BYOK 主连接',
    providerId: 'byok_openai',
    executionMode: 'byok',
    meteringType: 'byok_enterprise_api',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 128_000,
    estimatedCostPer1kCents: 12,
  },
  {
    modelId: 'byok-enterprise-model',
    versionOrAlias: 'byok-default-v1',
    label: 'BYOK 企业默认模型',
    connectionId: 'conn_byok_enterprise_primary',
    connectionLabel: '企业 BYOK 主连接',
    providerId: 'byok_enterprise',
    executionMode: 'byok',
    meteringType: 'byok_enterprise_api',
    capabilities: {
      supportsTools: true,
      supportsAttachments: true,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 128_000,
    estimatedCostPer1kCents: 10,
  },
  {
    modelId: 'qwen3-32b-n1x-int4',
    versionOrAlias: 'qwen3-32b-int4-lan',
    label: 'Qwen3-32B-INT4 (N1X 内网 vLLM)',
    connectionId: 'conn_n1x_lan_vllm',
    connectionLabel: 'N1X 局域网私有 vLLM 连接',
    providerId: 'n1x_vllm_local',
    executionMode: 'n1x_vllm',
    meteringType: 'n1x_private_vllm',
    capabilities: {
      supportsTools: true,
      supportsAttachments: false,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 64_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'deepseek-r1-distill-32b-n1x',
    versionOrAlias: 'deepseek-r1-32b-lan',
    label: 'DeepSeek-R1-32B (N1X 内网 vLLM)',
    connectionId: 'conn_n1x_lan_vllm',
    connectionLabel: 'N1X 局域网私有 vLLM 连接',
    providerId: 'n1x_vllm_local',
    executionMode: 'n1x_vllm',
    meteringType: 'n1x_private_vllm',
    capabilities: {
      supportsTools: true,
      supportsAttachments: false,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 64_000,
    estimatedCostPer1kCents: 0,
  },
  {
    modelId: 'n1x-private-vllm-qwen3-coder',
    versionOrAlias: 'qwen3-coder-lan',
    label: 'Qwen3-Coder (N1X 内网 vLLM)',
    connectionId: 'conn_n1x_lan_vllm',
    connectionLabel: 'N1X 局域网私有 vLLM 连接',
    providerId: 'n1x_vllm_local',
    executionMode: 'n1x_vllm',
    meteringType: 'n1x_private_vllm',
    capabilities: {
      supportsTools: true,
      supportsAttachments: false,
      supportsCancel: true,
    },
    availabilityStatus: 'available',
    unavailableReason: null,
    contextWindowTokens: 64_000,
    estimatedCostPer1kCents: 0,
  },
];

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

interface ConversationModelState {
  activeSelection: ActiveModelSelection;
  switchHistory: ModelSwitchEvent[];
  leafReceipts: LeafTurnUsageReceipt[];
}

/**
 * Runtime guard enforcing #13 / F03: silent fallback across models or execution modes is strictly forbidden.
 */
export function assertNoSilentFallback(params: {
  requestedModelId: string;
  actualModelId: string;
  requestedExecutionMode: ExecutionMode;
  actualExecutionMode: ExecutionMode;
}): void {
  if (
    params.requestedModelId !== params.actualModelId ||
    params.requestedExecutionMode !== params.actualExecutionMode
  ) {
    throw new ModelSwitchError(
      'SILENT_FALLBACK_FORBIDDEN',
      `Silent fallback blocked (#13/F03): requested ${params.requestedExecutionMode}/${params.requestedModelId}, got ${params.actualExecutionMode}/${params.actualModelId}`,
      params,
    );
  }
}

export class ModelSwitchCoordinator {
  private readonly catalog = new Map<string, ConnectionModelEntry>();
  private readonly stateByConversation = new Map<string, ConversationModelState>();

  constructor(initialModels: readonly ConnectionModelEntry[] = DEFAULT_CONNECTION_MODELS) {
    for (const entry of initialModels) {
      this.catalog.set(entry.modelId, structuredClone(entry));
    }
  }

  registerModel(entry: ConnectionModelEntry): void {
    this.catalog.set(entry.modelId, structuredClone(entry));
  }

  getModel(modelId: string, tenantId?: string): ConnectionModelEntry | null {
    const entry = this.catalog.get(modelId);
    if (!entry) return null;
    if (
      tenantId &&
      entry.authorizedTenantIds &&
      !entry.authorizedTenantIds.includes(tenantId)
    ) {
      return null;
    }
    return structuredClone(entry);
  }

  /**
   * Lists models grouped by connection (US-055):
   * - Never lists models unauthorized for the tenant.
   * - Evaluates capability/quota/budget-cap gating with explicit disabled reasons.
   */
  listModelsGroupedByConnection(options: {
    tenantId?: string;
    executionMode?: ExecutionMode;
    query?: string;
    requireTools?: boolean;
    requireAttachments?: boolean;
  } = {}): ConnectionModelGroup[] {
    const q = (options.query ?? '').trim().toLowerCase();
    const groups = new Map<string, ConnectionModelGroup>();

    for (const raw of this.catalog.values()) {
      if (
        options.tenantId &&
        raw.authorizedTenantIds &&
        !raw.authorizedTenantIds.includes(options.tenantId)
      ) {
        continue;
      }
      if (options.executionMode && raw.executionMode !== options.executionMode) {
        continue;
      }
      if (q) {
        const haystack =
          `${raw.modelId} ${raw.versionOrAlias} ${raw.label} ${raw.providerId} ${raw.connectionLabel}`.toLowerCase();
        if (!haystack.includes(q)) continue;
      }

      const entry = structuredClone(raw);
      if (entry.availabilityStatus === 'available') {
        if (options.requireTools && !entry.capabilities.supportsTools) {
          entry.availabilityStatus = 'missing_capability';
          entry.unavailableReason = '该模型不支持当前任务所需的工具调用能力';
        } else if (
          options.requireAttachments &&
          !entry.capabilities.supportsAttachments
        ) {
          entry.availabilityStatus = 'missing_capability';
          entry.unavailableReason = '该模型不支持当前任务所需的附件能力';
        }
      }

      let group = groups.get(entry.connectionId);
      if (!group) {
        group = {
          connectionId: entry.connectionId,
          connectionLabel: entry.connectionLabel,
          executionMode: entry.executionMode,
          providerId: entry.providerId,
          models: [],
        };
        groups.set(entry.connectionId, group);
      }
      group.models.push(entry);
    }

    return Array.from(groups.values());
  }

  /**
   * P0-B: Strictly read-only view synchronized with the authoritative ConversationThread
   * (ZERO mutation of internal coordinator map; GET /switch-model has zero authorization side-effects!).
   */
  getReadOnlyActiveSelectionForThread(params: {
    conversationId: string;
    executionMode: ExecutionMode;
    modelId: string;
    byosClient?: ByosClientKind | null;
  }): ActiveModelSelection {
    const existing = this.stateByConversation.get(params.conversationId);
    const resolved = this.resolveEntryForInit(params);
    const byosClient =
      params.executionMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(
            params.byosClient ?? resolved.byosClient ?? 'codex',
          )
        : null;
    const modePolicy = buildExecutionModePolicy(
      params.executionMode,
      byosClient ?? undefined,
    );
    return {
      executionMode: params.executionMode,
      byosClient,
      connectionId: resolved.connectionId,
      providerId: resolved.providerId,
      modelId: params.modelId || resolved.modelId,
      versionOrAlias: resolved.versionOrAlias,
      capabilities: structuredClone(resolved.capabilities),
      modePolicy,
      preSelectOutboundCalls: 0,
      preSelectionChangeCount: existing?.activeSelection.preSelectionChangeCount ?? 0,
    };
  }

  /**
   * P0-B: Synchronizes coordinator activeSelection from the authoritative ConversationThread
   * so stale cached selection can NEVER mask a cross-mode switch or override thread state.
   */
  syncFromAuthoritativeThread(params: {
    conversationId: string;
    executionMode: ExecutionMode;
    modelId: string;
    byosClient?: ByosClientKind | null;
  }): ActiveModelSelection {
    const view = this.getReadOnlyActiveSelectionForThread(params);
    const existing = this.stateByConversation.get(params.conversationId);
    if (existing) {
      existing.activeSelection = view;
    } else {
      this.stateByConversation.set(params.conversationId, {
        activeSelection: view,
        switchHistory: [],
        leafReceipts: [],
      });
    }
    return structuredClone(view);
  }

  /** P0-B: Captures & restores a conversation's coordinator snapshot for atomic rollback on failure. */
  captureConversationSnapshot(conversationId: string) {
    const state = this.stateByConversation.get(conversationId);
    return state ? structuredClone(state) : null;
  }

  restoreConversationSnapshot(
    conversationId: string,
    snapshot: ReturnType<ModelSwitchCoordinator['captureConversationSnapshot']>,
  ): void {
    if (snapshot === null) {
      this.stateByConversation.delete(conversationId);
    } else {
      this.stateByConversation.set(conversationId, structuredClone(snapshot));
    }
  }

  hydrateConversationStateFromPersisted(params: {
    conversationId: string;
    executionMode: ExecutionMode;
    modelId: string;
    byosClient?: ByosClientKind | null;
    switchHistory: readonly ModelSwitchEvent[];
    leafReceipts: readonly LeafTurnUsageReceipt[];
  }): void {
    const view = this.getReadOnlyActiveSelectionForThread({
      conversationId: params.conversationId,
      executionMode: params.executionMode,
      modelId: params.modelId,
      byosClient: params.byosClient,
    });
    view.preSelectionChangeCount = params.switchHistory.length;
    this.stateByConversation.set(params.conversationId, {
      activeSelection: view,
      switchHistory: structuredClone([...params.switchHistory]),
      leafReceipts: structuredClone([...params.leafReceipts]),
    });
  }

  initializeConversationSelection(params: {
    conversationId: string;
    executionMode: ExecutionMode;
    modelId: string;
    byosClient?: ByosClientKind | null;
    connectionId?: string;
    providerId?: string;
  }): ActiveModelSelection {
    const existing = this.stateByConversation.get(params.conversationId);
    if (existing) {
      return structuredClone(existing.activeSelection);
    }
    const resolved = this.resolveEntryForInit(params);
    const byosClient =
      resolved.executionMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(
            params.byosClient ?? resolved.byosClient ?? 'codex',
          )
        : null;
    const modePolicy = buildExecutionModePolicy(
      resolved.executionMode,
      byosClient ?? undefined,
    );

    const selection: ActiveModelSelection = {
      executionMode: resolved.executionMode,
      byosClient,
      connectionId: params.connectionId ?? resolved.connectionId,
      providerId: params.providerId ?? resolved.providerId,
      modelId: resolved.modelId,
      versionOrAlias: resolved.versionOrAlias,
      capabilities: structuredClone(resolved.capabilities),
      modePolicy,
      preSelectOutboundCalls: 0,
      preSelectionChangeCount: 0,
    };

    this.stateByConversation.set(params.conversationId, {
      activeSelection: selection,
      switchHistory: [],
      leafReceipts: [],
    });
    return structuredClone(selection);
  }

  getActiveSelection(conversationId: string): ActiveModelSelection | null {
    const state = this.stateByConversation.get(conversationId);
    return state ? structuredClone(state.activeSelection) : null;
  }

  getSwitchHistory(conversationId: string): ModelSwitchEvent[] {
    const state = this.stateByConversation.get(conversationId);
    return state ? structuredClone(state.switchHistory) : [];
  }

  getLeafReceipts(conversationId: string): LeafTurnUsageReceipt[] {
    const state = this.stateByConversation.get(conversationId);
    return state ? structuredClone(state.leafReceipts) : [];
  }

  /**
   * Same-connection A -> B -> A and cross-mode model switching:
   * - Pre-selection strictly executes 0 outbound model calls (US-060).
   * - Crossing executionMode (byos_internal_self_use <-> byok <-> n1x_vllm)
   *   ALWAYS requires explicit re-authorization confirmation (`reauthConfirmed: true`).
   * - Blocks silent fallback (#13/F03) when requested model is unavailable or missing capability.
   * - Preserves verbatim INTERNAL_SELF_USE_NOTICE & externalCustomerDeliveryBlocked=true on BYOS.
   */
  switchModel(input: SwitchModelInput): SwitchModelResult {
    const now = input.now ?? new Date().toISOString();
    let state = this.stateByConversation.get(input.conversationId);

    // P0-B: If caller provides authoritative current thread mode/model/client, ALWAYS sync
    // activeSelection from the live thread BEFORE computing crossedExecutionMode so stale cache
    // (e.g. from an earlier GET /switch-model) can NEVER bypass reauthConfirmed!
    if (input.currentExecutionMode && input.currentModelId) {
      this.syncFromAuthoritativeThread({
        conversationId: input.conversationId,
        executionMode: input.currentExecutionMode,
        modelId: input.currentModelId,
        byosClient: input.currentByosClient,
      });
      state = this.stateByConversation.get(input.conversationId)!;
    } else if (!state) {
      throw new ModelSwitchError(
        'CONVERSATION_NOT_FOUND',
        `Conversation model state not initialized: ${input.conversationId}`,
      );
    }

    // Server-side role gate: read-only auditors can NEVER switch models or rerun turns
    if (input.actorRole === 'auditor_readonly') {
      throw new ModelSwitchError(
        'FORBIDDEN_ROLE_CHANNEL_ESCALATION',
        'Read-only auditor role is forbidden from switching models or triggering model reruns',
        { actorRole: input.actorRole },
        403,
      );
    }

    // Server-side epoch authorization check: reject stale/downgraded control or policy epoch claims
    if (
      input.expectedControlEpoch !== undefined &&
      input.controlEpoch !== undefined &&
      input.controlEpoch > input.expectedControlEpoch
    ) {
      throw new ModelSwitchError(
        'EPOCH_AUTHORIZATION_FORBIDDEN',
        `Stale controlEpoch (${input.expectedControlEpoch} < current ${input.controlEpoch}); model switch / rerun rejected fail-closed`,
        {
          expectedControlEpoch: input.expectedControlEpoch,
          currentControlEpoch: input.controlEpoch,
        },
        403,
      );
    }
    if (
      input.expectedPolicyEpoch !== undefined &&
      input.policyEpoch !== undefined &&
      input.policyEpoch > input.expectedPolicyEpoch
    ) {
      throw new ModelSwitchError(
        'EPOCH_AUTHORIZATION_FORBIDDEN',
        `Stale policyEpoch (${input.expectedPolicyEpoch} < current ${input.policyEpoch}); model switch / rerun rejected fail-closed`,
        {
          expectedPolicyEpoch: input.expectedPolicyEpoch,
          currentPolicyEpoch: input.policyEpoch,
        },
        403,
      );
    }

    const targetEntry = this.getModel(input.targetModelId, input.tenantId);
    if (!targetEntry) {
      throw new ModelSwitchError(
        'MODEL_NOT_AUTHORIZED',
        `Model "${input.targetModelId}" is not registered or not authorized for tenant "${input.tenantId}" (silent fallback forbidden)`,
        { requestedModelId: input.targetModelId, silentFallbackForbidden: true },
        403,
      );
    }

    const nextMode = ExecutionModeSchema.parse(
      input.targetExecutionMode ?? targetEntry.executionMode,
    );

    if (targetEntry.executionMode !== nextMode) {
      throw new ModelSwitchError(
        'SILENT_FALLBACK_FORBIDDEN',
        `Model "${targetEntry.modelId}" belongs to mode "${targetEntry.executionMode}", cannot bind to "${nextMode}" without silent fallback`,
        {
          requestedMode: nextMode,
          modelMode: targetEntry.executionMode,
          silentFallbackForbidden: true,
        },
        403,
      );
    }

    // Anti-escalation guard: forbid smuggling targetByosClient onto non-BYOS modes
    // OR overriding a model's bound BYOS client (e.g. gpt-5.3-codex + byosClient='agy').
    if (input.targetByosClient !== undefined) {
      if (nextMode !== 'byos_internal_self_use') {
        throw new ModelSwitchError(
          'BYOS_CLIENT_ESCALATION_FORBIDDEN',
          `Cannot specify byosClient="${input.targetByosClient}" when target executionMode is "${nextMode}"`,
          {
            requestedByosClient: input.targetByosClient,
            targetExecutionMode: nextMode,
          },
          403,
        );
      }
      if (
        targetEntry.byosClient &&
        input.targetByosClient !== targetEntry.byosClient
      ) {
        throw new ModelSwitchError(
          'BYOS_CLIENT_ESCALATION_FORBIDDEN',
          `BYOS client mismatch: model "${targetEntry.modelId}" is bound to "${targetEntry.byosClient}", refusing override to "${input.targetByosClient}"`,
          {
            modelId: targetEntry.modelId,
            boundByosClient: targetEntry.byosClient,
            requestedByosClient: input.targetByosClient,
          },
          403,
        );
      }
    }

    // Session-bound channel authorization check: if session explicitly locked a mode via /api/v1/session,
    // reject attempts to switch/rerun into another channel without matching session authorization.
    if (
      input.sessionAuthorizedMode &&
      nextMode !== input.sessionAuthorizedMode
    ) {
      throw new ModelSwitchError(
        'SESSION_CHANNEL_ESCALATION_FORBIDDEN',
        `Session is explicitly authorized for "${input.sessionAuthorizedMode}" only; switching/rerunning into "${nextMode}" is forbidden`,
        {
          sessionAuthorizedMode: input.sessionAuthorizedMode,
          requestedExecutionMode: nextMode,
        },
        403,
      );
    }

    if (
      input.targetConnectionId &&
      input.targetConnectionId !== targetEntry.connectionId
    ) {
      throw new ModelSwitchError(
        'SILENT_FALLBACK_FORBIDDEN',
        `Requested connection "${input.targetConnectionId}" does not match model connection "${targetEntry.connectionId}"`,
        {
          requestedConnectionId: input.targetConnectionId,
          actualConnectionId: targetEntry.connectionId,
        },
        403,
      );
    }

    if (targetEntry.availabilityStatus !== 'available') {
      throw new ModelSwitchError(
        'MODEL_UNAVAILABLE',
        targetEntry.unavailableReason ??
          `Model "${targetEntry.modelId}" is unavailable (${targetEntry.availabilityStatus}); silent fallback is forbidden`,
        {
          availabilityStatus: targetEntry.availabilityStatus,
          silentFallbackForbidden: true,
        },
        503,
      );
    }

    if (input.requireTools && !targetEntry.capabilities.supportsTools) {
      throw new ModelSwitchError(
        'MODEL_UNAVAILABLE',
        `Model "${targetEntry.modelId}" does not support required tools; silent fallback is forbidden`,
        { availabilityStatus: 'missing_capability' },
        503,
      );
    }

    if (
      input.requireAttachments &&
      !targetEntry.capabilities.supportsAttachments
    ) {
      throw new ModelSwitchError(
        'MODEL_UNAVAILABLE',
        `Model "${targetEntry.modelId}" does not support required attachments; silent fallback is forbidden`,
        { availabilityStatus: 'missing_capability' },
        503,
      );
    }

    if (
      input.requiredMaterialIds &&
      input.requiredMaterialIds.length > 0 &&
      targetEntry.accessibleMaterialIds
    ) {
      const missingMaterialGaps = input.requiredMaterialIds.filter(
        (matId) => !targetEntry.accessibleMaterialIds!.includes(matId),
      );
      if (missingMaterialGaps.length > 0) {
        throw new ModelSwitchError(
          'MISSING_REQUIRED_MATERIALS',
          `Target model "${targetEntry.modelId}" lacks access to required materials: ${missingMaterialGaps.join(', ')}`,
          { missingMaterialGaps },
          403,
        );
      }
    }

    const prev = state.activeSelection;
    const crossedExecutionMode = prev.executionMode !== nextMode;

    if (crossedExecutionMode && !input.reauthConfirmed) {
      throw new ModelSwitchError(
        'EXPLICIT_REAUTH_REQUIRED',
        `Crossing execution mode (${prev.executionMode} -> ${nextMode}) requires explicit re-authorization confirmation (reauthConfirmed: true)`,
        {
          fromExecutionMode: prev.executionMode,
          toExecutionMode: nextMode,
          explicitReauthRequired: true,
        },
        409,
      );
    }

    const byosClient =
      nextMode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(
            targetEntry.byosClient ?? input.targetByosClient ?? 'codex',
          )
        : null;

    // Enforce BYOS channel policy (blocks unauthorized roles on agy preselect AND blocks
    // ALL rerun/execution escalations into policy-disabled agy with HTTP 403 fail-closed!).
    if (nextMode === 'byos_internal_self_use' && byosClient) {
      const policyDecision = evaluateByosChannelPolicy({
        client: byosClient,
        action: input.isRerunExecution ? 'execute_rerun' : 'preselect',
        actorRole: input.actorRole,
      });
      if (!policyDecision.allowed) {
        throw new ModelSwitchError(
          policyDecision.code,
          policyDecision.message,
          {
            byosClient,
            actorRole: input.actorRole ?? null,
            action: input.isRerunExecution ? 'execute_rerun' : 'preselect',
          },
          403,
        );
      }
    }
    const modePolicy = buildExecutionModePolicy(nextMode, byosClient ?? undefined);
    const sameConnection = prev.connectionId === targetEntry.connectionId;

    const switchEvent: ModelSwitchEvent = {
      switchId: makeId('swm'),
      conversationId: input.conversationId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      operationId: input.operationId,
      fromExecutionMode: prev.executionMode,
      toExecutionMode: nextMode,
      fromConnectionId: prev.connectionId,
      toConnectionId: targetEntry.connectionId,
      fromProviderId: prev.providerId,
      toProviderId: targetEntry.providerId,
      fromModelId: prev.modelId,
      toModelId: targetEntry.modelId,
      toByosClient: byosClient,
      sameConnection,
      crossedExecutionMode,
      reauthConfirmed: Boolean(input.reauthConfirmed),
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
      silentFallbackForbidden: true,
      internalSelfUseNotice: modePolicy.internalSelfUseNotice,
      externalCustomerDeliveryBlocked:
        modePolicy.externalCustomerDeliveryBlocked,
      switchedAt: now,
    };

    const nextSelection: ActiveModelSelection = {
      executionMode: nextMode,
      byosClient,
      connectionId: targetEntry.connectionId,
      providerId: targetEntry.providerId,
      modelId: targetEntry.modelId,
      versionOrAlias: targetEntry.versionOrAlias,
      capabilities: structuredClone(targetEntry.capabilities),
      modePolicy,
      preSelectOutboundCalls: 0,
      preSelectionChangeCount: prev.preSelectionChangeCount + 1,
    };

    const nextSwitchHistory = [...state.switchHistory, switchEvent];
    if (!input.stageOnly) {
      state.activeSelection = nextSelection;
      state.switchHistory.push(switchEvent);
    }

    const auditEvent = ExecutionAuditMetadataSchema.parse({
      auditEventId: makeId('aud'),
      tenantId: input.tenantId,
      actorId: input.actorId,
      executionMode: nextMode,
      internalSelfUseNotice: modePolicy.internalSelfUseNotice,
      retryInterceptionSupported: modePolicy.retryInterceptionSupported,
      externalCustomerDeliveryBlocked:
        modePolicy.externalCustomerDeliveryBlocked,
      policyEpoch: input.policyEpoch ?? 1,
      controlEpoch: input.controlEpoch ?? 1,
      recordedAt: now,
    });

    return {
      conversationId: input.conversationId,
      switchEvent: structuredClone(switchEvent),
      activeSelection: structuredClone(nextSelection),
      modePolicy,
      auditEvent,
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
      preSelectOutboundCalls: 0,
      preSelectionChangeCount: nextSelection.preSelectionChangeCount,
      switchHistory: structuredClone(nextSwitchHistory),
    };
  }

  /**
   * Attempt 4 Point 7 (Codex R4 B5 + Grok R4 P1-2/P2-3):
   * Publishes a staged model switch (and optional leaf receipt) into live coordinator state
   * ONLY AFTER PG18 COMMIT succeeds.
   */
  publishStagedSwitch(
    conversationId: string,
    staged: {
      activeSelection: ActiveModelSelection;
      switchEvent: ModelSwitchEvent;
      leafReceipt?: LeafTurnUsageReceipt | null;
    },
  ): void {
    const { activeSelection, switchEvent, leafReceipt } = staged;
    if (switchEvent.conversationId !== conversationId) return;

    let state = this.stateByConversation.get(conversationId);
    if (!state) {
      state = {
        activeSelection: structuredClone(activeSelection),
        switchHistory: [],
        leafReceipts: [],
      };
      this.stateByConversation.set(conversationId, state);
    }

    if (
      !state.switchHistory.some((event) => event.switchId === switchEvent.switchId)
    ) {
      // Committed history can arrive out of order. Only a later change advances the selection.
      if (
        activeSelection.preSelectionChangeCount >
        state.activeSelection.preSelectionChangeCount
      ) {
        state.activeSelection = structuredClone(activeSelection);
      }
      state.switchHistory.push(structuredClone(switchEvent));
    }

    if (
      leafReceipt?.conversationId === conversationId &&
      !state.leafReceipts.some((receipt) => receipt.receiptId === leafReceipt.receiptId)
    ) {
      state.leafReceipts.push(structuredClone(leafReceipt));
    }
  }

  /**
   * Records an immutable leaf usage receipt bound to the exact model/provider/mode of that turn.
   * Earlier turns' receipts are never altered by subsequent model switches (US-056, US-062).
   */
  recordLeafTurnReceipt(input: RecordLeafReceiptInput): LeafTurnUsageReceipt {
    const now = input.now ?? new Date().toISOString();
    const mode = ExecutionModeSchema.parse(input.executionMode);
    const catalogEntry = this.catalog.get(input.modelId);
    const byosClient =
      mode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(
            input.byosClient ?? catalogEntry?.byosClient ?? 'codex',
          )
        : null;
    const modePolicy = buildExecutionModePolicy(mode, byosClient ?? undefined);

    if (!this.stateByConversation.has(input.conversationId)) {
      this.initializeConversationSelection({
        conversationId: input.conversationId,
        executionMode: mode,
        modelId: input.modelId,
        byosClient,
        connectionId: input.connectionId,
        providerId: input.providerId,
      });
    }

    const state = this.stateByConversation.get(input.conversationId)!;
    const connectionId =
      input.connectionId ??
      catalogEntry?.connectionId ??
      state.activeSelection.connectionId;
    const providerId =
      input.providerId ??
      catalogEntry?.providerId ??
      state.activeSelection.providerId;

    const totalTokens = Math.max(0, input.inputTokens + input.outputTokens);
    const computedCost =
      input.costCents !== undefined
        ? input.costCents
        : mode === 'byok'
          ? Math.max(
              1,
              Math.ceil(
                (totalTokens / 1000) *
                  (catalogEntry?.estimatedCostPer1kCents ?? 12),
              ),
            )
          : 0;

    const costStatus: LeafTurnUsageReceipt['costStatus'] =
      input.costStatus ??
      (mode === 'byos_internal_self_use'
        ? 'byos_subscription_estimate'
        : mode === 'n1x_vllm'
          ? 'n1x_local_zero_cloud'
          : 'verified');

    const receipt: LeafTurnUsageReceipt = {
      receiptId: makeId('lrcpt'),
      turnId: input.turnId,
      runId: input.runId,
      leafOperationId: input.leafOperationId,
      conversationId: input.conversationId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      turnIndex: input.turnIndex,
      versionNumber: input.versionNumber ?? 1,
      connectionId,
      providerId,
      modelId: input.modelId,
      executionMode: mode,
      byosClient,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costCents: computedCost,
      costStatus,
      internalSelfUseNotice:
        mode === 'byos_internal_self_use' ? INTERNAL_SELF_USE_NOTICE : null,
      retryInterceptionSupported: modePolicy.retryInterceptionSupported,
      retryInterceptionGuaranteed: modePolicy.retryInterceptionSupported,
      rawProviderCaptureRequired: modePolicy.rawProviderCaptureRequired,
      externalCustomerDeliveryBlocked:
        modePolicy.externalCustomerDeliveryBlocked,
      silentFallbackForbidden: true,
      policyEpoch: input.policyEpoch ?? 1,
      controlEpoch: input.controlEpoch ?? 1,
      recordedAt: now,
    };

    if (!input.stageOnly) {
      state.leafReceipts.push(receipt);
    }
    return structuredClone(receipt);
  }

  /**
   * Computes usage rollup from an arbitrary (staged or live) receipt list without mutating state.
   */
  summarizeUsageFromReceipts(
    receipts: readonly LeafTurnUsageReceipt[],
  ): ModelUsageRollup[] {
    const map = new Map<string, ModelUsageRollup>();

    for (const r of receipts) {
      const key = `${r.executionMode}::${r.connectionId}::${r.providerId}::${r.modelId}`;
      let rollup = map.get(key);
      if (!rollup) {
        rollup = {
          modelId: r.modelId,
          providerId: r.providerId,
          connectionId: r.connectionId,
          executionMode: r.executionMode,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalCostCents: 0,
          receiptIds: [],
        };
        map.set(key, rollup);
      }
      rollup.turnCount += 1;
      rollup.inputTokens += r.inputTokens;
      rollup.outputTokens += r.outputTokens;
      rollup.totalCostCents += r.costCents ?? 0;
      rollup.receiptIds.push(r.receiptId);
    }

    return Array.from(map.values());
  }

  /**
   * Aggregates leaf usage receipts separated by exact (executionMode, connectionId, providerId, modelId).
   * Proves A -> B -> A leaf metering separation without blurring costs across models.
   */
  summarizeUsageByModel(conversationId: string): ModelUsageRollup[] {
    return this.summarizeUsageFromReceipts(this.getLeafReceipts(conversationId));
  }

  private resolveEntryForInit(params: {
    executionMode: ExecutionMode;
    modelId: string;
    byosClient?: ByosClientKind | null;
    connectionId?: string;
    providerId?: string;
  }): ConnectionModelEntry {
    const existing = this.catalog.get(params.modelId);
    if (existing) return existing;

    const mode = ExecutionModeSchema.parse(params.executionMode);
    const byosClient =
      mode === 'byos_internal_self_use'
        ? ByosClientKindSchema.parse(params.byosClient ?? 'codex')
        : undefined;

    return {
      modelId: params.modelId,
      versionOrAlias: params.modelId,
      label: params.modelId,
      connectionId:
        params.connectionId ??
        (mode === 'byos_internal_self_use'
          ? 'conn_byos_local'
          : mode === 'byok'
            ? 'conn_byok_enterprise_primary'
            : 'conn_n1x_lan_vllm'),
      connectionLabel:
        mode === 'byos_internal_self_use'
          ? '本地官方订阅连接（仅内部自用）'
          : mode === 'byok'
            ? '企业 BYOK 主连接'
            : 'N1X 局域网私有 vLLM 连接',
      providerId:
        params.providerId ??
        (mode === 'byos_internal_self_use'
          ? `byos_${byosClient ?? 'codex'}`
          : mode === 'byok'
            ? 'byok_enterprise'
            : 'n1x_vllm_local'),
      executionMode: mode,
      byosClient,
      meteringType:
        mode === 'byos_internal_self_use'
          ? 'byos_local_subscription'
          : mode === 'byok'
            ? 'byok_enterprise_api'
            : 'n1x_private_vllm',
      capabilities: {
        supportsTools: true,
        supportsAttachments: mode !== 'n1x_vllm',
        supportsCancel: mode !== 'byos_internal_self_use',
      },
      availabilityStatus: 'available',
      unavailableReason: null,
      contextWindowTokens: mode === 'n1x_vllm' ? 64_000 : 128_000,
      estimatedCostPer1kCents: mode === 'byok' ? 12 : 0,
    };
  }
}

const coordinatorByService = new WeakMap<
  ConversationService,
  ModelSwitchCoordinator
>();

export function getModelSwitchCoordinator(
  service: ConversationService,
): ModelSwitchCoordinator {
  let coordinator = coordinatorByService.get(service);
  if (!coordinator) {
    coordinator = new ModelSwitchCoordinator();
    coordinatorByService.set(service, coordinator);
  }
  return coordinator;
}
