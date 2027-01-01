// SPDX-License-Identifier: Apache-2.0
// Isolated in-memory WB30 projection harness for full-stack Chromium verification of UnifiedWorkbench.
// Honestly distinguishes 'byos_internal_self_use' vs 'offline-stub' and never fabricates live BYOS.

import '../../../../app/cockpit/workbench.css';
import { createRoot } from 'react-dom/client';
import { UnifiedWorkbench } from '../../../../app/cockpit/UnifiedWorkbench';
import type { WorkbenchChromeVariant } from '../../../../app/cockpit/wb30/host-contract';
import {
  IP01_INTERNAL_MODE,
  IP01_INTERNAL_NOTICE,
  type AccessAuditResult,
  type AccessViewResult,
  type BotUsageResult,
  type GetBotKnowledgeProjectionResult,
  type GetBotOverviewResult,
  type GetBotPreferenceAuditResult,
  type GetBotRoleViewResult,
  type GetBotTemplatesResult,
  type GetBotsResult,
  type GetDecisionSourceResult,
  type GetHomeResult,
  type GetMessageEvidenceResult,
  type GetRunResult,
  type ModelConfigResult,
  type Plane1CockpitClientState,
  type Wb30BotSummary,
  type Wb30ClientResponse,
  type Wb30Space,
  type Wb30ThreadConversationResult,
  type WorkspaceIndex,
} from '@opcorbit/plane1-cockpit-runtime/client-types';
import type { HttpCockpitAdapter } from '@opcorbit/plane1-cockpit-runtime/adapter';

export interface MacEmbedHarnessConfig {
  readonly chromeVariant: WorkbenchChromeVariant;
  readonly executionChannel: 'byos_internal_self_use' | 'byok' | 'offline-stub';
  readonly fixturePreset?: 'default' | 'raw-ids-and-english-bots';
  readonly runtimePreset?: 'default' | 'live-status-and-tasks' | 'empty-tasks' | 'bot-only-tasks' | 'delayed-run-recovery' | 'midflight-cancel-run';
  readonly unverifiedDecisionSource?: boolean;
  readonly simulateIp01Offline?: boolean;
  readonly modelExecutionChannelOverride?: 'byos_internal_self_use' | 'byok' | 'offline-stub' | null;
  readonly omitBotOverview?: boolean;
  readonly omitDirectory?: boolean;
  readonly theme?: 'light' | 'dark';
  readonly withTopStatusBar?: boolean;
}

declare global {
  interface Window {
    __wb30MacHarness: {
      render: (config: MacEmbedHarnessConfig) => void;
    };
  }
}

function ok<T>(data: T): Promise<Wb30ClientResponse<T>> {
  return Promise.resolve({ ok: true, status: 200, code: 'OK', data });
}

function createHarnessData(config: MacEmbedHarnessConfig) {
  const isRawPreset = config.fixturePreset === 'raw-ids-and-english-bots';
  const isLiveStatusPreset = config.runtimePreset === 'live-status-and-tasks';
  const isEmptyTasksPreset = config.runtimePreset === 'empty-tasks';
  const isBotOnlyPreset = config.runtimePreset === 'bot-only-tasks';
  const isDelayedRecoveryPreset = config.runtimePreset === 'delayed-run-recovery';
  const isMidflightCancelPreset = config.runtimePreset === 'midflight-cancel-run';
  const hasMultiThreadPreset = isLiveStatusPreset || isDelayedRecoveryPreset || isMidflightCancelPreset;
  const isOfflineStub = config.executionChannel === 'offline-stub';
  const useIp01Offline = isOfflineStub && config.simulateIp01Offline !== false;
  const effectiveModelChannel =
    config.modelExecutionChannelOverride !== undefined
      ? config.modelExecutionChannelOverride
      : config.executionChannel;
  const now = Date.now();
  const isoAt = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const projectId = isRawPreset ? 'wb30-buycn' : 'wb30-opcorbit';
  const projectSpace: Wb30Space = { kind: 'project', projectId };
  const opcorbitSpace: Wb30Space = { kind: 'project', projectId: 'wb30-opcorbit' };
  const defaultProjectSpace: Wb30Space = { kind: 'project', projectId: 'proj_default' };
  const customProjectSpace: Wb30Space = { kind: 'project', projectId: 'Acme Workspace' };
  const personalSpace: Wb30Space = { kind: 'personal' };
  const convId = 'conv-trial';
  const convDecId = 'conv-decision-b';
  const convIdleId = 'conv-sibling-c';
  const userMsgId = 'msg-user-1';
  const replyMsgId = 'msg-reply-1';
  const plainReplyMsgId = 'msg-reply-2';
  const runId = 'run-trial-1';
  const decRunId = 'run-dec-b';

  const index: WorkspaceIndex = {
    projectId,
    preferenceScope: isRawPreset ? 'wb30-preview-owner' : 'owner-zane',
    threads: hasMultiThreadPreset
      ? [
          { conversationId: convId, botId: 'bot_researcher', title: '首批试用方案', updatedAt: isoAt(-180_000) },
          { conversationId: convDecId, botId: 'bot_researcher', title: '定价复核讨论', updatedAt: isoAt(-360_000) },
          { conversationId: convIdleId, botId: 'bot_researcher', title: '历史归档讨论', updatedAt: isoAt(-720_000) },
        ]
      : [
          { conversationId: convId, botId: 'bot_researcher', title: '首批试用方案', updatedAt: isoAt(-600_000) },
        ],
    work: [
      {
        conversationId: convId,
        botId: 'bot_researcher',
        workItemId: 'work-1',
        title: '核对首批试用名单',
        revision: 1,
        originalMessageId: userMsgId,
        currentMessageId: replyMsgId,
        updatedAt: isoAt(-300_000),
      },
    ],
  };

  const botCaps = {
    canStart: true,
    canEdit: true,
    canPause: true,
    canResume: false,
    canCopy: true,
    unavailableReason: null,
  } as const;

  const botSummaries: readonly Wb30BotSummary[] = isRawPreset
    ? [
        {
          botId: 'bot_cos',
          name: 'Chief of Staff Coordinator',
          responsibility:
            'Coordinates multi-bot runs, tracks DAG dependencies, routes Needs-you decision cards, and enforces blind-review dossier locks.',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-1',
          policyEpoch: 1,
          updatedAt: isoAt(-900_000),
        },
        {
          botId: 'bot_researcher',
          name: 'Technical & Market Researcher',
          responsibility:
            'Performs read-only evidence synthesis, specification audits, and cross-session retrieval with verifiable citations.',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-2',
          policyEpoch: 1,
          updatedAt: isoAt(-600_000),
        },
        {
          botId: 'bot_intake',
          name: 'Requirement Intake & Triage',
          responsibility: 'intake',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-3',
          policyEpoch: 1,
          updatedAt: isoAt(-500_000),
        },
        {
          botId: 'bot_engineer',
          name: 'Implementation & Verification Engineer',
          responsibility: 'engineer',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-4',
          policyEpoch: 1,
          updatedAt: isoAt(-400_000),
        },
        {
          botId: 'bot_release',
          name: 'Release Gate & Audit Steward',
          responsibility: 'release',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-5',
          policyEpoch: 1,
          updatedAt: isoAt(-300_000),
        },
        {
          botId: 'bot_custom_99',
          name: 'Acme Custom Analyst',
          responsibility: 'Tracks weekly SaaS pricing',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-99',
          policyEpoch: 1,
          updatedAt: isoAt(-200_000),
        },
      ]
    : [
        {
          botId: 'bot_cos',
          name: '幕僚长',
          responsibility: '统筹进度、重要决定与跨 Bot 协同',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-1',
          policyEpoch: 1,
          updatedAt: isoAt(-900_000),
        },
        {
          botId: 'bot_researcher',
          name: '研究员',
          responsibility: '核查资料、整理依据与方案对比',
          space: projectSpace,
          lifecycle: 'active',
          runtime: 'idle',
          capabilities: botCaps,
          botRevision: 'botrev-2',
          policyEpoch: 1,
          updatedAt: isoAt(-600_000),
        },
      ];

  const homeDto: GetHomeResult = {
    asOf: isoAt(0),
    day: new Date(now).toISOString().slice(0, 10),
    tz: 'Asia/Shanghai',
    brief: {
      reportId: 'rep-morning-1',
      revision: 'rev-1',
      updatedAt: isoAt(-1_800_000),
      authorId: isRawPreset ? 'operator_local' : 'bot_cos',
      title: '项目晨报',
    },
    unreadCount: 1,
    pendingDecisions: 1,
    todayDue: 1,
    tasks: [
      {
        taskId: 'task-1',
        revision: 'rev-1',
        space: projectSpace,
        title: '确认首批 6 家试用客户清单',
        dueDay: new Date(now).toISOString().slice(0, 10),
        done: false,
        updatedAt: isoAt(-1_200_000),
      },
    ],
    decisions: [
      {
        decisionId: 'dec-1',
        botId: 'bot_researcher',
        space: projectSpace,
        decisionVersion: 1,
        revision: 'rev-1',
        policyEpoch: 1,
        title: '批准首批试用名单',
        summary: '建议选 4 家老客户和 2 家新客户参与首批试用。',
        state: 'pending',
        unread: true,
        deferred: false,
        hasVerifiedOriginalSource: true,
        updatedAt: isoAt(-600_000),
      },
      ...(isLiveStatusPreset
        ? [
            {
              decisionId: 'dec-unbound',
              botId: 'bot_researcher',
              space: projectSpace,
              decisionVersion: 1,
              revision: 'rev-1',
              policyEpoch: 1,
              title: '未绑定会话的待决定',
              summary: '无精确 conversationId 来源，严禁按 botId 广播点亮兄弟会话。',
              state: 'pending' as const,
              unread: true,
              deferred: false,
              hasVerifiedOriginalSource: false,
              updatedAt: isoAt(-500_000),
            },
          ]
        : []),
    ],
  };

  const decisionSource: GetDecisionSourceResult = {
    status: 'verified',
    decisionId: 'dec-1',
    decisionVersion: 1,
    originalSource: {
      space: projectSpace,
      botId: 'bot_researcher',
      conversationId: hasMultiThreadPreset ? convDecId : convId,
      messageId: userMsgId,
      revision: 'rev-1',
    },
    authorId: isRawPreset ? 'wb30-preview-owner' : 'bot_researcher',
    createdAt: isoAt(-900_000),
    text: '请整理首批试用客户推荐名单与核对依据。',
  };

  const conversationDto: Wb30ThreadConversationResult = {
    conversationId: convId,
    space: projectSpace,
    botId: 'bot_researcher',
    botRevision: 'botrev-2',
    revision: 'rev-2',
    title: '首批试用方案',
    messages: [
      {
        ref: { space: projectSpace, botId: 'bot_researcher', conversationId: convId, messageId: userMsgId, revision: 'rev-1' },
        role: 'user',
        authorId: isRawPreset ? 'wb30-preview-owner' : 'owner-zane',
        text: '请整理首批试用客户推荐名单。',
        createdAt: isoAt(-900_000),
        requestId: 'req-1',
        runId: null,
        attachmentIds: [],
        contextRevision: null,
        quoteRefs: [],
      },
      {
        ref: { space: projectSpace, botId: 'bot_researcher', conversationId: convId, messageId: replyMsgId, revision: 'rev-2' },
        role: 'assistant',
        authorId: 'bot_researcher',
        text: '建议选 4 家老客户和 2 家新客户参与首批试用，并同步安排交付支持。',
        createdAt: isoAt(-600_000),
        requestId: 'req-1',
        runId,
        attachmentIds: [],
        contextRevision: null,
        quoteRefs: [],
      },
      ...(isRawPreset
        ? [
            {
              ref: { space: projectSpace, botId: 'bot_researcher', conversationId: convId, messageId: plainReplyMsgId, revision: 'rev-3' },
              role: 'assistant' as const,
              authorId: 'bot_researcher',
              text: '普通补充回复：后续跟进节奏已按周同步，无成果卡与附件引用。',
              createdAt: isoAt(-300_000),
              requestId: 'req-2',
              runId: null,
              attachmentIds: [],
              contextRevision: null,
              quoteRefs: [],
            },
          ]
        : []),
    ],
    sourceLinks: [
      {
        linkKey: 'src-1',
        sourceMessageId: userMsgId,
        replyMessageId: replyMsgId,
        targetRef: { space: projectSpace, botId: 'bot_researcher', conversationId: convId, messageId: userMsgId, revision: 'rev-1' },
      },
    ],
    artifactRefs: [],
    branches: [],
    attachments: [],
    updatedAt: isoAt(-600_000),
  };

  const evidenceDto: GetMessageEvidenceResult = {
    ref: conversationDto.messages[1]!.ref,
    targetMessageId: replyMsgId,
    sourceLinkKey: 'src-1',
    facts: ['4 家老客户已完成内部环境核对。'],
    judgments: ['优先分批上线可降低支持压力。'],
    gaps: [],
    citations: [
      {
        id: 'cit-1',
        ordinal: 1,
        linkKey: 'src-1',
        targetMessageId: replyMsgId,
        attachmentId: 'att-1',
        fileRevision: '1',
        sheet: '客户清单',
        range: { kind: 'rows', from: 2, to: 7 },
        available: true,
        locationLabel: '试用报名表.xlsx · 客户清单 2-7 行',
        fact: '6 家候选客户均完成接入确认。',
      },
    ],
    answerComplete: true,
  };

  const isActiveRunPreset = isLiveStatusPreset || isDelayedRecoveryPreset || isMidflightCancelPreset;
  const runDto: GetRunResult = {
    runId,
    requestId: 'req-1',
    ref: conversationDto.messages[1]!.ref,
    revision: 'rev-2',
    state: isActiveRunPreset ? 'running' : 'completed',
    steps: [{ id: 'step-1', title: '核对试用清单', status: isActiveRunPreset ? 'running' : 'done' }],
    startedAt: isoAt(-620_000),
    endedAt: isActiveRunPreset ? null : isoAt(-600_000),
    configuredModelId: 'gemini-4-neon',
    actualExecutionChannel: config.executionChannel,
    actualModelVersion: isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon',
    usage: isActiveRunPreset
      ? { state: 'pending', reason: 'running' }
      : { state: 'confirmed', requestId: 'req-1', receiptId: 'rcpt-1', inputTokens: 120, outputTokens: 240, totalTokens: 360, costCents: 0, currency: 'CNY' },
    stopReceiptId: null,
  };
  const decRunDto: GetRunResult = {
    ...runDto,
    runId: decRunId,
    requestId: 'req-dec-1',
    ref: { space: projectSpace, botId: 'bot_researcher', conversationId: convDecId, messageId: 'msg-dec-1', revision: 'rev-1' },
    state: 'completed',
    steps: [{ id: 'step-dec', title: '完成历史定价复核', status: 'done' }],
    endedAt: isoAt(-360_000),
    usage: { state: 'confirmed', requestId: 'req-dec-1', receiptId: 'rcpt-dec', inputTokens: 60, outputTokens: 80, totalTokens: 140, costCents: 0, currency: 'CNY' },
  };

  const botOverviewDto = (botId: string): GetBotOverviewResult => {
    const bot = botSummaries.find((item) => item.botId === botId) ?? botSummaries[1]!;
    return {
      bot,
      spaces: isRawPreset
        ? [projectSpace, opcorbitSpace, defaultProjectSpace, customProjectSpace, personalSpace]
        : [projectSpace, personalSpace],
      conversationsBySpace: [
        {
          space: projectSpace,
          conversations: [
            {
              conversationId: convId,
              botId: bot.botId,
              space: projectSpace,
              title: '首批试用方案',
              updatedAt: isoAt(-600_000),
            },
          ],
        },
      ],
      workBySpace: [],
      defaultModelId: 'gemini-4-neon',
      modelRevision: 'modelrev-1',
    };
  };

  const botRoleDto = (botId: string): GetBotRoleViewResult => {
    const bot = botSummaries.find((item) => item.botId === botId) ?? botSummaries[1]!;
    return {
      botId: bot.botId,
      space: projectSpace,
      botRevision: bot.botRevision,
      name: bot.name,
      description: bot.responsibility,
      instruction: '严格基于已核对资料输出结论与依据。',
      roleLabel: bot.responsibility,
      trialAvailable: true,
      trialDisclosure: '仅用于当前隔离试聊，不写入正式会话。',
      canManage: true,
      history: [],
      updatedAt: isoAt(-600_000),
    };
  };

  const botAccessDto = (botId: string): AccessViewResult => ({
    botId,
    permissionRevision: 'permrev-1',
    locations: [projectSpace, personalSpace],
    effectiveGrantIds: ['grant-project-opcorbit', 'grant-personal'],
    skills: [
      {
        id: 'skill-evidence',
        skillId: 'skill-evidence',
        label: '证据核验',
        description: '核对文档与表格依据',
        enabled: true,
        editable: true,
      },
    ],
    tools: [
      {
        id: 'tool-read',
        toolId: 'tool-read',
        label: '读取资料',
        description: '读取已授权项目资料',
        mode: 'allow',
        configuredMode: 'allow',
        allowedModes: ['allow', 'confirm', 'deny'],
      },
    ],
  });

  const botAccessAuditDto = (botId: string): AccessAuditResult => ({
    botId,
    permissionRevision: 'permrev-1',
    entries: [],
  });

  const botModelDto = (botId: string): ModelConfigResult => ({
    botId,
    modelRevision: 'modelrev-1',
    defaultModelId: 'gemini-4-neon',
    connectionId: isOfflineStub
      ? 'conn-offline-stub'
      : config.executionChannel === 'byok'
        ? 'conn-byok-prod'
        : 'conn-byos-local',
    connectionStatus: 'available',
    connectionStatusReason: null,
    executionChannel: effectiveModelChannel,
    budgetCents: 5000,
    currency: 'CNY',
    billingOwner: 'owner_personal',
    unavailablePolicyId: 'ask',
    updatedAt: isoAt(-600_000),
  });

  const botUsageDto = (botId: string): BotUsageResult => ({
    botId,
    modelRevision: 'modelrev-1',
    from: new Date(now - 30 * 86_400_000).toISOString().slice(0, 10),
    to: new Date(now).toISOString().slice(0, 10),
    entries: [],
    knownCostCentsByCurrency: {},
    unknownCostRequestIds: [],
  });

  const botKnowledgeDto = (botId: string): GetBotKnowledgeProjectionResult => ({
    botId,
    knowledgeRevision: 'knrev-1',
    libraries: [
      { libraryId: 'lib-product-spec', revision: 'rev-1', scope: projectSpace, label: '产品规格库' },
    ],
    preferences: [],
    effectivePreferenceIds: [],
    effectiveLibraryIds: ['lib-product-spec'],
  });

  const botKnowledgeAuditDto = (botId: string): GetBotPreferenceAuditResult => ({
    botId,
    knowledgeRevision: 'knrev-1',
    entries: [],
  });

  const state: Plane1CockpitClientState = {
    ip01: useIp01Offline
      ? {
          deploymentId: 'wb30-harness-offline',
          bootGeneration: 1,
          state: 'ready',
          reason: null,
          channels: ['offline-stub'],
          mode: IP01_INTERNAL_MODE,
          notice: IP01_INTERNAL_NOTICE,
          retryInterceptionSupported: false,
          externalCustomerDeliveryBlocked: true,
        }
      : undefined,
    executionMode: config.executionChannel === 'byok' ? 'byok' : 'byos_internal_self_use',
    bots: isRawPreset
      ? [
          { id: 'bot_cos', name: 'Chief of Staff Coordinator', roleLabel: 'cos', status: 'idle', pendingNeedsYouCount: 0 },
          { id: 'bot_researcher', name: 'Technical & Market Researcher', roleLabel: 'researcher', status: 'idle', pendingNeedsYouCount: 1 },
          { id: 'bot_intake', name: 'Requirement Intake & Triage', roleLabel: 'intake', status: 'idle', pendingNeedsYouCount: 0 },
          { id: 'bot_engineer', name: 'Implementation & Verification Engineer', roleLabel: 'engineer', status: 'idle', pendingNeedsYouCount: 0 },
          { id: 'bot_release', name: 'Release Gate & Audit Steward', roleLabel: 'release', status: 'idle', pendingNeedsYouCount: 0 },
          { id: 'bot_custom_99', name: 'Acme Custom Analyst', roleLabel: 'Tracks weekly SaaS pricing', status: 'idle', pendingNeedsYouCount: 0 },
        ]
      : [
          { id: 'bot_cos', name: '幕僚长', status: isBotOnlyPreset ? 'running' : 'idle', pendingNeedsYouCount: 0 },
          { id: 'bot_researcher', name: '研究员', status: isBotOnlyPreset ? 'waiting_human' : 'idle', pendingNeedsYouCount: 1 },
        ],
    activeBotId: 'bot_researcher',
    worktrees: [],
    activeWorktreeId: null,
    sessions: [],
    quotas: [],
    singleActiveOwnership: {
      active: false,
      ownerBotId: null,
      ownerBotName: null,
      runId: null,
    },
    engines: [
      {
        id: 'agy',
        label: 'Antigravity',
        available: true,
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] }],
      },
    ],
    engineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'high' },
    messages: [],
    decisions: [
      {
        id: 'dec-1',
        botId: 'bot_researcher',
        botName: '研究员',
        title: '批准首批试用名单',
        summary: '建议选 4 家老客户和 2 家新客户参与首批试用。',
        mode: 'single',
        riskLevel: 'low',
        state: 'read',
        version: 1,
        policyEpoch: 1,
        isRead: false,
        targetLabel: isRawPreset ? 'wb30-buycn' : 'OpcOrbit',
        options: [
          { id: 'opt-approve', label: '批准执行', description: '按首批 6 家名单启动试用' },
        ],
        createdAt: isoAt(-600_000),
      },
    ],
    diffFiles: [],
    diffAnnotations: [],
    browserOps: null,
    isTurnRunning: isLiveStatusPreset && !isEmptyTasksPreset,
    activeRunId: (isLiveStatusPreset || isDelayedRecoveryPreset || isMidflightCancelPreset) && !isEmptyTasksPreset ? runId : null,
    activeSourceScope: isLiveStatusPreset && !isEmptyTasksPreset
      ? { projectId, botId: 'bot_researcher', conversationId: convId }
      : null,
    lastRevocationReason: null,
    errorMessage: null,
  };
  let homeFetchAttempts = 0;
  let runFetchAttempts = 0;
  let decisionSourceFetchAttempts = 0;
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const botsResult: GetBotsResult = {
    space: projectSpace,
    items: botSummaries,
    counts: { active: botSummaries.length, draft: 0, paused: 0, deactivated: 0, unknown: 0, startable: botSummaries.length },
  };
  const templatesResult: GetBotTemplatesResult = { items: [] };

  const adapterStub = {
    getState: () => state,
    hydrateWorkspace: async () => undefined,
    workspaceIndex: async () => index,
    readThread: async (botId: string, conversationId: string) => ({
      ok: true as const,
      botId,
      messages: conversationDto.messages.map((m) => ({
        id: m.ref.messageId,
        role: m.role,
        content: m.text,
        timestamp: m.createdAt,
      })),
      sessions: [],
      sourceScope: { projectId, botId, conversationId },
      sourceLinksByMessageId: [],
    }),
    selectThread: async () => undefined,
    searchWorkspace: async () => [],
    refreshDecisions: async () => undefined,
    onSendMessage: async () => undefined,
    onMarkDecisionRead: async () => undefined,
    onInitiateDecisionConfirm: async () => ({
      decisionId: 'dec-1',
      challengeToken: 'ch-1',
      expiresAt: isoAt(300_000),
    }),
    onSubmitDecision: async () => ({ ok: true, status: 'approved_persisted' }),
    onLookupDecision: async () => state.decisions[0] ?? null,
    ip01Actions: {
      listReports: async () => ({ reports: [] }),
      listDrafts: async () => [],
      onSaveDraft: async () => undefined,
      editDraft: async () => undefined,
      recordWork: async () => undefined,
    },
    wb30: {
      getHome: () => {
        if (isDelayedRecoveryPreset) {
          homeFetchAttempts += 1;
          if (homeFetchAttempts === 1) {
            return Promise.resolve({
              ok: false as const,
              status: 503,
              code: 'NETWORK_ERROR' as const,
              message: 'temporary home error',
              retryable: true,
              error: { code: 'NETWORK_ERROR' as const, httpStatus: 503, message: 'temporary home error', retryable: true },
            });
          }
        }
        return ok(homeDto);
      },
      setTaskCompletion: () => ok({ receipt: { receiptId: 'r-1', operationId: 'op-1', revision: 'rev-2', recordedAt: isoAt(0) }, taskId: 'task-1', done: true, revision: 'rev-2' }),
      setDecisionDeferral: () => ok({ receipt: { receiptId: 'r-2', operationId: 'op-2', revision: 'rev-2', recordedAt: isoAt(0) }, decisionId: 'dec-1', deferred: true, until: null, decisionStatePreserved: true as const }),
      getDecisionSource: async (decisionId: string) => {
        if (config.unverifiedDecisionSource) {
          return ok({ status: 'unavailable' as const, decisionId, reason: 'source_unavailable' });
        }
        if (isDelayedRecoveryPreset && decisionId === 'dec-1') {
          decisionSourceFetchAttempts += 1;
          if (decisionSourceFetchAttempts === 1) {
            return {
              ok: false as const,
              status: 503,
              code: 'NETWORK_ERROR' as const,
              message: 'temporary decision source error',
              retryable: true,
              error: { code: 'NETWORK_ERROR' as const, httpStatus: 503, message: 'temporary decision source error', retryable: true },
            };
          }
        }
        return decisionId === 'dec-1'
          ? ok(decisionSource)
          : ok({ status: 'unavailable' as const, decisionId, reason: 'source_unavailable' });
      },
      reconcileDecisionOperation: () => ok({ status: 'pending' as const, operationId: 'op-1', decisionId: 'dec-1', currentDecisionVersion: 1, versionChanged: false, keepLocked: true as const, reason: 'pending' }),
      listBots: () =>
        config.omitDirectory
          ? Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'directory omitted', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'directory omitted', retryable: false } })
          : ok(botsResult),
      listBotTemplates: () => ok(templatesResult),
      getBotOverview: (botId: string) =>
        config.omitBotOverview
          ? Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'overview omitted', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'overview omitted', retryable: false } })
          : ok(botOverviewDto(botId)),
      getBotRole: (botId: string) => ok(botRoleDto(botId)),
      getBotAccess: (botId: string) => ok(botAccessDto(botId)),
      getBotAccessAudit: (botId: string) => ok(botAccessAuditDto(botId)),
      getBotModel: (botId: string) => ok(botModelDto(botId)),
      getBotUsage: (botId: string) => ok(botUsageDto(botId)),
      getBotKnowledge: (botId: string) => ok(botKnowledgeDto(botId)),
      getBotKnowledgeAudit: (botId: string) => ok(botKnowledgeAuditDto(botId)),
      getConversation: (requestedConvId: string) => {
        if (requestedConvId === convDecId) {
          return ok({
            ...conversationDto,
            conversationId: convDecId,
            title: '定价复核讨论',
            messages: [
              {
                ref: { space: projectSpace, botId: 'bot_researcher', conversationId: convDecId, messageId: 'msg-dec-1', revision: 'rev-1' },
                role: 'user',
                authorId: 'owner-zane',
                text: '请复核定价档位并提交决定。',
                createdAt: isoAt(-400_000),
                requestId: 'req-dec-1',
                runId: isMidflightCancelPreset ? decRunId : null,
                attachmentIds: [],
                contextRevision: null,
                quoteRefs: [],
              },
            ],
            sourceLinks: [],
          });
        }
        if (requestedConvId === convIdleId) {
          return ok({
            ...conversationDto,
            conversationId: convIdleId,
            title: '历史归档讨论',
            messages: [],
            sourceLinks: [],
          });
        }
        return ok(conversationDto);
      },
      getMessageEvidence: (messageId: string) =>
        messageId === replyMsgId
          ? ok(evidenceDto)
          : Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'no evidence', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'no evidence', retryable: false } }),
      getRun: async (requestedRunId: string) => {
        if (requestedRunId === decRunId && isMidflightCancelPreset) return ok(decRunDto);
        if (requestedRunId === runId) {
          runFetchAttempts += 1;
          if (isDelayedRecoveryPreset) {
            if (runFetchAttempts === 1) {
              return {
                ok: false as const,
                status: 503,
                code: 'NETWORK_ERROR' as const,
                message: 'temporary run fetch error',
                retryable: true,
                error: { code: 'NETWORK_ERROR' as const, httpStatus: 503, message: 'temporary run fetch error', retryable: true },
              };
            }
          } else if (isMidflightCancelPreset && runFetchAttempts === 1) {
            await delay(260);
          }
          return ok(runDto);
        }
        return { ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'run not found', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'run not found', retryable: false } };
      },
      getOperation: () => Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'not found', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'not found', retryable: false } }),
      getArtifactPlan: () => Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'not found', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'not found', retryable: false } }),
      getPlan: () => Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'not found', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'not found', retryable: false } }),
      getAttachmentSelection: () => ok({ available: false as const, attachmentId: 'att-1', fileRevision: '1', sheet: '客户清单', range: { kind: 'rows' as const, from: 2, to: 7 }, reason: 'harness_only' }),
      createConversation: () => ok({ receipt: { receiptId: 'r-c', operationId: 'op-c', revision: 'rev-1', recordedAt: isoAt(0) }, conversationId: convId, messageId: userMsgId, runId, actualExecutionChannel: config.executionChannel, actualModelVersion: isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' }),
      createTurn: () => ok({ receipt: { receiptId: 'r-t', operationId: 'op-t', revision: 'rev-3', recordedAt: isoAt(0) }, conversationId: convId, messageId: 'msg-user-2', runId, actualExecutionChannel: config.executionChannel, actualModelVersion: isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' }),
      stopRun: () => ok({ receipt: { receiptId: 'r-s', operationId: 'op-s', revision: 'rev-3', recordedAt: isoAt(0) }, runId, state: 'stopped' as const, stopReceiptId: 'stop-1', alreadyTerminal: false }),
      stageContext: () => ok({ receipt: { receiptId: 'r-ctx', operationId: 'op-ctx', revision: 'rev-1', recordedAt: isoAt(0) }, contextRevision: 'ctx-1', conversationId: convId, messageIds: [], selections: [], knowledgeRefs: [], noTransfer: false }),
      createBookmark: (input: { readonly source: typeof conversationDto.messages[number]['ref']; readonly targetMessageId: string }) =>
        ok({ receipt: { receiptId: 'r-b', operationId: 'op-b', revision: 'rev-1', recordedAt: isoAt(0) }, bookmarkId: `bmk-${input.targetMessageId}`, source: input.source, visibility: 'private_personal' as const }),
      createArtifact: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createPlanTasks: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBotPreview: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      pauseBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      resumeBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      copyBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      patchBotRole: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBotTrial: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      patchBotAccess: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      patchBotModel: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBotPreference: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      confirmBotPreference: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      revokeBotPreference: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      patchBotKnowledge: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
    },
  };

  return {
    adapter: adapterStub as unknown as HttpCockpitAdapter,
    state,
  };
}

const mountEl = document.getElementById('root');
if (!mountEl) throw new Error('Missing #root container');
const root = createRoot(mountEl);
let renderSeq = 0;

window.__wb30MacHarness = {
  render(config) {
    localStorage.clear();
    localStorage.setItem('orbit-theme', config.theme === 'dark' ? 'dark' : 'light');
    const { adapter, state } = createHarnessData(config);
    renderSeq += 1;
    const wb = (
      <UnifiedWorkbench
        key={renderSeq}
        adapter={adapter}
        state={state}
        profile={{
          displayName: 'Zane',
          projectName: config.fixturePreset === 'raw-ids-and-english-bots' ? 'wb30-buycn' : 'OpcOrbit',
        }}
        chromeVariant={config.chromeVariant}
        disableUrlSync
      />
    );
    root.render(
      config.withTopStatusBar ? (
        <div style={{ display: 'flex', flexDirection: 'column', width: '100vw', height: '100vh', overflow: 'hidden' }}>
          <div data-testid="host-top-status-bar" style={{ height: '40px', flex: '0 0 40px', boxSizing: 'border-box' }}>
            Desktop Status Bar
          </div>
          <div data-testid="host-wb-wrapper" style={{ height: 'calc(100vh - 40px)', minHeight: 0, overflow: 'hidden' }}>
            {wb}
          </div>
        </div>
      ) : wb,
    );
  },
};
