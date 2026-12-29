import { createHash, randomUUID } from 'node:crypto';
import {
  AgentRevisionSchema,
  BotCopyRequestSchema,
  BotCreateRequestSchema,
  BotDeactivateRequestSchema,
  BotRecordSchema,
  type AgentRevision,
  type BotRecord,
} from '@contracts/agents';
import {
  INTERNAL_SELF_USE_NOTICE,
  type ExecutionMode,
} from '@contracts/identity';
import {
  getBotTemplate,
  isOfficialTemplateName,
  listBotTemplates,
  type BotTemplateCatalogEntry,
} from './templates';
import {
  AgentDomainError,
  CONNECTED_CAPABILITY_CHANNELS,
  type AgentAuthorizationStatus,
  type AgentExecutionReadiness,
  type AgentStateSeparation,
  type BotAuditEntry,
  type BotInstanceAggregate,
  type BotReferenceGuardDecision,
  type ConnectedCapabilityChannel,
  type NaturalLanguageBotDraft,
  type SubmittedBotReference,
  type ZeroInheritanceCloneResult,
} from './types';
import {
  InMemoryAgentRepository,
  type AgentRepository,
} from './repository';

const RESTRICTED_TOOL_TOKENS: ReadonlyArray<{
  keyword: RegExp;
  tool: string;
  reason: string;
}> = [
  {
    keyword: /(放行|审批签认|覆盖审批|绕过审批|强制放行)/i,
    tool: 'release.approve_override',
    reason: '业务审批与放行工具受职责分离保护，自然语言草稿不得自动加入。',
  },
  {
    keyword: /(导出客户|全量客户|跨商机|读取全部商机)/i,
    tool: 'opportunity.cross_tenant_export',
    reason: '跨商机或全量客户导出工具未获授权，已自动剔除。',
  },
  {
    keyword: /(删除账单|修改费用|覆盖对账|直接付款)/i,
    tool: 'billing.mutate_ledger',
    reason: '财务与账本变更工具禁止自动授予，需由管理员走正式授权流程。',
  },
  {
    keyword: /(04\s*素材|受限摘要|保密附件)/i,
    tool: 'deliverable.restricted_asset_read',
    reason: '仅限受控流程读取的受限资产工具不得由通用助手自动继承或加入。',
  },
];

export function normalizeCanonicalBotIdentity(displayName: string): string {
  return displayName
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function computeAgentConfigSha256(input: {
  systemPrompt: string;
  allowedTools: readonly string[];
  defaultExecutionMode: ExecutionMode;
  outputFormat: string;
}): string {
  const canonical = JSON.stringify({
    allowedTools: [...input.allowedTools].sort((a, b) => a.localeCompare(b)),
    defaultExecutionMode: input.defaultExecutionMode,
    outputFormat: input.outputFormat.trim(),
    systemPrompt: input.systemPrompt.trim(),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function createBotId(prefix = 'bot'): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function createRevisionId(): string {
  return `rev_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function createAuditId(): string {
  return `aud_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function computeReadiness(params: {
  lifecycleStatus: BotRecord['lifecycleStatus'];
  authorizationStatus: AgentAuthorizationStatus;
  channelConfigured: boolean;
  executionMode: ExecutionMode;
  eligibilityReason: string | null;
}): {
  readinessState: BotRecord['readinessState'];
  executionReadiness: AgentExecutionReadiness;
} {
  if (
    params.lifecycleStatus === 'deactivated' ||
    params.lifecycleStatus === 'paused'
  ) {
    return {
      readinessState: 'blocked_by_policy',
      executionReadiness: 'blocked_paused_or_deactivated',
    };
  }
  if (!params.channelConfigured) {
    return {
      readinessState: 'unconfigured',
      executionReadiness: 'needs_channel_config',
    };
  }
  if (params.eligibilityReason) {
    return {
      readinessState: 'blocked_by_policy',
      executionReadiness: 'blocked_by_policy',
    };
  }
  if (params.authorizationStatus !== 'authorized') {
    return {
      readinessState: 'needs_scope_binding',
      executionReadiness: 'needs_authorization',
    };
  }
  if (params.executionMode === 'byos_internal_self_use') {
    return {
      readinessState: 'ready_for_internal_use',
      executionReadiness: 'ready_internal_only',
    };
  }
  return {
    readinessState: 'ready_for_controlled_production',
    executionReadiness: 'ready_controlled_production',
  };
}

function buildAuditEntry(params: {
  botId: string;
  tenantId: string;
  actorId: string;
  action: BotAuditEntry['action'];
  executionMode: ExecutionMode;
  summary: string;
  revisionId: string | null;
  policyEpoch: number;
  nowIso: string;
}): BotAuditEntry {
  return {
    auditId: createAuditId(),
    botId: params.botId,
    tenantId: params.tenantId,
    actorId: params.actorId,
    action: params.action,
    executionMode: params.executionMode,
    internalSelfUseNotice:
      params.executionMode === 'byos_internal_self_use'
        ? INTERNAL_SELF_USE_NOTICE
        : null,
    summary: params.summary,
    revisionId: params.revisionId,
    policyEpoch: params.policyEpoch,
    recordedAt: params.nowIso,
  };
}

export interface CreateBotFromTemplateInput {
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  templateId: string;
  displayName: string;
  outputFormat?: string;
  systemPromptOverride?: string;
  allowedToolsOverride?: string[];
  defaultExecutionMode?: ExecutionMode;
  channelConfigured?: boolean;
  /** Optional missing-eligibility reason (US-006): keeps unauthorized instance for self-recovery. */
  eligibilityMissingReason?: string | null;
  /** Optional policy epoch from tenant state. */
  policyEpoch?: number;
}

export interface CreateBotFromTemplateResult {
  instance: BotInstanceAggregate;
  templateVersion: number;
  customerDataRead: false;
  modelRequestSent: false;
}

export interface CreateBlankBotInput {
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  displayName: string;
  responsibility: string;
  outputFormat: string;
  systemPrompt?: string;
  allowedTools?: string[];
  defaultExecutionMode?: ExecutionMode;
  channelConfigured?: boolean;
  policyEpoch?: number;
}

export interface DraftBotFromNaturalLanguageInput {
  tenantId: string;
  projectId: string;
  createdByActorId: string;
  naturalLanguagePrompt: string;
  preferredDisplayName?: string;
  requestedTools?: string[];
  defaultExecutionMode?: ExecutionMode;
  /** Caller must confirm model authorization when drafting requires model assistance. */
  modelDraftingAuthorized?: boolean;
}

export interface ConfirmNaturalLanguageDraftInput {
  draft: NaturalLanguageBotDraft;
  confirmedByActorId: string;
  displayName?: string;
  systemPrompt?: string;
  outputFormat?: string;
  allowedTools?: string[];
  defaultExecutionMode?: ExecutionMode;
  channelConfigured?: boolean;
  policyEpoch?: number;
}

export interface PublishRevisionInput {
  tenantId: string;
  botId: string;
  actorId: string;
  systemPrompt?: string;
  outputFormat?: string;
  allowedTools?: string[];
  defaultExecutionMode?: ExecutionMode;
  changeSummary: string;
  ifMatchVersion?: number;
  requireReauthorization?: boolean;
}

export interface AuthorizeBotInput {
  tenantId: string;
  botId: string;
  actorId: string;
  grantIds?: string[];
  projectId?: string;
  clearEligibilityReason?: boolean;
  channelConfigured?: boolean;
}

export interface SavePreferredChannelInput {
  tenantId: string;
  botId: string;
  actorId: string;
  preferredExecutionMode: ExecutionMode;
}

export interface PauseBotInput {
  tenantId: string;
  botId: string;
  actorId: string;
  reason: string;
  pendingLateFeeCents?: number;
  lateFeeNote?: string | null;
}

export interface ResumeBotInput {
  tenantId: string;
  botId: string;
  actorId: string;
  authorizationConfirmed: boolean;
  grantIds?: string[];
}

export interface DeactivateBotInput {
  tenantId: string;
  botId: string;
  actorId: string;
  reason: string;
  ifMatchPolicyEpoch: number;
}

export interface CloneBotZeroInheritanceInput {
  sourceBotId: string;
  sourceTenantId: string;
  targetTenantId?: string;
  targetProjectId: string;
  requestedByActorId: string;
  newDisplayName: string;
  /** Optional explicit zero-inheritance flags matching contracts/agents.ts */
  stripPermissions?: boolean;
  stripConversationHistory?: boolean;
  stripCredentialsAndTokens?: boolean;
  copiedGrantIds?: unknown[];
  copiedHistoryTurnIds?: unknown[];
  copiedCredentialRefs?: unknown[];
}

export class AgentLifecycleService {
  private readonly repo: AgentRepository;

  constructor(repo: AgentRepository = new InMemoryAgentRepository()) {
    this.repo = repo;
  }

  getRepository(): AgentRepository {
    return this.repo;
  }

  listTemplates(): BotTemplateCatalogEntry[] {
    return listBotTemplates();
  }

  listConnectedChannels(): ConnectedCapabilityChannel[] {
    return CONNECTED_CAPABILITY_CHANNELS.map((ch) => ({
      ...ch,
      models: [...ch.models],
    }));
  }

  async listBots(
    tenantId: string,
    allowedProjectIds?: readonly string[],
  ): Promise<BotInstanceAggregate[]> {
    return this.repo.listBotsByTenant(tenantId, allowedProjectIds);
  }

  async getBot(
    tenantId: string,
    botId: string,
  ): Promise<BotInstanceAggregate | null> {
    return this.repo.getBotById(tenantId, botId);
  }

  private async assertUniqueCanonicalIdentity(
    tenantId: string,
    displayName: string,
    context: 'create' | 'clone',
    sourceCanonicalIdentity?: string,
  ): Promise<string> {
    const canonical = normalizeCanonicalBotIdentity(displayName);
    if (canonical.length === 0) {
      throw new AgentDomainError({
        code: 'BOT_VALIDATION_FAILED',
        message: '助手名称不能为空。',
        httpStatus: 422,
        fieldErrors: { displayName: '请填写有效的助手名称。' },
      });
    }

    if (context === 'clone') {
      if (sourceCanonicalIdentity && canonical === sourceCanonicalIdentity) {
        throw new AgentDomainError({
          code: 'BOT_IMPERSONATION_REJECTED',
          message:
            '副本名称不得与原助手同名或近似仿冒，请使用可区分的独立名称。',
          httpStatus: 409,
          fieldErrors: {
            newDisplayName: '禁止与原助手同名仿冒，请输入可区分的新名称。',
          },
        });
      }
      if (isOfficialTemplateName(displayName)) {
        throw new AgentDomainError({
          code: 'BOT_IMPERSONATION_REJECTED',
          message:
            '副本名称不得仿冒内置标准模板名称，请使用带业务区分度的名称。',
          httpStatus: 409,
          fieldErrors: {
            newDisplayName: '禁止直接复用内置标准模板名称。',
          },
        });
      }
    }

    const existing = await this.repo.findBotByCanonicalIdentity(
      tenantId,
      canonical,
    );
    if (existing) {
      throw new AgentDomainError({
        code: 'BOT_IMPERSONATION_REJECTED',
        message: `当前企业内已存在同名助手「${existing.bot.displayName}」，禁止同名仿冒或重复占用标识。`,
        httpStatus: 409,
        fieldErrors: {
          displayName: '助手名称已被占用，请更换具有区分度的名称。',
        },
      });
    }

    return canonical;
  }

  /**
   * US-006: Add optional template into My Bots.
   * Never reads customer data, never sends model requests, never inherits creator privileges.
   */
  async createBotFromTemplate(
    input: CreateBotFromTemplateInput,
    options: { isIndependentMultiInstance?: boolean } = {},
  ): Promise<CreateBotFromTemplateResult> {
    const template = getBotTemplate(input.templateId);
    if (!template) {
      throw new AgentDomainError({
        code: 'TEMPLATE_NOT_FOUND',
        message: `未找到模板「${input.templateId}」。`,
        httpStatus: 404,
      });
    }

    const displayName = input.displayName.trim();
    const canonicalIdentity = await this.assertUniqueCanonicalIdentity(
      input.tenantId,
      displayName,
      'create',
    );

    const executionMode: ExecutionMode =
      input.defaultExecutionMode ?? 'byos_internal_self_use';
    const systemPrompt = (
      input.systemPromptOverride ?? template.defaultSystemPrompt
    ).trim();
    const allowedTools = input.allowedToolsOverride
      ? [...input.allowedToolsOverride]
      : [...template.suggestedToolAllowlist];
    const outputFormat = (
      input.outputFormat ?? template.defaultOutputFormat
    ).trim();

    BotCreateRequestSchema.parse({
      tenantId: input.tenantId,
      projectId: input.projectId,
      createdByActorId: input.createdByActorId,
      sourceKind: 'template',
      templateId: template.templateId,
      displayName,
      naturalLanguagePrompt: null,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      inheritsCreatorPrivileges: false,
    });

    const nowIso = new Date().toISOString();
    const botId = createBotId('bot');
    const revisionId = createRevisionId();
    const policyEpoch = input.policyEpoch ?? 1;
    const channelConfigured = input.channelConfigured ?? true;
    const eligibilityReason = input.eligibilityMissingReason?.trim() || null;

    const configSha256 = computeAgentConfigSha256({
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      outputFormat,
    });

    const revision = AgentRevisionSchema.parse({
      revisionId,
      botId,
      tenantId: input.tenantId,
      versionNumber: 1,
      immutable: true,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      configSha256,
      createdByActorId: input.createdByActorId,
      changeSummary: options.isIndependentMultiInstance
        ? `从模板「${template.name}」创建独立实例（初始版本）`
        : `从模板「${template.name}」添加初始配置`,
      createdAt: nowIso,
    });

    const authorizationStatus: AgentAuthorizationStatus = 'unauthorized';
    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: 'draft',
      authorizationStatus,
      channelConfigured,
      executionMode,
      eligibilityReason,
    });

    const bot = BotRecordSchema.parse({
      botId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      displayName,
      templateId: template.templateId,
      activeRevisionId: revisionId,
      activeVersionNumber: 1,
      lifecycleStatus: 'draft',
      readinessState,
      inheritsCreatorPrivileges: false,
      policyEpoch,
      createdByActorId: input.createdByActorId,
      deactivatedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const aggregate: BotInstanceAggregate = {
      bot,
      canonicalIdentity,
      sourceKind: 'template',
      activeRevision: revision,
      revisions: [revision],
      outputFormat,
      requiresOpportunity: template.requiresOpportunity,
      channelConfigured,
      stateSeparation: {
        configSaved: true,
        authorizationStatus,
        executionReadiness,
        eligibilityReason,
      },
      provenance: {
        originKind: 'template',
        sourceTemplateId: template.templateId,
        sourceTemplateVersion: template.templateVersion,
        clonedFromBotId: null,
        clonedFromRevisionId: null,
        clonedFromDisplayName: null,
        provenanceBadge: `源自模板 · ${template.name} v${template.templateVersion}`,
      },
      runtimeBindings: {
        activeGrantIds: [],
        customerInstructions: null,
        conversationHistoryTurnIds: [],
        credentialRefs: [],
        linkedOpportunityIds: [],
        pendingLateFeeCents: 0,
        lateFeeNote: null,
      },
      preferredExecutionMode: executionMode,
      preferredChannelVersion: 1,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      existingTaskChannelBindings: [],
      auditTrail: [
        buildAuditEntry({
          botId,
          tenantId: input.tenantId,
          actorId: input.createdByActorId,
          action: options.isIndependentMultiInstance
            ? 'bot_created_independent_instance'
            : 'bot_created_from_template',
          executionMode,
          summary: eligibilityReason
            ? `已基于模板「${template.name}」保留未授权实例，待补齐启用资格：${eligibilityReason}`
            : `已基于模板「${template.name}」创建独立实例（未读取客户数据、未发起模型请求，待显式授权）。`,
          revisionId,
          policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.saveNewBot(aggregate);

    return {
      instance: aggregate,
      templateVersion: template.templateVersion,
      customerDataRead: false,
      modelRequestSent: false,
    };
  }

  /**
   * US-007: Create an independent instance from the same template with unique botId
   * and strictly isolated configuration, output format, grants, and lifecycle state.
   */
  async createIndependentInstanceFromTemplate(
    input: CreateBotFromTemplateInput,
  ): Promise<CreateBotFromTemplateResult> {
    return this.createBotFromTemplate(input, {
      isIndependentMultiInstance: true,
    });
  }

  /**
   * US-008: Create blank custom bot (e.g., 纪要助手) with zero business tools by default.
   * Preserves draft and returns field-level errors if required fields are missing.
   */
  async createBlankBot(
    input: CreateBlankBotInput,
  ): Promise<BotInstanceAggregate> {
    const fieldErrors: Record<string, string> = {};
    if (!input.displayName || input.displayName.trim().length === 0) {
      fieldErrors.displayName = '请填写助手名称（如“纪要助手”）。';
    }
    if (!input.responsibility || input.responsibility.trim().length < 2) {
      fieldErrors.responsibility = '请填写助手职责（如“抽取待办”）。';
    }
    if (!input.outputFormat || input.outputFormat.trim().length < 2) {
      fieldErrors.outputFormat = '请填写输出结构（如“事项、负责人、日期”）。';
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new AgentDomainError({
        code: 'BOT_VALIDATION_FAILED',
        message: '必填项未填写完整，已为您保留当前草稿，请补全高亮字段。',
        httpStatus: 422,
        fieldErrors,
        preservedDraft: {
          displayName: input.displayName ?? '',
          responsibility: input.responsibility ?? '',
          outputFormat: input.outputFormat ?? '',
          systemPrompt: input.systemPrompt ?? '',
          allowedTools: input.allowedTools ?? [],
          defaultExecutionMode:
            input.defaultExecutionMode ?? 'byos_internal_self_use',
        },
      });
    }

    const displayName = input.displayName.trim();
    const responsibility = input.responsibility.trim();
    const outputFormat = input.outputFormat.trim();
    const canonicalIdentity = await this.assertUniqueCanonicalIdentity(
      input.tenantId,
      displayName,
      'create',
    );

    const executionMode: ExecutionMode =
      input.defaultExecutionMode ?? 'byos_internal_self_use';
    const systemPrompt = (
      input.systemPrompt?.trim() ||
      `助手名称：${displayName}\n核心职责：${responsibility}\n输出结构：${outputFormat}\n边界要求：仅处理用户显式提供的公开或团队内部文本，不得访问未授权业务数据。`
    ).trim();
    const allowedTools = input.allowedTools ? [...input.allowedTools] : [];

    BotCreateRequestSchema.parse({
      tenantId: input.tenantId,
      projectId: input.projectId,
      createdByActorId: input.createdByActorId,
      sourceKind: 'blank',
      templateId: null,
      displayName,
      naturalLanguagePrompt: null,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      inheritsCreatorPrivileges: false,
    });

    const nowIso = new Date().toISOString();
    const botId = createBotId('bot');
    const revisionId = createRevisionId();
    const policyEpoch = input.policyEpoch ?? 1;
    const channelConfigured = input.channelConfigured ?? true;

    const configSha256 = computeAgentConfigSha256({
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      outputFormat,
    });

    const revision = AgentRevisionSchema.parse({
      revisionId,
      botId,
      tenantId: input.tenantId,
      versionNumber: 1,
      immutable: true,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      configSha256,
      createdByActorId: input.createdByActorId,
      changeSummary: `空白新建助手（职责：${responsibility}；输出：${outputFormat}）`,
      createdAt: nowIso,
    });

    const authorizationStatus: AgentAuthorizationStatus = 'unauthorized';
    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: 'draft',
      authorizationStatus,
      channelConfigured,
      executionMode,
      eligibilityReason: null,
    });

    const bot = BotRecordSchema.parse({
      botId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      displayName,
      templateId: null,
      activeRevisionId: revisionId,
      activeVersionNumber: 1,
      lifecycleStatus: 'draft',
      readinessState,
      inheritsCreatorPrivileges: false,
      policyEpoch,
      createdByActorId: input.createdByActorId,
      deactivatedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const aggregate: BotInstanceAggregate = {
      bot,
      canonicalIdentity,
      sourceKind: 'blank',
      activeRevision: revision,
      revisions: [revision],
      outputFormat,
      requiresOpportunity: false,
      channelConfigured,
      stateSeparation: {
        configSaved: true,
        authorizationStatus,
        executionReadiness,
        eligibilityReason: null,
      },
      provenance: {
        originKind: 'blank',
        sourceTemplateId: null,
        sourceTemplateVersion: null,
        clonedFromBotId: null,
        clonedFromRevisionId: null,
        clonedFromDisplayName: null,
        provenanceBadge: '空白自建 · 零业务工具',
      },
      runtimeBindings: {
        activeGrantIds: [],
        customerInstructions: null,
        conversationHistoryTurnIds: [],
        credentialRefs: [],
        linkedOpportunityIds: [],
        pendingLateFeeCents: 0,
        lateFeeNote: null,
      },
      preferredExecutionMode: executionMode,
      preferredChannelVersion: 1,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      existingTaskChannelBindings: [],
      auditTrail: [
        buildAuditEntry({
          botId,
          tenantId: input.tenantId,
          actorId: input.createdByActorId,
          action: 'bot_created_blank',
          executionMode,
          summary: channelConfigured
            ? `已空白创建「${displayName}」（工具为空，无需商机，待显式授权启用）。`
            : `已保存「${displayName}」草稿，尚未选择运行路径，提示配置连接后方可运行。`,
          revisionId,
          policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.saveNewBot(aggregate);
    return aggregate;
  }

  /**
   * US-009: Natural language drafting produces a PREVIEW DRAFT ONLY.
   * - Never saves a bot automatically.
   * - Never auto-authorizes.
   * - Never auto-adds unauthorized tools.
   * - Separates config-generation billing from work-execution billing.
   */
  draftBotFromNaturalLanguage(
    input: DraftBotFromNaturalLanguageInput,
  ): NaturalLanguageBotDraft {
    const prompt = input.naturalLanguagePrompt.trim();
    if (prompt.length < 4) {
      throw new AgentDomainError({
        code: 'BOT_VALIDATION_FAILED',
        message: '自然语言描述过短，请至少输入 4 个字以生成配置草稿。',
        httpStatus: 422,
        fieldErrors: {
          naturalLanguagePrompt: '请描述助手职责、输入材料和期望输出格式。',
        },
      });
    }

    if (input.modelDraftingAuthorized === false) {
      throw new AgentDomainError({
        code: 'BOT_UNAUTHORIZED_EXECUTION',
        message:
          '使用模型生成配置草稿同样需要显式授权；您可先完成授权，或直接改为手工填写配置。',
        httpStatus: 403,
      });
    }

    const excludedUnauthorizedTools: Array<{ tool: string; reason: string }> =
      [];
    for (const rule of RESTRICTED_TOOL_TOKENS) {
      if (rule.keyword.test(prompt)) {
        excludedUnauthorizedTools.push({
          tool: rule.tool,
          reason: rule.reason,
        });
      }
    }
    for (const requested of input.requestedTools ?? []) {
      const trimmed = requested.trim();
      if (!trimmed) continue;
      if (
        !excludedUnauthorizedTools.some((item) => item.tool === trimmed)
      ) {
        excludedUnauthorizedTools.push({
          tool: trimmed,
          reason: '自然语言起草阶段禁止自动加入未授权业务工具，请在保存后单独申请工具授权。',
        });
      }
    }

    const countMatch = /(三|五|[1-9]\d?)\s*道/.exec(prompt);
    const questionCountLabel = countMatch?.[1] ?? '三';
    const isQuizIntent = /(复习题|试题|测验|考题|练习题)/.test(prompt);
    const isMinutesIntent = /(纪要|待办|行动项|会议)/.test(prompt);

    const suggestedDisplayName =
      input.preferredDisplayName?.trim() ||
      (isQuizIntent
        ? '培训复习题整理助手'
        : isMinutesIntent
          ? '会议待办整理助手'
          : '自然语言定制通用助手');

    const suggestedOutputFormat = isQuizIntent
      ? `${questionCountLabel}道复习题（每题附参考答案与要点出处）`
      : isMinutesIntent
        ? '事项、负责人、日期'
        : '结论摘要、分点明细、待确认项';

    const suggestedSystemPrompt = isQuizIntent
      ? `你是企业内部培训复习题整理助手。请根据用户提供的公开培训笔记，整理为 ${questionCountLabel} 道复习题，每题附标准参考答案与对应原文要点；仅基于给定材料作答，不引入未授权业务资料。`
      : `你是企业自定义通用助手。请严格围绕以下需求开展公开文本整理：${prompt}。输出结构：${suggestedOutputFormat}。`;

    const suggestedOutputExample = isQuizIntent
      ? `第 1 题：……\n参考答案：……\n（共输出 ${questionCountLabel} 题，每题均附答案）`
      : `1. 事项：…… | 负责人：…… | 日期：……`;

    const executionMode: ExecutionMode =
      input.defaultExecutionMode ?? 'byos_internal_self_use';

    return {
      draftId: `drf_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: input.tenantId,
      projectId: input.projectId,
      createdByActorId: input.createdByActorId,
      naturalLanguagePrompt: prompt,
      suggestedDisplayName,
      suggestedSystemPrompt,
      suggestedOutputFormat,
      suggestedOutputExample,
      suggestedAllowedTools: [],
      excludedUnauthorizedTools,
      defaultExecutionMode: executionMode,
      previewOnly: true,
      saved: false,
      autoAuthorized: false,
      requiresExplicitSave: true,
      configGenerationBillingAccount: 'config_setup_metering',
      workExecutionBillingAccount: 'work_execution_metering',
      estimatedConfigCostCents: executionMode === 'byos_internal_self_use' ? 0 : 12,
      internalSelfUseNotice:
        executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * US-009 explicit confirmation step: user previews & edits draft (e.g. 3 questions -> 5 questions)
   * and explicitly saves it. Still requires explicit authorization before running.
   */
  async confirmNaturalLanguageDraft(
    input: ConfirmNaturalLanguageDraftInput,
  ): Promise<BotInstanceAggregate> {
    const { draft } = input;
    const displayName = (
      input.displayName ?? draft.suggestedDisplayName
    ).trim();
    const systemPrompt = (
      input.systemPrompt ?? draft.suggestedSystemPrompt
    ).trim();
    const outputFormat = (
      input.outputFormat ?? draft.suggestedOutputFormat
    ).trim();
    const executionMode: ExecutionMode =
      input.defaultExecutionMode ?? draft.defaultExecutionMode;

    // Never silently include unauthorized tools that were excluded in preview.
    const excludedSet = new Set(
      draft.excludedUnauthorizedTools.map((e) => e.tool),
    );
    const allowedTools = (input.allowedTools ?? draft.suggestedAllowedTools).filter(
      (tool) => !excludedSet.has(tool),
    );

    const canonicalIdentity = await this.assertUniqueCanonicalIdentity(
      draft.tenantId,
      displayName,
      'create',
    );

    BotCreateRequestSchema.parse({
      tenantId: draft.tenantId,
      projectId: draft.projectId,
      createdByActorId: input.confirmedByActorId,
      sourceKind: 'natural_language_draft',
      templateId: null,
      displayName,
      naturalLanguagePrompt: draft.naturalLanguagePrompt,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      inheritsCreatorPrivileges: false,
    });

    const nowIso = new Date().toISOString();
    const botId = createBotId('bot');
    const revisionId = createRevisionId();
    const policyEpoch = input.policyEpoch ?? 1;
    const channelConfigured = input.channelConfigured ?? true;

    const configSha256 = computeAgentConfigSha256({
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      outputFormat,
    });

    const revision = AgentRevisionSchema.parse({
      revisionId,
      botId,
      tenantId: draft.tenantId,
      versionNumber: 1,
      immutable: true,
      systemPrompt,
      allowedTools,
      defaultExecutionMode: executionMode,
      configSha256,
      createdByActorId: input.confirmedByActorId,
      changeSummary: `自然语言草稿经人工预览修改后确认保存（草稿编号 ${draft.draftId}）`,
      createdAt: nowIso,
    });

    const authorizationStatus: AgentAuthorizationStatus = 'unauthorized';
    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: 'draft',
      authorizationStatus,
      channelConfigured,
      executionMode,
      eligibilityReason: null,
    });

    const bot = BotRecordSchema.parse({
      botId,
      tenantId: draft.tenantId,
      projectId: draft.projectId,
      displayName,
      templateId: null,
      activeRevisionId: revisionId,
      activeVersionNumber: 1,
      lifecycleStatus: 'draft',
      readinessState,
      inheritsCreatorPrivileges: false,
      policyEpoch,
      createdByActorId: input.confirmedByActorId,
      deactivatedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const aggregate: BotInstanceAggregate = {
      bot,
      canonicalIdentity,
      sourceKind: 'natural_language_draft',
      activeRevision: revision,
      revisions: [revision],
      outputFormat,
      requiresOpportunity: false,
      channelConfigured,
      stateSeparation: {
        configSaved: true,
        authorizationStatus,
        executionReadiness,
        eligibilityReason: null,
      },
      provenance: {
        originKind: 'natural_language_draft',
        sourceTemplateId: null,
        sourceTemplateVersion: null,
        clonedFromBotId: null,
        clonedFromRevisionId: null,
        clonedFromDisplayName: null,
        provenanceBadge: '自然语言草稿人工确认保存',
      },
      runtimeBindings: {
        activeGrantIds: [],
        customerInstructions: null,
        conversationHistoryTurnIds: [],
        credentialRefs: [],
        linkedOpportunityIds: [],
        pendingLateFeeCents: 0,
        lateFeeNote: null,
      },
      preferredExecutionMode: executionMode,
      preferredChannelVersion: 1,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      existingTaskChannelBindings: [],
      auditTrail: [
        buildAuditEntry({
          botId,
          tenantId: draft.tenantId,
          actorId: input.confirmedByActorId,
          action: 'bot_created_from_nl_draft',
          executionMode,
          summary: `自然语言草稿「${draft.draftId}」经本人确认保存为 v1；配置生成计费（${draft.configGenerationBillingAccount}）与后续工作执行计费（${draft.workExecutionBillingAccount}）分账记录，待显式授权启用。`,
          revisionId,
          policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.saveNewBot(aggregate);
    return aggregate;
  }

  /**
   * US-011 / US-020: Publish a NEW immutable AgentRevision.
   * - Never mutates any prior revision or its SHA-256 digest.
   * - Strictly separates configSaved, authorizationStatus, and executionReadiness.
   * - Enforces optimistic concurrency when ifMatchVersion is provided.
   */
  async publishRevision(
    input: PublishRevisionInput,
  ): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    if (current.bot.lifecycleStatus === 'deactivated') {
      throw new AgentDomainError({
        code: 'BOT_DEACTIVATED',
        message:
          '该助手已停用，禁止发布新版本或发起运行；历史版本与审计记录已完整保留。',
        httpStatus: 409,
      });
    }

    if (
      input.ifMatchVersion !== undefined &&
      input.ifMatchVersion !== current.bot.activeVersionNumber
    ) {
      throw new AgentDomainError({
        code: 'BOT_PRECONDITION_MISMATCH',
        message: `版本前提条件不匹配：期望 v${current.bot.activeVersionNumber}，实际收到 v${input.ifMatchVersion}。`,
        httpStatus: 412,
      });
    }

    const nextSystemPrompt = (
      input.systemPrompt ?? current.activeRevision.systemPrompt
    ).trim();
    const nextOutputFormat = (
      input.outputFormat ?? current.outputFormat
    ).trim();
    const nextAllowedTools = input.allowedTools
      ? [...input.allowedTools]
      : [...current.activeRevision.allowedTools];
    const nextExecutionMode: ExecutionMode =
      input.defaultExecutionMode ?? current.activeRevision.defaultExecutionMode;
    const changeSummary = input.changeSummary.trim();

    if (!changeSummary) {
      throw new AgentDomainError({
        code: 'BOT_VALIDATION_FAILED',
        message: '发布新版本时必须填写变更说明。',
        httpStatus: 422,
        fieldErrors: { changeSummary: '请填写本次修订说明。' },
      });
    }

    const nextVersionNumber = current.bot.activeVersionNumber + 1;
    const nowIso = new Date().toISOString();
    const revisionId = createRevisionId();
    const configSha256 = computeAgentConfigSha256({
      systemPrompt: nextSystemPrompt,
      allowedTools: nextAllowedTools,
      defaultExecutionMode: nextExecutionMode,
      outputFormat: nextOutputFormat,
    });

    const newRevision = AgentRevisionSchema.parse({
      revisionId,
      botId: current.bot.botId,
      tenantId: current.bot.tenantId,
      versionNumber: nextVersionNumber,
      immutable: true,
      systemPrompt: nextSystemPrompt,
      allowedTools: nextAllowedTools,
      defaultExecutionMode: nextExecutionMode,
      configSha256,
      createdByActorId: input.actorId,
      changeSummary,
      createdAt: nowIso,
    });

    // Determine whether authorization must be re-verified (tool expansion or channel change).
    const prevToolSet = new Set(current.activeRevision.allowedTools);
    const expandedTools = nextAllowedTools.some((t) => !prevToolSet.has(t));
    const changedExecutionMode =
      nextExecutionMode !== current.activeRevision.defaultExecutionMode;
    const needsReauth =
      input.requireReauthorization === true ||
      expandedTools ||
      changedExecutionMode;

    const nextAuthorizationStatus: AgentAuthorizationStatus = needsReauth
      ? 'pending_reauthorization'
      : current.stateSeparation.authorizationStatus;

    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: current.bot.lifecycleStatus,
      authorizationStatus: nextAuthorizationStatus,
      channelConfigured: current.channelConfigured,
      executionMode: nextExecutionMode,
      eligibilityReason: current.stateSeparation.eligibilityReason,
    });

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      activeRevisionId: revisionId,
      activeVersionNumber: nextVersionNumber,
      readinessState,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      activeRevision: newRevision,
      revisions: [...current.revisions, newRevision],
      outputFormat: nextOutputFormat,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: nextAuthorizationStatus,
        executionReadiness,
        eligibilityReason: current.stateSeparation.eligibilityReason,
      },
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'revision_published',
          executionMode: nextExecutionMode,
          summary: needsReauth
            ? `已发布不可变版本 v${nextVersionNumber}（${changeSummary}），因工具范围或运行路径变更，授权状态已转为待重新授权。`
            : `已发布不可变版本 v${nextVersionNumber}（${changeSummary}），历史版本摘要保持不变。`,
          revisionId,
          policyEpoch: current.bot.policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated, newRevision);
    return updated;
  }

  /**
   * Explicitly authorizes a bot instance (separate from config saving, US-006 / US-011 / #05).
   * Can also re-bind project scope after zero-inheritance cloning or clear missing eligibility.
   */
  async authorizeBotInstance(
    input: AuthorizeBotInput,
  ): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    if (current.bot.lifecycleStatus === 'deactivated') {
      throw new AgentDomainError({
        code: 'BOT_DEACTIVATED',
        message: '已停用助手不可重新授权，请通过零继承复制创建全新实例。',
        httpStatus: 409,
      });
    }

    const nowIso = new Date().toISOString();
    const nextChannelConfigured =
      input.channelConfigured ?? current.channelConfigured;
    const nextEligibilityReason = input.clearEligibilityReason
      ? null
      : current.stateSeparation.eligibilityReason;

    if (nextEligibilityReason) {
      throw new AgentDomainError({
        code: 'BOT_UNAUTHORIZED_EXECUTION',
        message: `尚未补齐启用资格（${nextEligibilityReason}），无法完成授权启用。`,
        httpStatus: 403,
      });
    }

    const nextLifecycle: BotRecord['lifecycleStatus'] =
      current.bot.lifecycleStatus === 'paused' ? 'paused' : 'active';
    const nextAuthorizationStatus: AgentAuthorizationStatus = 'authorized';
    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: nextLifecycle,
      authorizationStatus: nextAuthorizationStatus,
      channelConfigured: nextChannelConfigured,
      executionMode: current.activeRevision.defaultExecutionMode,
      eligibilityReason: null,
    });

    const freshGrantIds =
      input.grantIds && input.grantIds.length > 0
        ? [...input.grantIds]
        : [`grt_${current.bot.botId}_${randomUUID().replace(/-/g, '').slice(0, 8)}`];

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      projectId: input.projectId ?? current.bot.projectId,
      lifecycleStatus: nextLifecycle,
      readinessState,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      channelConfigured: nextChannelConfigured,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: nextAuthorizationStatus,
        executionReadiness,
        eligibilityReason: null,
      },
      runtimeBindings: {
        ...current.runtimeBindings,
        activeGrantIds: freshGrantIds,
      },
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'bot_authorized',
          executionMode: current.activeRevision.defaultExecutionMode,
          summary: `已完成显式授权（绑定项目 ${updatedBot.projectId}，签发独立委托 ${freshGrantIds.join(', ')}）。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: updatedBot.policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return updated;
  }

  /**
   * US-020: Save preferred execution path for future tasks.
   * - Only pre-selects path for NEW tasks.
   * - Never grants authorization, never sends model requests, and NEVER alters existing task bindings.
   */
  async savePreferredExecutionChannel(
    input: SavePreferredChannelInput,
  ): Promise<{
    instance: BotInstanceAggregate;
    autoAuthorized: false;
    modelRequestSent: false;
    existingTasksUntouched: true;
  }> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    if (current.bot.lifecycleStatus === 'deactivated') {
      throw new AgentDomainError({
        code: 'BOT_DEACTIVATED',
        message: '已停用助手不可修改首选运行路径。',
        httpStatus: 409,
      });
    }

    const nowIso = new Date().toISOString();
    const nextChannelVersion = current.preferredChannelVersion + 1;

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      channelConfigured: true,
      preferredExecutionMode: input.preferredExecutionMode,
      preferredChannelVersion: nextChannelVersion,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      // Explicitly preserve existingTaskChannelBindings untouched (US-020)
      existingTaskChannelBindings: [...current.existingTaskChannelBindings],
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'preferred_channel_saved',
          executionMode: input.preferredExecutionMode,
          summary: `已保存首选运行路径为 ${input.preferredExecutionMode}（偏好版本 v${nextChannelVersion}）；仅预选新任务，不自动授权，不改变已有任务连接。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: current.bot.policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return {
      instance: updated,
      autoAuthorized: false,
      modelRequestSent: false,
      existingTasksUntouched: true,
    };
  }

  /**
   * US-020 exception handling: mark preferred channel invalidated WITHOUT silently substituting
   * another channel or billing account.
   */
  async invalidatePreferredExecutionChannel(input: {
    tenantId: string;
    botId: string;
    actorId: string;
    reason: string;
  }): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    const nowIso = new Date().toISOString();
    const updated: BotInstanceAggregate = {
      ...current,
      preferredChannelStatus: 'invalidated',
      preferredChannelInvalidReason: input.reason,
      bot: BotRecordSchema.parse({
        ...current.bot,
        readinessState: 'blocked_by_policy',
        updatedAt: nowIso,
      }),
      stateSeparation: {
        ...current.stateSeparation,
        executionReadiness: 'blocked_by_policy',
      },
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'preferred_channel_invalidated',
          executionMode: current.preferredExecutionMode,
          summary: `首选路径已失效（${input.reason}）；系统已阻断静默替换与自动切换计费主体。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: current.bot.policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return updated;
  }

  /**
   * US-012: Pause bot — immediately revokes active grants, increments policyEpoch,
   * and blocks late writes while leaving sibling bots unaffected.
   */
  async pauseBot(input: PauseBotInput): Promise<{
    instance: BotInstanceAggregate;
    revokedGrantIds: string[];
    revokedAt: string;
  }> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }
    if (current.bot.lifecycleStatus === 'deactivated') {
      throw new AgentDomainError({
        code: 'BOT_DEACTIVATED',
        message: '已停用助手不可暂停。',
        httpStatus: 409,
      });
    }

    const nowIso = new Date().toISOString();
    const revokedGrantIds = [...current.runtimeBindings.activeGrantIds];
    const nextPolicyEpoch = current.bot.policyEpoch + 1;
    const pendingLateFeeCents =
      input.pendingLateFeeCents ?? current.runtimeBindings.pendingLateFeeCents;

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      lifecycleStatus: 'paused',
      readinessState: 'blocked_by_policy',
      policyEpoch: nextPolicyEpoch,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: 'pending_reauthorization',
        executionReadiness: 'blocked_paused_or_deactivated',
        eligibilityReason: current.stateSeparation.eligibilityReason,
      },
      runtimeBindings: {
        ...current.runtimeBindings,
        activeGrantIds: [],
        pendingLateFeeCents,
        lateFeeNote: input.lateFeeNote ?? current.runtimeBindings.lateFeeNote,
      },
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'bot_paused',
          executionMode: current.activeRevision.defaultExecutionMode,
          summary: `助手已暂停（${input.reason}）；已撤销 ${revokedGrantIds.length} 项活动委托，策略纪元升至 ${nextPolicyEpoch}。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: nextPolicyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return {
      instance: updated,
      revokedGrantIds,
      revokedAt: nowIso,
    };
  }

  /**
   * US-012: Reject late message or execution result writes while paused/deactivated
   * and persist the late-write rejection in audit history.
   */
  async recordLateWriteRejection(input: {
    tenantId: string;
    botId: string;
    actorId: string;
    sourceDescription: string;
  }): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    const nowIso = new Date().toISOString();
    const updated: BotInstanceAggregate = {
      ...current,
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'late_write_rejected',
          executionMode: current.activeRevision.defaultExecutionMode,
          summary: `助手处于${current.bot.lifecycleStatus === 'deactivated' ? '已停用' : '暂停'}状态，已拒绝迟到写入（${input.sourceDescription}）。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: current.bot.policyEpoch,
          nowIso,
        }),
      ],
    };
    await this.repo.updateBot(updated);
    return updated;
  }

  async reconcilePendingLateFee(input: {
    tenantId: string;
    botId: string;
    actorId: string;
    reconcileNote: string;
  }): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }
    const nowIso = new Date().toISOString();
    const updated: BotInstanceAggregate = {
      ...current,
      runtimeBindings: {
        ...current.runtimeBindings,
        pendingLateFeeCents: 0,
        lateFeeNote: `已核账：${input.reconcileNote}`,
      },
      bot: BotRecordSchema.parse({
        ...current.bot,
        updatedAt: nowIso,
      }),
    };
    await this.repo.updateBot(updated);
    return updated;
  }

  /**
   * US-012: Resume a paused bot.
   * - Requires explicit authorization confirmation.
   * - Blocks resume if unreconciled late fee exists.
   * - Does NOT auto-dispatch any run (requires fresh dispatch).
   */
  async resumeBot(input: ResumeBotInput): Promise<{
    instance: BotInstanceAggregate;
    autoDispatched: false;
  }> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }
    if (current.bot.lifecycleStatus === 'deactivated') {
      throw new AgentDomainError({
        code: 'BOT_DEACTIVATED',
        message: '已停用助手不可恢复，请通过零继承复制创建新实例。',
        httpStatus: 409,
      });
    }
    if (!input.authorizationConfirmed) {
      throw new AgentDomainError({
        code: 'BOT_UNAUTHORIZED_EXECUTION',
        message: '恢复暂停助手须经显式授权确认。',
        httpStatus: 403,
      });
    }
    if (current.runtimeBindings.pendingLateFeeCents > 0) {
      throw new AgentDomainError({
        code: 'BOT_UNRECONCILED_LATE_FEE',
        message: `旧任务仍有 ${(current.runtimeBindings.pendingLateFeeCents / 100).toFixed(2)} 元未决迟到费用，请先完成核账后再恢复。`,
        httpStatus: 409,
      });
    }

    const nowIso = new Date().toISOString();
    const freshGrants =
      input.grantIds && input.grantIds.length > 0
        ? [...input.grantIds]
        : [`grt_${current.bot.botId}_resumed_${randomUUID().replace(/-/g, '').slice(0, 6)}`];

    const { readinessState, executionReadiness } = computeReadiness({
      lifecycleStatus: 'active',
      authorizationStatus: 'authorized',
      channelConfigured: current.channelConfigured,
      executionMode: current.activeRevision.defaultExecutionMode,
      eligibilityReason: null,
    });

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      lifecycleStatus: 'active',
      readinessState,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: 'authorized',
        executionReadiness,
        eligibilityReason: null,
      },
      runtimeBindings: {
        ...current.runtimeBindings,
        activeGrantIds: freshGrants,
      },
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'bot_resumed',
          executionMode: current.activeRevision.defaultExecutionMode,
          summary:
            '已核账并经显式授权恢复助手；旧委托保持失效，须重新派工才会产生新运行。',
          revisionId: current.activeRevision.revisionId,
          policyEpoch: updatedBot.policyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return {
      instance: updated,
      autoDispatched: false,
    };
  }

  /**
   * US-012: Deactivate bot permanently.
   * - Validates BotDeactivateRequestSchema & ifMatchPolicyEpoch (412 on mismatch).
   * - Revokes all active grants, increments policyEpoch, blocks new runs.
   * - Preserves full immutable revision history and audit trail.
   */
  async deactivateBot(input: DeactivateBotInput): Promise<{
    instance: BotInstanceAggregate;
    revokedGrantIds: string[];
    deactivatedAt: string;
    auditPreserved: true;
  }> {
    const validated = BotDeactivateRequestSchema.safeParse({
      botId: input.botId,
      tenantId: input.tenantId,
      actorId: input.actorId,
      reason: input.reason,
      revokeActiveGrants: true,
      ifMatchPolicyEpoch: input.ifMatchPolicyEpoch,
    });

    if (!validated.success) {
      throw new AgentDomainError({
        code: 'BOT_VALIDATION_FAILED',
        message:
          validated.error.issues[0]?.message ?? '停用请求参数校验失败（原因至少 4 字）。',
        httpStatus: 422,
      });
    }

    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    if (current.bot.policyEpoch !== input.ifMatchPolicyEpoch) {
      throw new AgentDomainError({
        code: 'BOT_PRECONDITION_MISMATCH',
        message: `策略纪元前提条件不匹配：当前为 ${current.bot.policyEpoch}，收到 ${input.ifMatchPolicyEpoch}。`,
        httpStatus: 412,
      });
    }

    const nowIso = new Date().toISOString();
    const revokedGrantIds = [...current.runtimeBindings.activeGrantIds];
    const nextPolicyEpoch = current.bot.policyEpoch + 1;

    const updatedBot = BotRecordSchema.parse({
      ...current.bot,
      lifecycleStatus: 'deactivated',
      readinessState: 'blocked_by_policy',
      policyEpoch: nextPolicyEpoch,
      deactivatedAt: nowIso,
      updatedAt: nowIso,
    });

    const updated: BotInstanceAggregate = {
      ...current,
      bot: updatedBot,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: 'unauthorized',
        executionReadiness: 'blocked_paused_or_deactivated',
        eligibilityReason: null,
      },
      runtimeBindings: {
        ...current.runtimeBindings,
        activeGrantIds: [],
      },
      // Strictly preserve ALL historical revisions and append deactivation audit entry.
      revisions: [...current.revisions],
      auditTrail: [
        ...current.auditTrail,
        buildAuditEntry({
          botId: current.bot.botId,
          tenantId: current.bot.tenantId,
          actorId: input.actorId,
          action: 'bot_deactivated',
          executionMode: current.activeRevision.defaultExecutionMode,
          summary: `助手已停用（${input.reason}）；已撤销 ${revokedGrantIds.length} 项活动委托并阻断新运行，历史版本与审计留痕完整保留。`,
          revisionId: current.activeRevision.revisionId,
          policyEpoch: nextPolicyEpoch,
          nowIso,
        }),
      ],
    };

    await this.repo.updateBot(updated);
    return {
      instance: updated,
      revokedGrantIds,
      deactivatedAt: nowIso,
      auditPreserved: true,
    };
  }

  /**
   * US-111 / US-011 / #05: Zero-Inheritance Clone.
   * Copies ONLY template/config structure and STRICTLY strips ALL:
   * - permissions / active grants
   * - customer free-form instructions
   * - conversation history
   * - credentials / tokens
   * - linked opportunities
   * Rejects same-name impersonation (#05) via distinct canonical identity & visible provenance badge.
   */
  async cloneBotZeroInheritance(
    input: CloneBotZeroInheritanceInput,
  ): Promise<ZeroInheritanceCloneResult> {
    const targetTenantId = input.targetTenantId ?? input.sourceTenantId;

    // Enforce contract-level zero-inheritance request invariants (#05).
    const parsedCopy = BotCopyRequestSchema.safeParse({
      sourceBotId: input.sourceBotId,
      targetTenantId,
      targetProjectId: input.targetProjectId,
      requestedByActorId: input.requestedByActorId,
      newDisplayName: input.newDisplayName.trim(),
      stripPermissions: input.stripPermissions ?? true,
      stripConversationHistory: input.stripConversationHistory ?? true,
      stripCredentialsAndTokens: input.stripCredentialsAndTokens ?? true,
      copiedGrantIds: input.copiedGrantIds ?? [],
      copiedHistoryTurnIds: input.copiedHistoryTurnIds ?? [],
      copiedCredentialRefs: input.copiedCredentialRefs ?? [],
    });

    if (!parsedCopy.success) {
      throw new AgentDomainError({
        code: 'BOT_ZERO_INHERITANCE_VIOLATION',
        message:
          parsedCopy.error.issues[0]?.message ??
          '零继承复制禁止携带任何权限委托、对话历史或凭据引用。',
        httpStatus: 422,
      });
    }

    const source = await this.repo.getBotById(
      input.sourceTenantId,
      input.sourceBotId,
    );
    if (!source) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到源助手。',
        httpStatus: 404,
      });
    }

    const newDisplayName = parsedCopy.data.newDisplayName;
    const canonicalIdentity = await this.assertUniqueCanonicalIdentity(
      targetTenantId,
      newDisplayName,
      'clone',
      source.canonicalIdentity,
    );

    // Strip customer instructions cleanly: only carry safe template/config structure.
    const sourceTemplate = source.bot.templateId
      ? getBotTemplate(source.bot.templateId)
      : null;

    let safeBaseSystemPrompt = sourceTemplate
      ? sourceTemplate.defaultSystemPrompt
      : source.activeRevision.systemPrompt;

    // If source had customerInstructions embedded in prompt text, strip them explicitly.
    if (source.runtimeBindings.customerInstructions) {
      safeBaseSystemPrompt = safeBaseSystemPrompt
        .replace(source.runtimeBindings.customerInstructions, '')
        .trim();
      if (safeBaseSystemPrompt.length === 0) {
        safeBaseSystemPrompt =
          '你是按零继承规则创建的企业助手副本。请在重新绑定项目与授权后，按新配置说明开展工作。';
      }
    }

    // Copy ONLY template-level suggested tools (never runtime grants or escalated tools).
    const safeConfigTools = sourceTemplate
      ? [...sourceTemplate.suggestedToolAllowlist]
      : [];

    const executionMode: ExecutionMode =
      source.activeRevision.defaultExecutionMode;
    const nowIso = new Date().toISOString();
    const clonedBotId = createBotId('bot');
    const clonedRevisionId = createRevisionId();
    const configSha256 = computeAgentConfigSha256({
      systemPrompt: safeBaseSystemPrompt,
      allowedTools: safeConfigTools,
      defaultExecutionMode: executionMode,
      outputFormat: source.outputFormat,
    });

    const provenanceBadge = `零继承副本 · 源自「${source.bot.displayName}」v${source.bot.activeVersionNumber}（已清零权限/历史/凭据/客户指令，须重新授权）`;

    const clonedRevision = AgentRevisionSchema.parse({
      revisionId: clonedRevisionId,
      botId: clonedBotId,
      tenantId: targetTenantId,
      versionNumber: 1,
      immutable: true,
      systemPrompt: safeBaseSystemPrompt,
      allowedTools: safeConfigTools,
      defaultExecutionMode: executionMode,
      configSha256,
      createdByActorId: input.requestedByActorId,
      changeSummary: `从「${source.bot.displayName}」v${source.bot.activeVersionNumber} 执行零继承复制（仅复制模板结构，待重新授权）`,
      createdAt: nowIso,
    });

    const clonedBotRecord = BotRecordSchema.parse({
      botId: clonedBotId,
      tenantId: targetTenantId,
      projectId: input.targetProjectId,
      displayName: newDisplayName,
      templateId: source.bot.templateId,
      activeRevisionId: clonedRevisionId,
      activeVersionNumber: 1,
      lifecycleStatus: 'draft',
      readinessState: 'needs_scope_binding',
      inheritsCreatorPrivileges: false,
      policyEpoch: 1,
      createdByActorId: input.requestedByActorId,
      deactivatedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const strippedSummary = {
      strippedGrantCount: source.runtimeBindings.activeGrantIds.length,
      strippedHistoryCount:
        source.runtimeBindings.conversationHistoryTurnIds.length,
      strippedCredentialCount: source.runtimeBindings.credentialRefs.length,
      strippedCustomerInstructions:
        source.runtimeBindings.customerInstructions !== null &&
        source.runtimeBindings.customerInstructions.trim().length > 0,
      strippedOpportunityCount:
        source.runtimeBindings.linkedOpportunityIds.length,
    };

    const clonedAggregate: BotInstanceAggregate = {
      bot: clonedBotRecord,
      canonicalIdentity,
      sourceKind: source.bot.templateId ? 'template' : 'blank',
      activeRevision: clonedRevision,
      revisions: [clonedRevision],
      outputFormat: source.outputFormat,
      requiresOpportunity: source.requiresOpportunity,
      channelConfigured: true,
      stateSeparation: {
        configSaved: true,
        authorizationStatus: 'pending_reauthorization',
        executionReadiness: 'needs_authorization',
        eligibilityReason: null,
      },
      provenance: {
        originKind: 'zero_inheritance_clone',
        sourceTemplateId: source.bot.templateId,
        sourceTemplateVersion: source.provenance.sourceTemplateVersion,
        clonedFromBotId: source.bot.botId,
        clonedFromRevisionId: source.activeRevision.revisionId,
        clonedFromDisplayName: source.bot.displayName,
        provenanceBadge,
      },
      // STRICT ZERO-INHERITANCE RUNTIME STATE (#05 / US-011 / US-111)
      runtimeBindings: {
        activeGrantIds: [],
        customerInstructions: null,
        conversationHistoryTurnIds: [],
        credentialRefs: [],
        linkedOpportunityIds: [],
        pendingLateFeeCents: 0,
        lateFeeNote: null,
      },
      preferredExecutionMode: executionMode,
      preferredChannelVersion: 1,
      preferredChannelStatus: 'available',
      preferredChannelInvalidReason: null,
      existingTaskChannelBindings: [],
      auditTrail: [
        buildAuditEntry({
          botId: clonedBotId,
          tenantId: targetTenantId,
          actorId: input.requestedByActorId,
          action: 'bot_cloned_zero_inheritance',
          executionMode,
          summary: `零继承复制完成（源助手 ${source.bot.botId} v${source.bot.activeVersionNumber}）：已剥离 ${strippedSummary.strippedGrantCount} 项权限、${strippedSummary.strippedHistoryCount} 条历史、${strippedSummary.strippedCredentialCount} 项凭据、${strippedSummary.strippedOpportunityCount} 条关联商机与客户自由指令，须重新授权。`,
          revisionId: clonedRevisionId,
          policyEpoch: 1,
          nowIso,
        }),
      ],
    };

    await this.repo.saveNewBot(clonedAggregate);

    return {
      clonedBot: clonedAggregate,
      sourceBotId: source.bot.botId,
      sourceRevisionId: source.activeRevision.revisionId,
      inheritedPermissionsCount: 0,
      inheritedHistoryCount: 0,
      inheritedCredentialsCount: 0,
      inheritedCustomerInstructionsCount: 0,
      inheritedLinkedOpportunitiesCount: 0,
      requiresFreshAuthorization: true,
      provenanceBadge,
      strippedSummary,
    };
  }

  /**
   * Seed/attach runtime bindings (e.g., customer instructions, history, credentials, linked opportunities)
   * on an existing bot instance for operational state & clone-stripping tests.
   */
  async attachRuntimeBindings(input: {
    tenantId: string;
    botId: string;
    customerInstructions?: string | null;
    conversationHistoryTurnIds?: string[];
    credentialRefs?: string[];
    linkedOpportunityIds?: string[];
    activeGrantIds?: string[];
    existingTaskChannelBindings?: BotInstanceAggregate['existingTaskChannelBindings'];
  }): Promise<BotInstanceAggregate> {
    const current = await this.repo.getBotById(input.tenantId, input.botId);
    if (!current) {
      throw new AgentDomainError({
        code: 'BOT_NOT_FOUND',
        message: '未找到指定助手。',
        httpStatus: 404,
      });
    }

    const updated: BotInstanceAggregate = {
      ...current,
      runtimeBindings: {
        ...current.runtimeBindings,
        ...(input.customerInstructions !== undefined
          ? { customerInstructions: input.customerInstructions }
          : {}),
        ...(input.conversationHistoryTurnIds !== undefined
          ? { conversationHistoryTurnIds: [...input.conversationHistoryTurnIds] }
          : {}),
        ...(input.credentialRefs !== undefined
          ? { credentialRefs: [...input.credentialRefs] }
          : {}),
        ...(input.linkedOpportunityIds !== undefined
          ? { linkedOpportunityIds: [...input.linkedOpportunityIds] }
          : {}),
        ...(input.activeGrantIds !== undefined
          ? { activeGrantIds: [...input.activeGrantIds] }
          : {}),
      },
      ...(input.existingTaskChannelBindings !== undefined
        ? {
            existingTaskChannelBindings: [...input.existingTaskChannelBindings],
          }
        : {}),
    };

    await this.repo.updateBot(updated);
    return updated;
  }

  /**
   * US-007: Enforce strict per-instance delegation isolation.
   * Instance A's grant/delegation MUST NEVER be accepted by Instance B.
   */
  async validateDelegationOwnership(
    tenantId: string,
    botId: string,
    grantId: string,
  ): Promise<{ valid: boolean; reason: string | null }> {
    const bot = await this.repo.getBotById(tenantId, botId);
    if (!bot) {
      return { valid: false, reason: '未找到目标助手实例。' };
    }
    if (bot.bot.lifecycleStatus !== 'active') {
      return {
        valid: false,
        reason: '助手未处于启用状态，旧委托不可复用。',
      };
    }
    if (!bot.runtimeBindings.activeGrantIds.includes(grantId)) {
      return {
        valid: false,
        reason: `委托「${grantId}」不属于当前助手实例（${bot.bot.botId}），禁止跨实例复用授权。`,
      };
    }
    return { valid: true, reason: null };
  }

  /**
   * US-012 / US-008: Guard before dispatching any run on a bot instance.
   */
  canDispatchRun(aggregate: BotInstanceAggregate): {
    allowed: boolean;
    reason: string | null;
  } {
    if (aggregate.bot.lifecycleStatus === 'deactivated') {
      return {
        allowed: false,
        reason: '该助手已停用，禁止发起新运行（历史审计与版本记录仍可查阅）。',
      };
    }
    if (aggregate.bot.lifecycleStatus === 'paused') {
      return {
        allowed: false,
        reason: '该助手已暂停，须核账并重新授权恢复后方可重新派工。',
      };
    }
    if (!aggregate.channelConfigured) {
      return {
        allowed: false,
        reason: '尚未配置运行路径，请先选择并确认可用路径后再运行。',
      };
    }
    if (aggregate.preferredChannelStatus === 'invalidated') {
      return {
        allowed: false,
        reason: `首选运行路径已失效（${aggregate.preferredChannelInvalidReason ?? '通道不可用'}），系统不会自动替换路径或计费主体。`,
      };
    }
    if (aggregate.stateSeparation.authorizationStatus !== 'authorized') {
      return {
        allowed: false,
        reason: '该助手尚未完成显式授权，禁止自动运行。',
      };
    }
    return { allowed: true, reason: null };
  }

  /**
   * US-111: Self-built generic bots handle public work without needing an opportunity,
   * but strictly block restricted 04-only assets, restricted summaries, stale file links,
   * or mid-flight revoked references — NEVER leaking restricted titles or fields.
   * Copying, renaming, or changing execution mode NEVER escalates privileges.
   */
  evaluateBotReferenceGuard(
    aggregate: BotInstanceAggregate,
    references: readonly SubmittedBotReference[],
  ): BotReferenceGuardDecision {
    const blockedReferenceIds: string[] = [];
    const blockedReasons: string[] = [];

    const hasDeliverableApprovalTool =
      aggregate.activeRevision.allowedTools.includes('release.read') &&
      aggregate.bot.templateId === 'tpl_brand_04' &&
      aggregate.stateSeparation.authorizationStatus === 'authorized' &&
      aggregate.provenance.originKind !== 'zero_inheritance_clone';

    for (const ref of references) {
      if (ref.midFlightRevoked) {
        blockedReferenceIds.push(ref.referenceId);
        blockedReasons.push(
          '引用在执行中途已失效，整次含该引用的请求已被阻断；清除受限或失效引用后可重新发起纯公开任务。',
        );
        continue;
      }

      if (ref.kind === 'stage04_only_asset' && !hasDeliverableApprovalTool) {
        blockedReferenceIds.push(ref.referenceId);
        blockedReasons.push(
          '检测到仅授权给品牌单页受控流程的素材引用，自建或通用助手无权接收，请转由获准交付流程处理。',
        );
      } else if (ref.kind === 'restricted_summary') {
        blockedReferenceIds.push(ref.referenceId);
        blockedReasons.push(
          '检测到受限摘要引用，当前助手无权越权读取或转交，已阻断整次请求且不回显受限内容。',
        );
      } else if (ref.kind === 'stale_file_link') {
        blockedReferenceIds.push(ref.referenceId);
        blockedReasons.push(
          '检测到已失效或过期的旧文件链接，系统已阻断整次请求，请核验后仅保留有效公开材料。',
        );
      }
    }

    const allowed = blockedReferenceIds.length === 0;
    return {
      allowed,
      blockedReferenceIds,
      blockedReasons: Array.from(new Set(blockedReasons)),
      recommendedWorkflowNotice: allowed
        ? null
        : '受限资料仅可由对应获准业务审批流程处理；复制、改名或切换运行路径均不会扩大助手权限。',
      leakedRestrictedTitles: false,
    };
  }
}

// Standalone ergonomic function wrappers for direct domain imports.
export function createBotFromTemplate(
  service: AgentLifecycleService,
  input: CreateBotFromTemplateInput,
): Promise<CreateBotFromTemplateResult> {
  return service.createBotFromTemplate(input);
}

export function createIndependentInstanceFromTemplate(
  service: AgentLifecycleService,
  input: CreateBotFromTemplateInput,
): Promise<CreateBotFromTemplateResult> {
  return service.createIndependentInstanceFromTemplate(input);
}

export function createBlankBot(
  service: AgentLifecycleService,
  input: CreateBlankBotInput,
): Promise<BotInstanceAggregate> {
  return service.createBlankBot(input);
}

export function draftBotFromNaturalLanguage(
  service: AgentLifecycleService,
  input: DraftBotFromNaturalLanguageInput,
): NaturalLanguageBotDraft {
  return service.draftBotFromNaturalLanguage(input);
}

export function publishRevision(
  service: AgentLifecycleService,
  input: PublishRevisionInput,
): Promise<BotInstanceAggregate> {
  return service.publishRevision(input);
}

export function deactivateBot(
  service: AgentLifecycleService,
  input: DeactivateBotInput,
) {
  return service.deactivateBot(input);
}

export function cloneBotZeroInheritance(
  service: AgentLifecycleService,
  input: CloneBotZeroInheritanceInput,
): Promise<ZeroInheritanceCloneResult> {
  return service.cloneBotZeroInheritance(input);
}
