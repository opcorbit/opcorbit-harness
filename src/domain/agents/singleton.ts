import {
  AgentRevisionSchema,
  BotRecordSchema,
} from '@contracts/agents';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  AgentLifecycleService,
  computeAgentConfigSha256,
  normalizeCanonicalBotIdentity,
} from './service';
import { InMemoryAgentRepository } from './repository';
import type { BotInstanceAggregate } from './types';

function createSeededDemoRepository(): InMemoryAgentRepository {
  const repo = new InMemoryAgentRepository();
  const createdAt = '2026-12-27T08:00:00.000Z';
  const updatedAt = '2026-12-27T09:30:00.000Z';

  // Seed 1: Authorized 03 Opportunity Verify Bot for proj_synth_pilot_a with 2 immutable revisions
  const oppPromptV1 =
    '你是企业商机查证助手。仅基于已获授权的只读证据核对报价冲突、过期纪要与缺失买单人签字；不得虚构未证实的设备交付或性能指标。';
  const oppPromptV2 =
    '你是企业商机查证助手。仅基于已获授权的只读证据核对报价冲突、过期纪要与缺失买单人签字；输出需附待补清单与核查结论摘要，严禁虚构设备交付能力。';
  const oppRev1 = AgentRevisionSchema.parse({
    revisionId: 'rev_synth_opp03_v1',
    botId: 'bot_synth_opp03_a',
    tenantId: 'tenant_synth_001',
    versionNumber: 1,
    immutable: true,
    systemPrompt: oppPromptV1,
    allowedTools: ['opportunity.verify', 'evidence.read'],
    defaultExecutionMode: 'byos_internal_self_use',
    configSha256: computeAgentConfigSha256({
      systemPrompt: oppPromptV1,
      allowedTools: ['opportunity.verify', 'evidence.read'],
      defaultExecutionMode: 'byos_internal_self_use',
      outputFormat: '核查结论、冲突明细、缺失签认与待补证据清单',
    }),
    createdByActorId: 'approver_a',
    changeSummary: '从模板「03 商机查证助手」创建初始版本',
    createdAt,
  });
  const oppRev2 = AgentRevisionSchema.parse({
    revisionId: 'rev_synth_opp03_v2',
    botId: 'bot_synth_opp03_a',
    tenantId: 'tenant_synth_001',
    versionNumber: 2,
    immutable: true,
    systemPrompt: oppPromptV2,
    allowedTools: ['opportunity.verify', 'evidence.read'],
    defaultExecutionMode: 'byos_internal_self_use',
    configSha256: computeAgentConfigSha256({
      systemPrompt: oppPromptV2,
      allowedTools: ['opportunity.verify', 'evidence.read'],
      defaultExecutionMode: 'byos_internal_self_use',
      outputFormat: '核查结论、冲突明细、缺失签认与待补证据清单',
    }),
    createdByActorId: 'approver_a',
    changeSummary: '补充缺失签认与待补证据清单格式要求',
    createdAt: updatedAt,
  });

  const oppBot: BotInstanceAggregate = {
    bot: BotRecordSchema.parse({
      botId: 'bot_synth_opp03_a',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      displayName: '项目甲商机查证助手',
      templateId: 'tpl_opp_03',
      activeRevisionId: oppRev2.revisionId,
      activeVersionNumber: 2,
      lifecycleStatus: 'active',
      readinessState: 'ready_for_internal_use',
      inheritsCreatorPrivileges: false,
      policyEpoch: 1,
      createdByActorId: 'approver_a',
      deactivatedAt: null,
      createdAt,
      updatedAt,
    }),
    canonicalIdentity: normalizeCanonicalBotIdentity('项目甲商机查证助手'),
    sourceKind: 'template',
    activeRevision: oppRev2,
    revisions: [oppRev1, oppRev2],
    outputFormat: '核查结论、冲突明细、缺失签认与待补证据清单',
    requiresOpportunity: true,
    channelConfigured: true,
    stateSeparation: {
      configSaved: true,
      authorizationStatus: 'authorized',
      executionReadiness: 'ready_internal_only',
      eligibilityReason: null,
    },
    provenance: {
      originKind: 'template',
      sourceTemplateId: 'tpl_opp_03',
      sourceTemplateVersion: 1,
      clonedFromBotId: null,
      clonedFromRevisionId: null,
      clonedFromDisplayName: null,
      provenanceBadge: '源自模板 · 03 商机查证助手 v1',
    },
    runtimeBindings: {
      activeGrantIds: ['grt_synth_opp03_a_001'],
      customerInstructions: '仅针对合成测试商贸有限公司项目甲报价单 V1/V2 做内部比对。',
      conversationHistoryTurnIds: ['turn_synth_001', 'turn_synth_002'],
      credentialRefs: ['cred_synth_internal_001'],
      linkedOpportunityIds: ['opp_alpha_001'],
      pendingLateFeeCents: 0,
      lateFeeNote: null,
    },
    preferredExecutionMode: 'byos_internal_self_use',
    preferredChannelVersion: 1,
    preferredChannelStatus: 'available',
    preferredChannelInvalidReason: null,
    existingTaskChannelBindings: [
      {
        taskId: 'task_synth_existing_01',
        executionMode: 'byos_internal_self_use',
        boundAt: createdAt,
      },
    ],
    auditTrail: [
      {
        auditId: 'aud_synth_001',
        botId: 'bot_synth_opp03_a',
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        action: 'bot_created_from_template',
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        summary: '已基于「03 商机查证助手」模板创建实例 v1。',
        revisionId: oppRev1.revisionId,
        policyEpoch: 1,
        recordedAt: createdAt,
      },
      {
        auditId: 'aud_synth_002',
        botId: 'bot_synth_opp03_a',
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        action: 'revision_published',
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        summary: '发布不可变版本 v2，历史版本 v1 完整保留。',
        revisionId: oppRev2.revisionId,
        policyEpoch: 1,
        recordedAt: updatedAt,
      },
    ],
  };

  // Seed 2: Blank custom Meeting Minutes Assistant (no business tools, no opportunity needed)
  const minutesPrompt =
    '助手名称：纪要助手\n核心职责：抽取待办\n输出结构：事项、负责人、日期\n边界要求：仅处理公开或团队内部会议文本，不访问未授权业务数据。';
  const minutesRev1 = AgentRevisionSchema.parse({
    revisionId: 'rev_synth_minutes_v1',
    botId: 'bot_synth_minutes_a',
    tenantId: 'tenant_synth_001',
    versionNumber: 1,
    immutable: true,
    systemPrompt: minutesPrompt,
    allowedTools: [],
    defaultExecutionMode: 'byos_internal_self_use',
    configSha256: computeAgentConfigSha256({
      systemPrompt: minutesPrompt,
      allowedTools: [],
      defaultExecutionMode: 'byos_internal_self_use',
      outputFormat: '事项、负责人、日期',
    }),
    createdByActorId: 'approver_a',
    changeSummary: '空白新建通用纪要助手（工具为空）',
    createdAt,
  });

  const minutesBot: BotInstanceAggregate = {
    bot: BotRecordSchema.parse({
      botId: 'bot_synth_minutes_a',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      displayName: '纪要助手',
      templateId: null,
      activeRevisionId: minutesRev1.revisionId,
      activeVersionNumber: 1,
      lifecycleStatus: 'active',
      readinessState: 'ready_for_internal_use',
      inheritsCreatorPrivileges: false,
      policyEpoch: 1,
      createdByActorId: 'approver_a',
      deactivatedAt: null,
      createdAt,
      updatedAt,
    }),
    canonicalIdentity: normalizeCanonicalBotIdentity('纪要助手'),
    sourceKind: 'blank',
    activeRevision: minutesRev1,
    revisions: [minutesRev1],
    outputFormat: '事项、负责人、日期',
    requiresOpportunity: false,
    channelConfigured: true,
    stateSeparation: {
      configSaved: true,
      authorizationStatus: 'authorized',
      executionReadiness: 'ready_internal_only',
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
      activeGrantIds: ['grt_synth_minutes_001'],
      customerInstructions: null,
      conversationHistoryTurnIds: [],
      credentialRefs: [],
      linkedOpportunityIds: [],
      pendingLateFeeCents: 0,
      lateFeeNote: null,
    },
    preferredExecutionMode: 'byos_internal_self_use',
    preferredChannelVersion: 1,
    preferredChannelStatus: 'available',
    preferredChannelInvalidReason: null,
    existingTaskChannelBindings: [],
    auditTrail: [
      {
        auditId: 'aud_synth_003',
        botId: 'bot_synth_minutes_a',
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
        action: 'bot_created_blank',
        executionMode: 'byos_internal_self_use',
        internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
        summary: '空白创建「纪要助手」（工具为空，无需商机即可使用）。',
        revisionId: minutesRev1.revisionId,
        policyEpoch: 1,
        recordedAt: createdAt,
      },
    ],
  };

  void repo.saveNewBot(oppBot);
  void repo.saveNewBot(minutesBot);
  return repo;
}

const GLOBAL_AGENT_SERVICE_KEY = Symbol.for(
  'opcorbit.harness.agentLifecycleService.v2',
);

function getGlobalStore(): Record<symbol, AgentLifecycleService | undefined> {
  return globalThis as unknown as Record<
    symbol,
    AgentLifecycleService | undefined
  >;
}

export function getAgentLifecycleService(): AgentLifecycleService {
  const store = getGlobalStore();
  if (!store[GLOBAL_AGENT_SERVICE_KEY]) {
    store[GLOBAL_AGENT_SERVICE_KEY] = new AgentLifecycleService(
      createSeededDemoRepository(),
    );
  }
  return store[GLOBAL_AGENT_SERVICE_KEY]!;
}

export function resetAgentLifecycleService(
  customService?: AgentLifecycleService,
): AgentLifecycleService {
  const store = getGlobalStore();
  const next =
    customService ?? new AgentLifecycleService(createSeededDemoRepository());
  store[GLOBAL_AGENT_SERVICE_KEY] = next;
  return next;
}
