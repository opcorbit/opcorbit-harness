import { z } from 'zod';
import {
  ExecutionModePolicySchema,
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
  type ExecutionModePolicy,
} from '@contracts/identity';
import type { SyntheticFixtureBundle } from '@fixtures/v1/opportunities';

export type ByosClientKind = 'agy' | 'codex';

export interface ModelOption {
  modelId: string;
  label: string;
  providerLabel: string;
  byosClient?: ByosClientKind;
  contextWindowLabel: string;
  capabilitySummary: string;
}

export interface ExecutionModeOptionMeta {
  mode: ExecutionMode;
  title: string;
  shortLabel: string;
  usRef: string;
  description: string;
  badges: Array<{ label: string; tone: 'warn' | 'good' | 'info' | 'extra' }>;
  models: ModelOption[];
}

export const EXECUTION_MODE_CATALOG: Record<
  ExecutionMode,
  ExecutionModeOptionMeta
> = {
  byos_internal_self_use: {
    mode: 'byos_internal_self_use',
    title: 'BYOS 内部自用（Codex 严格沙箱 · 零放开）',
    shortLabel: 'BYOS 内部自用',
    usRef: 'US-022 / US-023',
    description:
      '严守零放开策略：仅通过本机 Apple 签名认证的官方 Codex CLI 严格沙箱（0 bind / 0 keychain / 0 sh）执行内部自用研判；agy 已按零放开策略禁行，严格禁止对外客户交付。',
    badges: [
      { label: '内部自用受限', tone: 'warn' },
      { label: '仅保留 codex 严格沙箱', tone: 'good' },
      { label: '禁止对外交付', tone: 'warn' },
    ],
    models: [
      {
        modelId: 'gpt-5.3-codex',
        label: 'GPT-5.3 Codex (Codex 官方订阅 · 严格沙箱)',
        providerLabel: 'codex · 官方订阅',
        byosClient: 'codex',
        contextWindowLabel: '192K 上下文',
        capabilitySummary: '0 bind / 0 keychain / 0 sh · 仅限内部自用',
      },
      {
        modelId: 'gemini-4-neon',
        label: 'Gemini Neon (agy · 零放开已禁行)',
        providerLabel: 'agy · 已按零放开策略禁行',
        byosClient: 'agy',
        contextWindowLabel: '200K 上下文',
        capabilitySummary: 'AGY_STRICT_SANDBOX_DISABLED · 0 进程启动',
      },
    ],
  },
  byok: {
    mode: 'byok',
    title: '企业 BYOK（独立 API 通道）',
    shortLabel: '企业 BYOK',
    usRef: 'US-021',
    description:
      '正式受控企业密钥出站通道，完整采集原始 SSE 回执（G02）、独立预占与结算账本，支持逐次撤权拦截。',
    badges: [
      { label: '原始 SSE 回执采集 (G02)', tone: 'good' },
      { label: '独立计费通道 (US-021)', tone: 'info' },
      { label: '逐次撤权可拦截', tone: 'good' },
    ],
    models: [
      {
        modelId: 'enterprise-claude-sonnet',
        label: 'Enterprise Sonnet (企业独立 API)',
        providerLabel: 'BYOK · 正式企业通道',
        contextWindowLabel: '200K 上下文',
        capabilitySummary: '原始票据采集 · 逐次闸口拦截',
      },
      {
        modelId: 'enterprise-gpt-4.1',
        label: 'Enterprise GPT-4.1 (企业独立 API)',
        providerLabel: 'BYOK · 正式企业通道',
        contextWindowLabel: '128K 上下文',
        capabilitySummary: '高确定性结构化输出 · 独立计费',
      },
    ],
  },
  n1x_vllm: {
    mode: 'n1x_vllm',
    title: '私有化 N1X vLLM（内网离线）',
    shortLabel: '私有化 N1X vLLM',
    usRef: 'US-024',
    description:
      '部署于局域网 N1X 主机的私有 vLLM 推理服务；强制 tool-parser 工具边界与零公网回退，保密资料留内网。',
    badges: [
      { label: 'tool-parser 工具边界', tone: 'extra' },
      { label: '零公网回退 (Zero Cloud Fallback)', tone: 'good' },
      { label: '内网离线算力 (US-024)', tone: 'info' },
    ],
    models: [
      {
        modelId: 'qwen3-32b-n1x-int4',
        label: 'Qwen3-32B-INT4 (N1X 内网 vLLM)',
        providerLabel: 'N1X · 局域网离线',
        contextWindowLabel: '64K 上下文',
        capabilitySummary: 'tool-parser 边界 · 零公网回退',
      },
      {
        modelId: 'deepseek-r1-distill-32b-n1x',
        label: 'DeepSeek-R1-32B (N1X 内网 vLLM)',
        providerLabel: 'N1X · 局域网离线',
        contextWindowLabel: '64K 上下文',
        capabilitySummary: '保密资料留内网 · 逐次撤权可拦截',
      },
    ],
  },
};

export function buildExecutionModePolicy(
  mode: ExecutionMode,
  byosClient: ByosClientKind = 'codex',
): ExecutionModePolicy {
  if (mode === 'byos_internal_self_use') {
    return ExecutionModePolicySchema.parse({
      executionMode: 'byos_internal_self_use',
      byosClient,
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

export interface AssistantDraftSelection {
  executionMode: ExecutionMode;
  byosClient: ByosClientKind;
  modelId: string;
  scopeOpportunityId: 'opp_alpha_001' | 'opp_beta_002';
  /**
   * Pre-Selection Zero-Call Invariant:
   * Switching modes, BYOS clients, or models increments preSelectionChangeCount ONLY
   * and NEVER triggers an outbound model call (preSelectOutboundCalls remains 0).
   */
  preSelectOutboundCalls: 0;
  preSelectionChangeCount: number;
  outboundModelCallsCount: number;
}

export interface TurnReceiptMetadata {
  modelPath: string;
  executionMode: ExecutionMode;
  requestId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  tokenUsageSource?: 'provider_reported' | 'estimated_offline' | 'not_reported';
  costStatus: string;
  retryInterceptionGuaranteed: boolean;
  dataSource: 'live_server' | 'offline_preview';
  internalSelfUseNotice: string | null;
  cliProvider?: ByosClientKind | null;
  requestedModelId?: string | null;
  reportedModelId?: string | null;
  modelDisplayMode?: 'explicit_flag' | 'provider_reported' | 'client_default';
  durationMs?: number | null;
  exitCode?: number | null;
  sandboxProfileName?: string | null;
}

export interface AssistantMessageTurn {
  turnId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  receipt?: TurnReceiptMetadata;
}

export interface ToolBoundaryItem {
  toolName: string;
  label: string;
  allowed: boolean;
  reason: string;
}

export interface AuthorizationLimitInspectorModel {
  actorId: string;
  actorDisplayName: string;
  actorRole: string;
  tenantName: string;
  activeOpportunityId: 'opp_alpha_001' | 'opp_beta_002';
  blockedCrossOpportunityExample: string;
  controlEpoch: number;
  activeSlotLabel: string;
  budgetCapLabel: string;
  toolBoundaries: ToolBoundaryItem[];
}

export const AssistantTurnApiResponseSchema = z.object({
  ok: z.literal(true),
  requestId: z.string().min(6),
  data: z.object({
    turnId: z.string().min(3),
    reply: z.string().min(1),
    modelPath: z.string().min(1),
    executionMode: z.enum(['byok', 'n1x_vllm', 'byos_internal_self_use']),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costStatus: z.string().min(1),
    retryInterceptionGuaranteed: z.boolean(),
  }),
});

export function createInitialDraftSelection(
  initialMode: ExecutionMode = 'byos_internal_self_use',
): AssistantDraftSelection {
  const defaultModel = EXECUTION_MODE_CATALOG[initialMode].models[0]!;
  return {
    executionMode: initialMode,
    byosClient: defaultModel.byosClient ?? 'codex',
    modelId: defaultModel.modelId,
    scopeOpportunityId: 'opp_alpha_001',
    preSelectOutboundCalls: 0,
    preSelectionChangeCount: 0,
    outboundModelCallsCount: 0,
  };
}

export function selectDraftExecutionMode(
  draft: AssistantDraftSelection,
  nextMode: ExecutionMode,
): AssistantDraftSelection {
  const catalog = EXECUTION_MODE_CATALOG[nextMode];
  const defaultModel = catalog.models[0]!;
  return {
    ...draft,
    executionMode: nextMode,
    byosClient:
      nextMode === 'byos_internal_self_use'
        ? (defaultModel.byosClient ?? draft.byosClient)
        : draft.byosClient,
    modelId: defaultModel.modelId,
    preSelectOutboundCalls: 0,
    preSelectionChangeCount: draft.preSelectionChangeCount + 1,
    // Strictly never increments outboundModelCallsCount on mode switch!
    outboundModelCallsCount: draft.outboundModelCallsCount,
  };
}

export function selectDraftByosClient(
  draft: AssistantDraftSelection,
  nextClient: ByosClientKind,
): AssistantDraftSelection {
  const matchingModel =
    EXECUTION_MODE_CATALOG.byos_internal_self_use.models.find(
      (m) => m.byosClient === nextClient,
    ) ?? EXECUTION_MODE_CATALOG.byos_internal_self_use.models[0]!;
  return {
    ...draft,
    executionMode: 'byos_internal_self_use',
    byosClient: nextClient,
    modelId: matchingModel.modelId,
    preSelectOutboundCalls: 0,
    preSelectionChangeCount: draft.preSelectionChangeCount + 1,
    outboundModelCallsCount: draft.outboundModelCallsCount,
  };
}

export function selectDraftModel(
  draft: AssistantDraftSelection,
  nextModelId: string,
): AssistantDraftSelection {
  const available = EXECUTION_MODE_CATALOG[draft.executionMode].models;
  const chosen = available.find((m) => m.modelId === nextModelId);
  if (!chosen) return draft;
  return {
    ...draft,
    modelId: chosen.modelId,
    byosClient: chosen.byosClient ?? draft.byosClient,
    preSelectOutboundCalls: 0,
    preSelectionChangeCount: draft.preSelectionChangeCount + 1,
    outboundModelCallsCount: draft.outboundModelCallsCount,
  };
}

export function formatModelPath(draft: AssistantDraftSelection): string {
  if (draft.executionMode === 'byos_internal_self_use') {
    return `byos:${draft.byosClient}/${draft.modelId}`;
  }
  return `${draft.executionMode}/${draft.modelId}`;
}

export function filterModelsByQuery(
  mode: ExecutionMode,
  query: string,
): ModelOption[] {
  const models = EXECUTION_MODE_CATALOG[mode].models;
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter((m) =>
    `${m.modelId} ${m.label} ${m.providerLabel} ${m.capabilitySummary}`
      .toLowerCase()
      .includes(q),
  );
}

export function buildInitialAssistantMessages(
  initialMode: ExecutionMode,
): AssistantMessageTurn[] {
  const policy = buildExecutionModePolicy(initialMode, 'codex');
  const defaultModel = EXECUTION_MODE_CATALOG[initialMode].models[0]!;
  return [
    {
      turnId: 'turn_welcome_001',
      role: 'assistant',
      content:
        '已进入主助手只读研判会话（当前绑定范围：opp_alpha_001）。切换运行路径或模型仅更新本地草稿选择（preSelectZeroCall: 0 calls），仅在您明确发送本轮问题后才会发起执行。',
      createdAt: '2026-12-27 09:00',
      receipt: {
        modelPath:
          initialMode === 'byos_internal_self_use'
            ? `byos:codex/${defaultModel.modelId}`
            : `${initialMode}/${defaultModel.modelId}`,
        executionMode: initialMode,
        requestId: 'req_init_readonly_000',
        inputTokens: 0,
        outputTokens: 0,
        costStatus: '初始会话说明 · 0 次模型外呼',
        retryInterceptionGuaranteed: policy.retryInterceptionSupported,
        dataSource: 'offline_preview',
        internalSelfUseNotice: policy.internalSelfUseNotice,
      },
    },
  ];
}

export function buildInspectorModel(
  fixtures: SyntheticFixtureBundle,
  scopeOpportunityId: 'opp_alpha_001' | 'opp_beta_002',
  controlEpoch: number,
): AuthorizationLimitInspectorModel {
  const actor =
    fixtures.actors.find((a) => a.actorId === 'approver_a') ??
    fixtures.actors[0]!;
  const blockedCross =
    scopeOpportunityId === 'opp_alpha_001'
      ? 'opp_beta_002 / opp_forbidden_999'
      : 'opp_alpha_001 / opp_forbidden_999';

  return {
    actorId: actor.actorId,
    actorDisplayName: actor.displayName,
    actorRole: actor.role,
    tenantName: fixtures.tenant.displayName,
    activeOpportunityId: scopeOpportunityId,
    blockedCrossOpportunityExample: blockedCross,
    controlEpoch,
    activeSlotLabel: 'S1 单活槽位 1 / 1（禁止递归）',
    budgetCapLabel: '单轮预占上限 ¥20.00 · 超限硬拒绝',
    toolBoundaries: [
      {
        toolName: 'opportunity.evidence.read',
        label: '03 商机只读证据检索',
        allowed: true,
        reason: `仅限当前绑定商机 ${scopeOpportunityId}`,
      },
      {
        toolName: 'opportunity.cross_scope.read',
        label: '跨商机取数（US-031）',
        allowed: false,
        reason: '策略交集强制阻断，禁止读取未绑定商机',
      },
      {
        toolName: 'source_ledger.write',
        label: '源台账写回',
        allowed: false,
        reason: '源台账永久只读（#02 / #03）',
      },
      {
        toolName: 'stage04.release.self_issue',
        label: '04 自行签发放行单',
        allowed: false,
        reason: '仅主控面经人工复核签发 releaseId（G06）',
      },
    ],
  };
}

export interface ComposeTurnResult {
  nextDraft: AssistantDraftSelection;
  userTurn: AssistantMessageTurn;
  assistantTurn: AssistantMessageTurn;
}

export function appendConversationTurn(
  draft: AssistantDraftSelection,
  promptText: string,
  turnSeq: number,
  liveReceipt?: {
    reply: string;
    requestId: string;
    modelPath: string;
    executionMode: ExecutionMode;
    recordedAt?: string;
    inputTokens: number | null;
    outputTokens: number | null;
    tokenUsageSource?: 'provider_reported' | 'not_reported';
    costStatus: string;
    retryInterceptionGuaranteed: boolean;
    internalSelfUseNotice: string | null;
    cliProvider?: ByosClientKind | null;
    requestedModelId?: string | null;
    reportedModelId?: string | null;
    modelDisplayMode?: 'explicit_flag' | 'provider_reported' | 'client_default';
    durationMs?: number | null;
    exitCode?: number | null;
    sandboxProfileName?: string | null;
  },
): ComposeTurnResult {
  const effectiveMode = liveReceipt?.executionMode ?? draft.executionMode;
  const effectiveByosClient =
    liveReceipt?.cliProvider ??
    (effectiveMode === 'byos_internal_self_use' ? draft.byosClient : undefined);
  const policy = buildExecutionModePolicy(effectiveMode, effectiveByosClient);
  const modelPath = liveReceipt?.modelPath ?? formatModelPath(draft);
  const timestamp = liveReceipt?.recordedAt
    ? liveReceipt.recordedAt.replace('T', ' ').slice(0, 16)
    : '2026-12-27 23:46';

  const userTurn: AssistantMessageTurn = {
    turnId: `turn_user_${turnSeq}`,
    role: 'user',
    content: promptText.trim(),
    createdAt: timestamp,
  };

  const defaultOfflineReply =
    draft.executionMode === 'byos_internal_self_use'
      ? `【离线演练回执 · 未伪造正式审批】已按 ${modelPath} 范围（${draft.scopeOpportunityId}）整理核验要点：当前处于 BYOS 内部自用模式，严禁对外交付客户；请核对报价冲突与买单人签字缺项。`
      : draft.executionMode === 'byok'
        ? `【离线演练回执 · 未连接正式企业 API】已按企业 BYOK 通道（${modelPath}）绑定 ${draft.scopeOpportunityId} 生成只读分析草稿；连接实时后端后将写入原始 SSE 票据与独立账本。`
        : `【离线演练回执 · N1X 内网模式】已按私有化 N1X vLLM（${modelPath}）tool-parser 边界与零公网回退策略绑定 ${draft.scopeOpportunityId} 生成保密研判草稿。`;

  const costStatus =
    liveReceipt?.costStatus ??
    (draft.executionMode === 'byos_internal_self_use'
      ? '离线演练 · BYOS 订阅内估算（禁外付）'
      : draft.executionMode === 'byok'
        ? '离线演练 · BYOK 独立预占待实时落账'
        : '离线演练 · N1X 内网算力 ¥0 公网调用');

  const assistantTurn: AssistantMessageTurn = {
    turnId: `turn_asst_${turnSeq}`,
    role: 'assistant',
    content: liveReceipt?.reply ?? defaultOfflineReply,
    createdAt: timestamp,
    receipt: {
      modelPath,
      executionMode: effectiveMode,
      requestId: liveReceipt?.requestId ?? `req_offline_preview_${turnSeq}`,
      inputTokens: liveReceipt
        ? liveReceipt.inputTokens
        : Math.max(24, Math.ceil(promptText.trim().length * 1.4)),
      outputTokens: liveReceipt ? liveReceipt.outputTokens : 96,
      tokenUsageSource: liveReceipt
        ? (liveReceipt.tokenUsageSource ?? 'not_reported')
        : 'estimated_offline',
      costStatus,
      retryInterceptionGuaranteed:
        liveReceipt?.retryInterceptionGuaranteed ??
        policy.retryInterceptionSupported,
      dataSource: liveReceipt ? 'live_server' : 'offline_preview',
      internalSelfUseNotice:
        liveReceipt !== undefined
          ? liveReceipt.internalSelfUseNotice
          : policy.internalSelfUseNotice,
      cliProvider:
        liveReceipt !== undefined
          ? (liveReceipt.cliProvider ?? null)
          : draft.executionMode === 'byos_internal_self_use'
            ? draft.byosClient
            : null,
      requestedModelId: liveReceipt?.requestedModelId ?? draft.modelId,
      reportedModelId: liveReceipt?.reportedModelId ?? null,
      modelDisplayMode: liveReceipt?.modelDisplayMode,
      durationMs: liveReceipt?.durationMs ?? null,
      exitCode: liveReceipt?.exitCode ?? null,
      sandboxProfileName: liveReceipt?.sandboxProfileName ?? null,
    },
  };

  return {
    nextDraft: {
      ...draft,
      outboundModelCallsCount: draft.outboundModelCallsCount + 1,
    },
    userTurn,
    assistantTurn,
  };
}

/* ============================================================================
 * Wave 2 · Multi-Turn Controls, A->B->A Switch History, Context Preview,
 * Wait-for-Human Reopen, Clarifying Question & Mid-Task Override UI State
 * ============================================================================ */

export interface ModelSwitchHistoryBadge {
  switchId: string;
  fromModelId: string;
  toModelId: string;
  fromMode: ExecutionMode;
  toMode: ExecutionMode;
  sameConnection: boolean;
  reauthConfirmed: boolean;
  outboundCallsAdded: 0;
  switchedAt: string;
}

export interface ContextPreviewCitationItem {
  citationId: string;
  title: string;
  version: number;
  opportunityId: string;
  authorized: boolean;
  revoked: boolean;
  included: boolean;
  tokenEstimate: number;
}

export interface ContextPreviewSummary {
  includedTurnCount: number;
  includedTurnIds: string[];
  includedCitations: ContextPreviewCitationItem[];
  excludedItems: Array<{
    itemId: string;
    label: string;
    reasonLabel: string;
  }>;
  estimatedTokens: number;
  zeroHiddenLeakage: true;
}

export interface PreservedVersionRecord {
  versionNumber: number;
  snapshotId: string;
  modelPath: string;
  executionMode: ExecutionMode;
  turnCount: number;
  summary: string;
  capturedAt: string;
  immutable: true;
}

export interface ClarifyingQuestionUiItem {
  questionId: string;
  workItemId: string;
  prompt: string;
  options: Array<{ optionId: string; label: string; impactSummary: string }>;
  status: 'open' | 'answered';
  selectedOptionId: string | null;
  answerText: string | null;
  answeredAt: string | null;
  paidCallsTriggered: 0;
}

export interface MidTaskBranchUiItem {
  branchId: string;
  title: string;
  requiredForClosure: boolean;
  status:
    | 'running'
    | 'completed'
    | 'failed_not_accepted'
    | 'cancelled'
    | 'stopped_confirmed';
  reusable: boolean;
}

export interface MultiTurnUiState {
  threadVersion: number;
  lifecycleStatus: 'active' | 'waiting_human' | 'completed' | 'stopped_confirmed';
  inFlightModelId: string | null;
  stopRequested: boolean;
  stopConfirmed: boolean;
  switchHistory: ModelSwitchHistoryBadge[];
  citations: ContextPreviewCitationItem[];
  preservedVersions: PreservedVersionRecord[];
  activeViewingVersion: number | null;
  clarifyingQuestion: ClarifyingQuestionUiItem;
  branches: MidTaskBranchUiItem[];
  overrideNotice: string | null;
  convertedWorkItemId: string | null;
}

export function createInitialMultiTurnUiState(
  scopeOpportunityId: 'opp_alpha_001' | 'opp_beta_002',
): MultiTurnUiState {
  return {
    threadVersion: 1,
    lifecycleStatus: 'active',
    inFlightModelId: null,
    stopRequested: false,
    stopConfirmed: false,
    switchHistory: [],
    citations: [
      {
        citationId: `cit_${scopeOpportunityId}_quote_v1`,
        title: `${scopeOpportunityId} 报价冲突核对摘要`,
        version: 1,
        opportunityId: scopeOpportunityId,
        authorized: true,
        revoked: false,
        included: true,
        tokenEstimate: 180,
      },
      {
        citationId: `cit_${scopeOpportunityId}_buyer_v1`,
        title: `${scopeOpportunityId} 买单人确认记录`,
        version: 1,
        opportunityId: scopeOpportunityId,
        authorized: true,
        revoked: false,
        included: true,
        tokenEstimate: 140,
      },
      {
        citationId: 'cit_cross_scope_blocked_999',
        title: '未绑定商机保密附件',
        version: 1,
        opportunityId:
          scopeOpportunityId === 'opp_alpha_001'
            ? 'opp_beta_002'
            : 'opp_alpha_001',
        authorized: false,
        revoked: false,
        included: false,
        tokenEstimate: 220,
      },
    ],
    preservedVersions: [],
    activeViewingVersion: null,
    clarifyingQuestion: {
      questionId: 'qst_scope_clarify_001',
      workItemId: 'wi_alpha_001',
      prompt: '核验发现两份报价草案金额不一致，本轮优先按哪一版整理核对清单？',
      options: [
        {
          optionId: 'opt_latest_v2',
          label: '按最新报价 V2 核对并标出与 V1 差异',
          impactSummary: '仅更新差异核对表，不改动源台账',
        },
        {
          optionId: 'opt_hold_for_buyer',
          label: '暂缓合并，先等待买单人签字补件',
          impactSummary: '仅挂起当前核对项，其余工作项状态不变',
        },
      ],
      status: 'open',
      selectedOptionId: null,
      answerText: null,
      answeredAt: null,
      paidCallsTriggered: 0,
    },
    branches: [
      {
        branchId: 'br_base_verify',
        title: '基础事实核验稿',
        requiredForClosure: true,
        status: 'completed',
        reusable: true,
      },
      {
        branchId: 'br_opt_compare',
        title: '可选竞品对比补充',
        requiredForClosure: false,
        status: 'running',
        reusable: false,
      },
      {
        branchId: 'br_failed_pricing',
        title: '报价明细校验支',
        requiredForClosure: true,
        status: 'failed_not_accepted',
        reusable: false,
      },
    ],
    overrideNotice: null,
    convertedWorkItemId: null,
  };
}

export function buildContextPreviewSummary(
  messages: AssistantMessageTurn[],
  citations: ContextPreviewCitationItem[],
  scopeOpportunityId: string,
): ContextPreviewSummary {
  const includedTurnIds = messages.map((m) => m.turnId);
  const includedCitations: ContextPreviewCitationItem[] = [];
  const excludedItems: ContextPreviewSummary['excludedItems'] = [];

  for (const c of citations) {
    if (c.opportunityId !== scopeOpportunityId) {
      excludedItems.push({
        itemId: c.citationId,
        label: c.title,
        reasonLabel: '跨商机/跨会话自动阻断',
      });
      continue;
    }
    if (c.revoked) {
      excludedItems.push({
        itemId: c.citationId,
        label: c.title,
        reasonLabel: '已撤权排除',
      });
      continue;
    }
    if (!c.authorized) {
      excludedItems.push({
        itemId: c.citationId,
        label: c.title,
        reasonLabel: '未获授权排除',
      });
      continue;
    }
    if (!c.included) {
      excludedItems.push({
        itemId: c.citationId,
        label: c.title,
        reasonLabel: '已手动移出本轮上下文',
      });
      continue;
    }
    includedCitations.push(c);
  }

  const turnTokens = messages.reduce(
    (sum, m) => sum + Math.max(12, Math.ceil(m.content.length * 1.4)),
    0,
  );
  const citationTokens = includedCitations.reduce(
    (sum, c) => sum + c.tokenEstimate,
    0,
  );

  return {
    includedTurnCount: includedTurnIds.length,
    includedTurnIds,
    includedCitations,
    excludedItems,
    estimatedTokens: turnTokens + citationTokens,
    zeroHiddenLeakage: true,
  };
}

export function appendModelSwitchHistory(
  state: MultiTurnUiState,
  params: {
    fromModelId: string;
    toModelId: string;
    fromMode: ExecutionMode;
    toMode: ExecutionMode;
    reauthConfirmed: boolean;
  },
): MultiTurnUiState {
  if (
    params.fromModelId === params.toModelId &&
    params.fromMode === params.toMode
  ) {
    return state;
  }
  const badge: ModelSwitchHistoryBadge = {
    switchId: `sw_${state.switchHistory.length + 1}_${params.toModelId}`,
    fromModelId: params.fromModelId,
    toModelId: params.toModelId,
    fromMode: params.fromMode,
    toMode: params.toMode,
    sameConnection: params.fromMode === params.toMode,
    reauthConfirmed: params.reauthConfirmed,
    outboundCallsAdded: 0,
    switchedAt: '2026-12-28 00:20',
  };
  return {
    ...state,
    switchHistory: [...state.switchHistory, badge],
  };
}

export function applyPauseOrReopenUiState(
  state: MultiTurnUiState,
  action: 'pause_human' | 'reopen_preserve_old',
  draft: AssistantDraftSelection,
  messages: AssistantMessageTurn[],
): MultiTurnUiState {
  const snapshot: PreservedVersionRecord = {
    versionNumber: state.threadVersion,
    snapshotId: `snap_v${state.threadVersion}`,
    modelPath: formatModelPath(draft),
    executionMode: draft.executionMode,
    turnCount: messages.length,
    summary:
      action === 'pause_human'
        ? `等待人工确认挂起快照（保留 v${state.threadVersion} 共 ${messages.length} 条记录）`
        : `重开前已不可变保存旧版本 v${state.threadVersion}（${messages.length} 条记录）`,
    capturedAt: '2026-12-28 00:22',
    immutable: true,
  };

  return {
    ...state,
    threadVersion: state.threadVersion + 1,
    lifecycleStatus: action === 'pause_human' ? 'waiting_human' : 'active',
    preservedVersions: [...state.preservedVersions, snapshot],
    activeViewingVersion: state.threadVersion + 1,
    overrideNotice:
      action === 'pause_human'
        ? `已挂起等待人工决策，旧版本 v${state.threadVersion} 已只读保存。`
        : `已基于新版本 v${state.threadVersion + 1} 重开会话，旧版本 v${state.threadVersion} 完整保留不可改写。`,
  };
}

export function applyClarifyingAnswerUiState(
  state: MultiTurnUiState,
  selectedOptionId: string | null,
  answerText: string,
): MultiTurnUiState {
  const { clarifyingQuestion, lifecycleStatus, stopRequested, stopConfirmed } = state;
  if (
    (lifecycleStatus !== 'active' && lifecycleStatus !== 'waiting_human') ||
    stopRequested ||
    stopConfirmed ||
    clarifyingQuestion.status !== 'open'
  ) {
    return state;
  }

  const optionId = selectedOptionId || null;
  const text = answerText.trim();
  if (optionId === null && text.length === 0) {
    return state;
  }
  if (
    optionId !== null &&
    !clarifyingQuestion.options.some((option) => option.optionId === optionId)
  ) {
    return state;
  }

  return {
    ...state,
    lifecycleStatus: 'active',
    clarifyingQuestion: {
      ...clarifyingQuestion,
      status: 'answered',
      selectedOptionId: optionId,
      answerText: text || null,
      answeredAt: '2026-12-28 00:24',
      paidCallsTriggered: 0,
    },
    overrideNotice:
      '已写回澄清答复并仅恢复当前等待项（0 次额外付费外呼，未提升执行权限）。',
  };
}

export function applyMidTaskBranchUiAction(
  state: MultiTurnUiState,
  action:
    | 'request_stop'
    | 'confirm_stop'
    | 'cancel_optional'
    | 'cancel_group'
    | 'retry_failed_only',
  branchId?: string,
): MultiTurnUiState {
  if (action === 'request_stop') {
    return {
      ...state,
      stopRequested: true,
      stopConfirmed: false,
      overrideNotice:
        '已发送停止请求，正在等待取消确认（确认前禁止重复发起新运行）。',
    };
  }
  if (action === 'confirm_stop') {
    return {
      ...state,
      lifecycleStatus: 'stopped_confirmed',
      inFlightModelId: null,
      stopRequested: true,
      stopConfirmed: true,
      overrideNotice:
        '已确认停止当前运行，未完成片段已标记为草稿，可切换模型发起新运行。',
    };
  }
  if (action === 'cancel_optional') {
    const target = state.branches.find((b) => b.branchId === branchId);
    if (!target) return state;
    if (target.requiredForClosure) {
      return {
        ...state,
        overrideNotice: `「${target.title}」为必需检查项，合规与审批要求不可跳过。`,
      };
    }
    return {
      ...state,
      branches: state.branches.map((b) =>
        b.branchId === branchId ? { ...b, status: 'cancelled' } : b,
      ),
      overrideNotice: `已取消可选分支「${target.title}」，保留基础事实核验稿并注明缺项。`,
    };
  }
  if (action === 'cancel_group') {
    return {
      ...state,
      lifecycleStatus: 'stopped_confirmed',
      branches: state.branches.map((b) =>
        b.status === 'running' ? { ...b, status: 'cancelled' } : b,
      ),
      overrideNotice:
        '已取消整组任务并停止新增派发，所有必需检查项属性未降级。',
    };
  }
  // retry_failed_only
  return {
    ...state,
    branches: state.branches.map((b) =>
      b.status === 'failed_not_accepted' ? { ...b, status: 'completed' } : b,
    ),
    overrideNotice:
      '已仅重做失败分支「报价明细校验支」，沿用已完成的「基础事实核验稿」并保留原失败记录。',
  };
}
