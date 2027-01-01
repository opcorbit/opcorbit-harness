// SPDX-License-Identifier: Apache-2.0
// Isolated in-memory WB30 projection harness for full-stack Chromium verification of UnifiedWorkbench.
// Honestly distinguishes 'byos_internal_self_use' vs 'offline-stub' and never fabricates live BYOS.

import '../../../../app/cockpit/workbench.css';
import { createRoot } from 'react-dom/client';
import { UnifiedWorkbench } from '../../../../app/cockpit/UnifiedWorkbench';
import type { WorkbenchChromeVariant, WorkbenchRuntimeHealth } from '../../../../app/cockpit/wb30/host-contract';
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
import { HttpCockpitAdapter } from '@opcorbit/plane1-cockpit-runtime/adapter';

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
  readonly runtimeHealth?: WorkbenchRuntimeHealth;
  readonly customTitle?: string;
  readonly httpWorkspaceReads?: boolean;
  readonly emptyThreads?: boolean;
  readonly evidenceFactText?: string;
  readonly omitEvidence?: boolean;
  readonly failWorkspaceIndex?: 'network' | 'forbidden-403' | 'not-found-404';
  readonly failBotModelNetwork?: boolean;
  readonly failRunFast?: boolean;
  readonly dualRunPartialFail?: boolean;
  readonly failDecisionSource503?: boolean;
  readonly decisionVersion?: number;
  readonly holdGetHome?: boolean;
  readonly trackRunWithoutLiveTurn?: boolean;
  readonly completedRunOnEmpty?: boolean;
}

export interface MacEmbedHarnessStats {
  readonly adapterIndex: number;
  readonly workspaceIndexCalls: number;
  readonly revocationEpoch: number;
  readonly getHomeCalls: number;
  readonly getRunCalls: number;
  readonly getDecisionSourceCalls: number;
  readonly createTurnCalls: number;
  readonly createConversationCalls: number;
  readonly createTurnOpIds: readonly string[];
  readonly createConversationOpIds: readonly string[];
  readonly createBotCalls: number;
  readonly createBotPreviewCalls: number;
  readonly createBookmarkCalls: number;
  readonly abortedPreviewCalls: number;
  readonly abortedTrialCalls: number;
  readonly markDecisionReadCalls: number;
  readonly retryRuntimeCalls: number;
  readonly heldHomeCount: number;
  readonly heldRunCount: number;
  readonly heldTurnCount: number;
  readonly heldConvCount: number;
  readonly heldGetConvCount: number;
}

export interface MacEmbedFaultPatch {
  readonly failHome503?: boolean;
  readonly failHomeNetwork?: boolean;
  readonly failHomeHttp503NetworkCode?: boolean;
  readonly failDecisionSource503?: boolean;
  readonly failRun503?: boolean;
  readonly failRunNetwork?: boolean;
  readonly failRunHttp503NetworkCode?: boolean;
  readonly holdGetHome?: boolean;
  readonly holdNextGetHomeSnapshot?: boolean;
  readonly holdNextGetRun?: boolean;
  readonly holdCreateTurn?: boolean;
  readonly holdCreateConversation?: boolean;
  readonly holdNextGetConversation?: boolean;
  readonly holdBotPreview?: boolean;
  readonly holdBotTrial?: boolean;
  readonly failConversationNetwork?: boolean;
  readonly failReadThread?: boolean;
  readonly failBotModelNetwork?: boolean;
  readonly failWorkspaceIndex?: 'network' | 'forbidden-403' | 'not-found-404' | null;
  readonly retryTransitionMode?: 'none' | 'sync' | 'promise' | 'reconnecting-to-connected' | 'reconnecting-to-connected-async';
}

declare global {
  interface Window {
    __wb30MacHarness: {
      render: (config: MacEmbedHarnessConfig) => void;
      setRuntimeHealth: (health: WorkbenchRuntimeHealth) => void;
      switchAdapter: (config: MacEmbedHarnessConfig) => void;
      setFaults: (patch: MacEmbedFaultPatch, adapterIndex?: number) => void;
      updateDecisionVersion: (version: number, failDecisionSource503?: boolean) => void;
      resolveHeldHome: (mode?: 'ok' | 'snapshot' | '503' | 'network' | 'error', adapterIndex?: number) => number;
      resolveHeldRun: (mode?: 'ok-running' | 'ok-completed' | 'network' | '503', adapterIndex?: number) => number;
      resolveHeldTurn: (mode?: 'ok' | 'network' | 'throw-network' | 'throw-error', adapterIndex?: number) => number;
      resolveHeldConversation: (mode?: 'ok' | 'network' | 'throw-network' | 'throw-error', adapterIndex?: number) => number;
      resolveHeldGetConversation: (mode?: 'ok' | 'network', adapterIndex?: number) => number;
      getStats: (adapterIndex?: number) => MacEmbedHarnessStats;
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
    threads: config.emptyThreads
      ? []
      : hasMultiThreadPreset
        ? [
            { conversationId: convId, botId: 'bot_researcher', title: config.customTitle ?? '首批试用方案', updatedAt: isoAt(-180_000) },
            { conversationId: convDecId, botId: 'bot_researcher', title: '定价复核讨论', updatedAt: isoAt(-360_000) },
            { conversationId: convIdleId, botId: 'bot_researcher', title: '历史归档讨论', updatedAt: isoAt(-720_000) },
          ]
        : [
            { conversationId: convId, botId: 'bot_researcher', title: config.customTitle ?? '首批试用方案', updatedAt: isoAt(-600_000) },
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
        decisionVersion: config.decisionVersion ?? 1,
        revision: `rev-${config.decisionVersion ?? 1}`,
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
    decisionVersion: config.decisionVersion ?? 1,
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
    title: config.customTitle ?? '首批试用方案',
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
        fact: config.evidenceFactText ?? '6 家候选客户均完成接入确认。',
      },
    ],
    answerComplete: true,
  };

  const isActiveRunPreset = (isLiveStatusPreset || isDelayedRecoveryPreset || isMidflightCancelPreset) && !config.completedRunOnEmpty;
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
        version: config.decisionVersion ?? 1,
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
    isTurnRunning: isLiveStatusPreset && !isEmptyTasksPreset && !config.trackRunWithoutLiveTurn && !config.completedRunOnEmpty,
    activeRunId: ((isLiveStatusPreset || isDelayedRecoveryPreset || isMidflightCancelPreset) && !isEmptyTasksPreset) || config.trackRunWithoutLiveTurn || config.completedRunOnEmpty ? runId : null,
    activeSourceScope: isLiveStatusPreset && !isEmptyTasksPreset && !config.trackRunWithoutLiveTurn && !config.completedRunOnEmpty
      ? { projectId, botId: 'bot_researcher', conversationId: convId }
      : null,
    lastRevocationReason: null,
    errorMessage: null,
  };
  let homeFetchAttempts = 0;
  let runFetchAttempts = 0;
  let decisionSourceFetchAttempts = 0;
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const faults = {
    failHome503: false,
    failHomeNetwork: false,
    failHomeHttp503NetworkCode: false,
    failDecisionSource503: Boolean(config.failDecisionSource503),
    failRun503: Boolean(config.failRunFast),
    failRunNetwork: false,
    failRunHttp503NetworkCode: false,
    holdGetHome: Boolean(config.holdGetHome),
    holdNextGetHomeSnapshot: false,
    holdNextGetRun: false,
    holdCreateTurn: false,
    holdCreateConversation: false,
    holdNextGetConversation: false,
    holdBotPreview: false,
    holdBotTrial: false,
    failConversationNetwork: false,
    failReadThread: false,
    failBotModelNetwork: Boolean(config.failBotModelNetwork),
    failWorkspaceIndex: config.failWorkspaceIndex ?? null,
    retryTransitionMode: 'none' as 'none' | 'sync' | 'promise' | 'reconnecting-to-connected' | 'reconnecting-to-connected-async',
    decisionVersion: config.decisionVersion ?? 1,
  };
  const counters = {
    workspaceIndexCalls: 0,
    revocationEpoch: 0,
    getHomeCalls: 0,
    getRunCalls: 0,
    getDecisionSourceCalls: 0,
    createTurnCalls: 0,
    createConversationCalls: 0,
    createTurnOpIds: [] as string[],
    createConversationOpIds: [] as string[],
    createBotCalls: 0,
    createBotPreviewCalls: 0,
    createBookmarkCalls: 0,
    abortedPreviewCalls: 0,
    abortedTrialCalls: 0,
    markDecisionReadCalls: 0,
    retryRuntimeCalls: 0,
  };
  const heldHomes: Array<{ resolve: (res: Wb30ClientResponse<GetHomeResult>) => void; reject: (error: Error) => void; snapshot?: GetHomeResult }> = [];
  const heldRuns: Array<(res: Wb30ClientResponse<GetRunResult>) => void> = [];
  const heldTurns: Array<{ resolve: (res: Wb30ClientResponse<unknown>) => void; reject: (err: unknown) => void; operationId: string }> = [];
  const heldConvs: Array<{ resolve: (res: Wb30ClientResponse<unknown>) => void; reject: (err: unknown) => void; operationId: string }> = [];
  const heldGetConvs: Array<{ resolve: (res: Wb30ClientResponse<Wb30ThreadConversationResult>) => void; conv: Wb30ThreadConversationResult }> = [];
  const errResp = (status: number, code: 'NETWORK_ERROR' | 'HTTP_ERROR', message: string) => ({
    ok: false as const,
    status,
    code,
    message,
    retryable: true,
    error: { code, httpStatus: status, message, retryable: true },
  });
  const currentHomeDto = (): GetHomeResult => ({
    ...homeDto,
    decisions: homeDto.decisions.map((d) =>
      d.decisionId === 'dec-1' ? { ...d, decisionVersion: faults.decisionVersion, revision: `rev-${faults.decisionVersion}` } : d,
    ),
  });
  const currentDecisionSource = (): GetDecisionSourceResult => ({
    ...decisionSource,
    decisionVersion: faults.decisionVersion,
  });

  const botsResult: GetBotsResult = {
    space: projectSpace,
    items: botSummaries,
    counts: { active: botSummaries.length, draft: 0, paused: 0, deactivated: 0, unknown: 0, startable: botSummaries.length },
  };
  const templatesResult: GetBotTemplatesResult = { items: [] };

  // Exercise the non-IP01 HTTP read paths and the real revocation notification.
  const httpReads = config.httpWorkspaceReads
    ? new HttpCockpitAdapter({ baseUrl: location.origin, sessionToken: '' }) : undefined;
  httpReads?.subscribeDraftRevocation((epoch) => { counters.revocationEpoch = epoch; });
  const adapterStub = {
    getState: () => state,
    hydrateWorkspace: async () => undefined,
    workspaceIndex: async () => {
      counters.workspaceIndexCalls += 1;
      if (httpReads) return httpReads.workspaceIndex();
      if (faults.failWorkspaceIndex === 'network') throw new TypeError('Failed to fetch');
      if (faults.failWorkspaceIndex === 'forbidden-403') throw Object.assign(new Error('加载 /api/plane1/ip01/workspace 失败（HTTP 403）'), { status: 403, code: 'FORBIDDEN' });
      if (faults.failWorkspaceIndex === 'not-found-404') throw Object.assign(new Error('查看权限已失效。'), { status: 404, code: 'NOT_FOUND' });
      return index;
    },
    readThread: async (botId: string, conversationId: string) => {
      if (faults.failReadThread) throw new TypeError('Failed to fetch');
      return {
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
      };
    },
    selectThread: async () => undefined,
    searchWorkspace: async () => [],
    refreshDecisions: async () => undefined,
    onSendMessage: async () => undefined,
    onMarkDecisionRead: async () => { counters.markDecisionReadCalls += 1; },
    onInitiateDecisionConfirm: async () => ({
      decisionId: 'dec-1',
      challengeToken: 'ch-1',
      expiresAt: isoAt(300_000),
    }),
    onSubmitDecision: async () => ({ ok: true, status: 'approved_persisted' }),
    onLookupDecision: async () => state.decisions[0] ?? null,
    ip01Actions: {
      listReports: async () => httpReads ? httpReads.ip01Actions.listReports() : { reports: [] },
      listDrafts: async () => [],
      onSaveDraft: async () => undefined,
      editDraft: async () => undefined,
      recordWork: async () => undefined,
    },
    wb30: {
      getHome: () => {
        counters.getHomeCalls += 1;
        if (faults.holdNextGetHomeSnapshot) {
          faults.holdNextGetHomeSnapshot = false;
          const snapshot = structuredClone(currentHomeDto());
          return new Promise<Wb30ClientResponse<GetHomeResult>>((resolve, reject) => {
            heldHomes.push({ resolve, reject, snapshot });
          });
        }
        if (faults.holdGetHome) {
          return new Promise<Wb30ClientResponse<GetHomeResult>>((resolve, reject) => {
            heldHomes.push({ resolve, reject });
          });
        }
        if (faults.failHomeNetwork) return Promise.resolve(errResp(0, 'NETWORK_ERROR', 'injected home network error'));
        if (faults.failHomeHttp503NetworkCode) return Promise.resolve(errResp(503, 'NETWORK_ERROR', 'http 503 with network error code'));
        if (faults.failHome503) return Promise.resolve(errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR'));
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
        return ok(currentHomeDto());
      },
      setTaskCompletion: () => ok({ receipt: { receiptId: 'r-1', operationId: 'op-1', revision: 'rev-2', recordedAt: isoAt(0) }, taskId: 'task-1', done: true, revision: 'rev-2' }),
      setDecisionDeferral: () => ok({ receipt: { receiptId: 'r-2', operationId: 'op-2', revision: 'rev-2', recordedAt: isoAt(0) }, decisionId: 'dec-1', deferred: true, until: null, decisionStatePreserved: true as const }),
      getDecisionSource: async (decisionId: string) => {
        counters.getDecisionSourceCalls += 1;
        if (config.unverifiedDecisionSource) {
          return ok({ status: 'unavailable' as const, decisionId, reason: 'source_unavailable' });
        }
        if (faults.failDecisionSource503 && decisionId === 'dec-1') {
          return errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR');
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
          ? ok(currentDecisionSource())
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
      getBotModel: (botId: string) =>
        faults.failBotModelNetwork
          ? Promise.resolve(errResp(0, 'NETWORK_ERROR', 'injected model network error'))
          : ok(botModelDto(botId)),
      getBotUsage: (botId: string) => ok(botUsageDto(botId)),
      getBotKnowledge: (botId: string) => ok(botKnowledgeDto(botId)),
      getBotKnowledgeAudit: (botId: string) => ok(botKnowledgeAuditDto(botId)),
      getConversation: (requestedConvId: string) => {
        if (faults.failConversationNetwork) return Promise.resolve(errResp(0, 'NETWORK_ERROR', 'injected conversation network error'));
        const resolvedConv: Wb30ThreadConversationResult = requestedConvId === convDecId
          ? {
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
                  runId: isMidflightCancelPreset || config.dualRunPartialFail ? decRunId : null,
                  attachmentIds: [],
                  contextRevision: null,
                  quoteRefs: [],
                },
              ],
              sourceLinks: [],
            }
          : requestedConvId === convIdleId
            ? { ...conversationDto, conversationId: convIdleId, title: '历史归档讨论', messages: [], sourceLinks: [] }
            : conversationDto;
        if (faults.holdNextGetConversation) {
          faults.holdNextGetConversation = false;
          return new Promise<Wb30ClientResponse<Wb30ThreadConversationResult>>((resolve) => {
            heldGetConvs.push({ resolve, conv: resolvedConv });
          });
        }
        return ok(resolvedConv);
      },
      getMessageEvidence: (messageId: string) =>
        !config.omitEvidence && messageId === replyMsgId
          ? ok(evidenceDto)
          : Promise.resolve({ ok: false as const, status: 404, code: 'NOT_FOUND' as const, message: 'no evidence', retryable: false, error: { code: 'NOT_FOUND' as const, httpStatus: 404, message: 'no evidence', retryable: false } }),
      getRun: async (requestedRunId: string) => {
        counters.getRunCalls += 1;
        if (faults.holdNextGetRun) {
          faults.holdNextGetRun = false;
          return new Promise<Wb30ClientResponse<GetRunResult>>((resolve) => {
            heldRuns.push(resolve);
          });
        }
        if (faults.failRunNetwork) return errResp(0, 'NETWORK_ERROR', 'injected run network error');
        if (faults.failRunHttp503NetworkCode) return errResp(503, 'NETWORK_ERROR', 'http 503 run network code');
        if (requestedRunId === decRunId && config.dualRunPartialFail) {
          return faults.failRun503 ? errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR') : ok({ ...decRunDto, state: 'running', endedAt: null });
        }
        if (requestedRunId === decRunId && isMidflightCancelPreset) return ok(decRunDto);
        if (requestedRunId === runId) {
          runFetchAttempts += 1;
          if (faults.failRun503 && !config.dualRunPartialFail) {
            return errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR');
          }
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
      createConversation: (input?: { readonly operationId?: string }) => {
        counters.createConversationCalls += 1;
        const opId = input?.operationId ?? 'op-c';
        counters.createConversationOpIds.push(opId);
        if (faults.holdCreateConversation) {
          return new Promise((resolve, reject) => { heldConvs.push({ resolve, reject, operationId: opId }); });
        }
        return ok({ receipt: { receiptId: 'r-c', operationId: opId, revision: 'rev-1', recordedAt: isoAt(0) }, conversationId: convId, messageId: userMsgId, runId, actualExecutionChannel: config.executionChannel, actualModelVersion: isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' });
      },
      createTurn: (_cid?: string, input?: { readonly operationId?: string }) => {
        counters.createTurnCalls += 1;
        const opId = input?.operationId ?? 'op-t';
        counters.createTurnOpIds.push(opId);
        if (faults.holdCreateTurn) {
          return new Promise((resolve, reject) => { heldTurns.push({ resolve, reject, operationId: opId }); });
        }
        return ok({ receipt: { receiptId: 'r-t', operationId: opId, revision: 'rev-3', recordedAt: isoAt(0) }, conversationId: convId, messageId: 'msg-user-2', runId, actualExecutionChannel: config.executionChannel, actualModelVersion: isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' });
      },
      stopRun: () => ok({ receipt: { receiptId: 'r-s', operationId: 'op-s', revision: 'rev-3', recordedAt: isoAt(0) }, runId, state: 'stopped' as const, stopReceiptId: 'stop-1', alreadyTerminal: false }),
      stageContext: () => ok({ receipt: { receiptId: 'r-ctx', operationId: 'op-ctx', revision: 'rev-1', recordedAt: isoAt(0) }, contextRevision: 'ctx-1', conversationId: convId, messageIds: [], selections: [], knowledgeRefs: [], noTransfer: false }),
      createBookmark: (input: { readonly source: typeof conversationDto.messages[number]['ref']; readonly targetMessageId: string }) => {
        counters.createBookmarkCalls += 1;
        return ok({ receipt: { receiptId: 'r-b', operationId: 'op-b', revision: 'rev-1', recordedAt: isoAt(0) }, bookmarkId: `bmk-${input.targetMessageId}`, source: input.source, visibility: 'private_personal' as const });
      },
      createArtifact: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createPlanTasks: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBot: () => {
        counters.createBotCalls += 1;
        return Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } });
      },
      createBotPreview: (_input?: unknown, signal?: AbortSignal) => {
        counters.createBotPreviewCalls += 1;
        if (faults.holdBotPreview) {
          return new Promise((resolve) => {
            const onAbort = () => {
              counters.abortedPreviewCalls += 1;
              resolve(errResp(0, 'NETWORK_ERROR', 'signal is aborted without reason'));
            };
            if (signal?.aborted) { onAbort(); return; }
            signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } });
      },
      pauseBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      resumeBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      copyBot: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      patchBotRole: () => Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } }),
      createBotTrial: (_botId?: string, _input?: unknown, signal?: AbortSignal) => {
        if (faults.holdBotTrial) {
          return new Promise((resolve) => {
            const onAbort = () => {
              counters.abortedTrialCalls += 1;
              resolve(errResp(0, 'NETWORK_ERROR', 'signal is aborted without reason'));
            };
            if (signal?.aborted) { onAbort(); return; }
            signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve({ ok: false as const, status: 400, code: 'BAD_REQUEST' as const, message: 'harness', retryable: false, error: { code: 'BAD_REQUEST' as const, httpStatus: 400, message: 'harness', retryable: false } });
      },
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
    faults,
    counters,
    heldHomes,
    heldRuns,
    heldTurns,
    heldConvs,
    heldGetConvs,
    currentHomeDto,
    runDto,
    convId,
    userMsgId,
    runId,
    isOfflineStub,
    errResp,
  };
}

type HarnessSession = ReturnType<typeof createHarnessData> & { config: MacEmbedHarnessConfig; runtimeHealth: WorkbenchRuntimeHealth };

const mountEl = document.getElementById('root');
if (!mountEl) throw new Error('Missing #root container');
const root = createRoot(mountEl);
let renderSeq = 0;
let sessions: HarnessSession[] = [];
let activeSession: HarnessSession | null = null;

function paint(session: HarnessSession) {
  const wb = (
    <UnifiedWorkbench
      key={renderSeq}
      adapter={session.adapter}
      state={session.state}
      profile={{
        displayName: 'Zane',
        projectName: session.config.fixturePreset === 'raw-ids-and-english-bots' ? 'wb30-buycn' : 'OpcOrbit',
      }}
      chromeVariant={session.config.chromeVariant}
      runtimeHealth={session.runtimeHealth}
      onRetryRuntime={session.faults.retryTransitionMode === 'sync' ? () => {
        session.counters.retryRuntimeCalls += 1;
        session.runtimeHealth = 'connected';
        paint(session);
      } : async () => {
        session.counters.retryRuntimeCalls += 1;
        if (session.faults.retryTransitionMode === 'promise') {
          await Promise.resolve();
          session.runtimeHealth = 'connected';
          paint(session);
        } else if (session.faults.retryTransitionMode === 'reconnecting-to-connected') {
          session.runtimeHealth = 'reconnecting';
          paint(session);
          await new Promise((r) => setTimeout(r, 30));
          session.runtimeHealth = 'connected';
          paint(session);
          await new Promise((r) => setTimeout(r, 30));
        } else if (session.faults.retryTransitionMode === 'reconnecting-to-connected-async') {
          setTimeout(() => {
            session.runtimeHealth = 'reconnecting';
            paint(session);
            setTimeout(() => {
              session.runtimeHealth = 'connected';
              paint(session);
            }, 30);
          }, 15);
        }
      }}
      disableUrlSync
    />
  );
  root.render(
    session.config.withTopStatusBar ? (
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
}

function resolveSession(adapterIndex?: number): HarnessSession {
  const s = adapterIndex === undefined ? activeSession : sessions[adapterIndex];
  if (!s) throw new Error(`Missing harness session for index ${String(adapterIndex)}`);
  return s;
}

window.__wb30MacHarness = {
  render(config) {
    localStorage.clear();
    localStorage.setItem('orbit-theme', config.theme === 'dark' ? 'dark' : 'light');
    renderSeq += 1;
    const session: HarnessSession = {
      ...createHarnessData(config),
      config,
      runtimeHealth: config.runtimeHealth ?? 'connected',
    };
    sessions = [session];
    activeSession = session;
    paint(session);
  },
  setRuntimeHealth(health) {
    const s = resolveSession();
    s.runtimeHealth = health;
    paint(s);
  },
  switchAdapter(config) {
    const session: HarnessSession = {
      ...createHarnessData(config),
      config,
      runtimeHealth: config.runtimeHealth ?? 'connected',
    };
    sessions.push(session);
    activeSession = session;
    paint(session);
  },
  setFaults(patch, adapterIndex) {
    const s = resolveSession(adapterIndex);
    Object.assign(s.faults, patch);
  },
  updateDecisionVersion(version, failDecisionSource503) {
    const s = resolveSession();
    s.faults.decisionVersion = version;
    if (failDecisionSource503 !== undefined) s.faults.failDecisionSource503 = failDecisionSource503;
    s.state = {
      ...s.state,
      decisions: s.state.decisions.map((d) => (d.id === 'dec-1' ? { ...d, version } : d)),
    };
    paint(s);
  },
  resolveHeldHome(mode = 'ok', adapterIndex) {
    const s = resolveSession(adapterIndex);
    const entry = s.heldHomes.shift();
    if (!entry) return 0;
    if (mode === 'error') entry.reject(new Error('held home read failed'));
    else if (mode === 'network') entry.resolve(s.errResp(0, 'NETWORK_ERROR', 'held home network error'));
    else if (mode === '503') entry.resolve(s.errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR'));
    else if (mode === 'snapshot' && entry.snapshot) entry.resolve({ ok: true, status: 200, code: 'OK', data: entry.snapshot });
    else entry.resolve({ ok: true, status: 200, code: 'OK', data: s.currentHomeDto() });
    return 1;
  },
  resolveHeldRun(mode = 'ok-running', adapterIndex) {
    const s = resolveSession(adapterIndex);
    const fn = s.heldRuns.shift();
    if (!fn) return 0;
    if (mode === 'network') fn(s.errResp(0, 'NETWORK_ERROR', 'held run network error'));
    else if (mode === '503') fn(s.errResp(503, 'HTTP_ERROR', 'INTERNAL_ERROR'));
    else if (mode === 'ok-completed') fn({ ok: true, status: 200, code: 'OK', data: { ...s.runDto, state: 'completed', endedAt: new Date().toISOString() } });
    else fn({ ok: true, status: 200, code: 'OK', data: { ...s.runDto, state: 'running', endedAt: null } });
    return 1;
  },
  resolveHeldTurn(mode = 'ok', adapterIndex) {
    const s = resolveSession(adapterIndex);
    const entry = s.heldTurns.shift();
    if (!entry) return 0;
    if (mode === 'throw-network') entry.reject(new TypeError('Failed to fetch'));
    else if (mode === 'throw-error') entry.reject(new Error('unexpected client parse failure'));
    else if (mode === 'network') entry.resolve(s.errResp(0, 'NETWORK_ERROR', 'held turn network error'));
    else entry.resolve({ ok: true, status: 200, code: 'OK', data: { receipt: { receiptId: 'r-t', operationId: entry.operationId, revision: 'rev-3', recordedAt: new Date().toISOString() }, conversationId: s.convId, messageId: 'msg-user-2', runId: s.runId, actualExecutionChannel: s.config.executionChannel, actualModelVersion: s.isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' } });
    return 1;
  },
  resolveHeldConversation(mode = 'ok', adapterIndex) {
    const s = resolveSession(adapterIndex);
    const entry = s.heldConvs.shift();
    if (!entry) return 0;
    if (mode === 'throw-network') entry.reject(new TypeError('Failed to fetch'));
    else if (mode === 'throw-error') entry.reject(new Error('unexpected client parse failure'));
    else if (mode === 'network') entry.resolve(s.errResp(0, 'NETWORK_ERROR', 'held conv network error'));
    else entry.resolve({ ok: true, status: 200, code: 'OK', data: { receipt: { receiptId: 'r-c', operationId: entry.operationId, revision: 'rev-1', recordedAt: new Date().toISOString() }, conversationId: s.convId, messageId: s.userMsgId, runId: s.runId, actualExecutionChannel: s.config.executionChannel, actualModelVersion: s.isOfflineStub ? 'offline-stub-v1' : 'gemini-4-neon' } });
    return 1;
  },
  resolveHeldGetConversation(mode = 'ok', adapterIndex) {
    const s = resolveSession(adapterIndex);
    const entry = s.heldGetConvs.shift();
    if (!entry) return 0;
    if (mode === 'network') entry.resolve(s.errResp(0, 'NETWORK_ERROR', 'held getConv network error'));
    else entry.resolve({ ok: true, status: 200, code: 'OK', data: entry.conv });
    return 1;
  },
  getStats(adapterIndex) {
    const idx = adapterIndex ?? sessions.length - 1;
    const s = resolveSession(idx);
    return {
      adapterIndex: idx,
      ...s.counters,
      createTurnOpIds: [...s.counters.createTurnOpIds],
      createConversationOpIds: [...s.counters.createConversationOpIds],
      heldHomeCount: s.heldHomes.length,
      heldRunCount: s.heldRuns.length,
      heldTurnCount: s.heldTurns.length,
      heldConvCount: s.heldConvs.length,
      heldGetConvCount: s.heldGetConvs.length,
    };
  },
};
