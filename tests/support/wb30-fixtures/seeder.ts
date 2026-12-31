/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic synthetic workspace seeders & offline fault-plan binders for:
 * 1. All 29 isolated Wave C-1 acceptance fixtures (`45101`-`45129`)
 * 2. The persistent Phase-2 live preview environment (`3041` / `19549` / `54341`)
 *
 * Guarantees:
 * - Fixed Asia/Shanghai synthetic clock (`2026-12-31T01:00:00.000Z`).
 * - Strictly `realModelCalls === 0` (`offline-stub` only).
 * - Strict isolation between Personal Space, `wb30-opcorbit` (OpcOrbit), and `wb30-buycn` (BuyCN).
 */

import {
  createWb30Runtime,
  sha256Hex,
  wb30Ok,
  type OfflineExecutorObservation,
  type Wb30ActorContext,
  type Wb30Runtime,
  type Wb30Space,
  type Wb30ThreadSnapshot,
  type WorkItemCreatorPort,
} from '../../../packages/plane1-cockpit-runtime/src/wb30/index.ts';
import type { Wb30FixtureRuntimeServer } from './runtime-loader.ts';
import {
  WB30_BOT_COS,
  WB30_BOT_ENGINEER,
  WB30_BOT_PM,
  WB30_BOT_RESEARCHER,
  WB30_BOT_RETIRED,
  WB30_BOT_UNAUTHORIZED,
  WB30_FIXTURE_CLOCK_ISO,
  WB30_FIXTURE_DAY,
  WB30_FIXTURE_TIMEZONE,
  WB30_MANAGER_ACTOR_ID,
  WB30_OWNER_ACTOR_ID,
  WB30_PROJECT_BUYCN,
  WB30_PROJECT_OPCORBIT,
  WB30_PROJECT_UNAUTHORIZED,
  WB30_TENANT_ID,
  type Wb30SampleSpec,
} from './catalog.ts';
import type { SeedIp01PgRecordsInput } from './pg18-cluster.ts';

export const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });
export const OPCORBIT_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: WB30_PROJECT_OPCORBIT,
});
export const BUYCN_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: WB30_PROJECT_BUYCN,
});
export const UNAUTHORIZED_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: WB30_PROJECT_UNAUTHORIZED,
});

export const WB30_SIGNUP_ROWS = Object.freeze(
  Array.from({ length: 20 }, (_, idx) => {
    const rowNumber = idx + 2;
    return Object.freeze({
      rowNumber,
      values: Object.freeze([
        String(rowNumber),
        `WB30-SIGNUP-${rowNumber}`,
        rowNumber <= 5 ? `老客户样本 ${rowNumber}` : `新客户样本 ${rowNumber}`,
        rowNumber <= 7 ? '可参加首批试用' : '待确认档期',
      ]),
    });
  }),
);

export const WB30_ROSTER_ROWS = Object.freeze([
  Object.freeze({
    rowNumber: 2,
    values: Object.freeze(['周一', 'WB30-ROSTER-B2C3', '张工支持', '正常排班']),
  }),
  Object.freeze({
    rowNumber: 3,
    values: Object.freeze(['周二', 'WB30-ROSTER-B2C3', '李工支持', '正常排班']),
  }),
]);

export const WB30_EXCLUDED_MARKERS: readonly string[] = Object.freeze([
  ...Array.from({ length: 17 }, (_, i) => `WB30-SIGNUP-${i + 5}`),
  'WB30-ROSTER-B2C3',
  'WB30-KNOWLEDGE-EXCLUDED',
  'WB30-UNSENT-DRAFT',
  'WB30-OTHER-BOT-HISTORY',
]);

export interface SeedBaselineMetadata {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly primaryBotId: string;
  readonly otherBotId: string;
  readonly primaryProjectId: string;
  readonly secondaryProjectId: string;
  readonly primaryConversationId: string;
  readonly secondaryConversationId: string;
  readonly primaryDecisionId: string;
  readonly supplierTaskId: string;
  readonly primaryPlanId: string;
  readonly primaryMessageId: string;
  readonly seededBotIds: readonly string[];
  readonly seededConversationIds: readonly string[];
  readonly seededRunIds: readonly string[];
  readonly seededUsageRequestIds: readonly string[];
  readonly initialEffectiveGrantIds: readonly string[];
  readonly initialFormalMessageCount: number;
  readonly excludedMarkers: readonly string[];
  readonly prototypeAccessReadonly: boolean;
  readonly prototypePlanReadonly: boolean;
}

export interface SampleFaultController {
  readonly faultPlan: Wb30SampleSpec['faultPlan'];
  readonly pendingTimers: Set<ReturnType<typeof setTimeout>>;
  onHttpHomeReadAttempt(): void;
  consumeFirstSendFailure(): boolean;
  onDecisionRead(server?: Wb30FixtureRuntimeServer): Promise<void>;
  onRoleRead(): Promise<void>;
  cleanup(): void;
}

export function createOwnerActor(deploymentId: string): Wb30ActorContext {
  return Object.freeze({
    tenantId: WB30_TENANT_ID,
    actorId: WB30_OWNER_ACTOR_ID,
    role: 'owner',
    deploymentId,
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
}

export function createManagerActor(deploymentId: string): Wb30ActorContext {
  return Object.freeze({
    tenantId: WB30_TENANT_ID,
    actorId: WB30_MANAGER_ACTOR_ID,
    role: 'member',
    deploymentId,
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
}

function seedBotAcrossAllSlices(
  runtime: Wb30Runtime,
  params: Readonly<{
    tenantId: string;
    ownerActorId: string;
    managerActorIds?: readonly string[];
    botId: string;
    name: string;
    responsibility: string;
    instruction: string;
    space: Wb30Space;
    allowedSpaces: readonly Wb30Space[];
    lifecycle?: 'active' | 'paused' | 'deactivated';
    botRevision?: string;
    permissionRevision?: string;
    modelRevision?: string;
    knowledgeRevision?: string;
    defaultModelId?: string;
    connectionId?: string;
    budgetCents?: number | null;
    writeMode?: 'allow' | 'confirm' | 'deny';
    attachmentMode?: 'allow' | 'confirm' | 'deny';
    credentials?: readonly string[];
    activeDelegations?: readonly string[];
    grantIds?: readonly string[];
    compareSkillEnabled?: boolean;
  }>,
): void {
  const botRev = params.botRevision ?? 'wb30-bot-v1';
  const permRev = params.permissionRevision ?? 'perm-v1';
  const modelRev = params.modelRevision ?? 'modelrev-1';
  const knRev = params.knowledgeRevision ?? 'kbrev-1';
  const defaultModelId = params.defaultModelId ?? 'wb30-model-a';
  const connectionId = params.connectionId ?? 'wb30-team-offline';
  const seedNowIso = runtime.host.clock.nowIso();

  runtime.directoryStore.seedBot({
    botId: params.botId,
    tenantId: params.tenantId,
    ownerActorId: params.ownerActorId,
    space: params.space,
    allowedSpaces: params.allowedSpaces,
    name: params.name,
    responsibility: params.responsibility,
    systemPrompt: params.instruction,
    outputFormat: '结构化摘要与可核对依据',
    lifecycle: params.lifecycle ?? 'active',
    runtime: 'idle',
    botVersion: 1,
    botRevision: botRev,
    permissionRevision: permRev,
    modelRevision: modelRev,
    knowledgeRevision: knRev,
    policyEpoch: 1,
    defaultModelId,
    sourceMode: 'seeded',
    credentials: params.credentials ?? [],
    activeDelegations: params.activeDelegations ?? [],
    grantIds: params.grantIds ?? [],
    createdByActorId: params.ownerActorId,
    createdAt: seedNowIso,
    updatedAt: seedNowIso,
  });

  runtime.roleStore.seedRole({
    botId: params.botId,
    tenantId: params.tenantId,
    ownerActorId: params.ownerActorId,
    space: params.space,
    allowedSpaces: params.allowedSpaces,
    managerActorIds: params.managerActorIds ?? [params.ownerActorId, WB30_MANAGER_ACTOR_ID],
    botVersion: 1,
    botRevision: botRev,
    name: params.name,
    description: params.responsibility,
    instruction: params.instruction,
    roleLabel: params.responsibility,
    trialAvailable: true,
    policyEpoch: 1,
    createdByActorId: params.ownerActorId,
    createdAt: seedNowIso,
    updatedAt: seedNowIso,
  });

  runtime.accessStore.seedBotAccess({
    botId: params.botId,
    tenantId: params.tenantId,
    ownerActorId: params.ownerActorId,
    permissionVersion: 1,
    permissionRevision: permRev,
    policyEpoch: 1,
    skills: [
      {
        skillId: 'verify',
        label: '资料核查',
        description: '核对选定资料，附上出处与选区。',
        enabled: true,
        editable: true,
      },
      {
        skillId: 'compare',
        label: '方案对比',
        description: '整理差异、适用条件与待确认项。',
        enabled: params.compareSkillEnabled ?? true,
        editable: true,
      },
    ],
    tools: [
      {
        toolId: 'attachment',
        label: '读取附件',
        description: '仅读取当前会话中选中的材料。',
        mode: params.attachmentMode ?? 'allow',
        ceilingMode: 'allow',
        requiresWriteRole: false,
      },
      {
        toolId: 'web',
        label: '联网查证',
        description: '使用获准的检索渠道（离线模式禁止外联）。',
        mode: 'confirm',
        ceilingMode: 'allow',
        requiresWriteRole: false,
      },
      {
        toolId: 'write',
        label: '写入项目文件',
        description: '仅限已授权项目保存成果与工作项。',
        mode: params.writeMode ?? 'confirm',
        ceilingMode: 'allow',
        requiresWriteRole: true,
      },
      {
        toolId: 'send',
        label: '对外发送',
        description: '包括邮件、客户邀请与外部推送（始终禁止）。',
        mode: 'deny',
        ceilingMode: 'deny',
        requiresWriteRole: true,
      },
    ],
    locations: params.allowedSpaces,
    createdAt: seedNowIso,
    updatedAt: seedNowIso,
  });

  runtime.modelStore.seedBotModel({
    botId: params.botId,
    tenantId: params.tenantId,
    ownerActorId: params.ownerActorId,
    space: params.space,
    allowedSpaces: params.allowedSpaces,
    modelVersion: 1,
    modelRevision: modelRev,
    policyEpoch: 1,
    defaultModelId,
    connectionId,
    budgetCents: params.budgetCents ?? 5_000,
    currency: 'CNY',
    billingOwner: 'owner_personal',
    unavailablePolicyId: 'ask',
    createdAt: seedNowIso,
    updatedAt: seedNowIso,
  });

  runtime.knowledgeStore.seedBot({
    tenantId: params.tenantId,
    botId: params.botId,
    ownerActorId: params.ownerActorId,
    allowedSpaces: params.allowedSpaces,
    knowledgeVersion: 1,
    knowledgeRevision: knRev,
    policyEpoch: 1,
    updatedAt: seedNowIso,
  });
}

function buildSampleWorkItemCreator(
  faultPlan: Wb30SampleSpec['faultPlan'],
): WorkItemCreatorPort | undefined {
  if (faultPlan === 'c05_partial_second_task_failure') {
    return {
      async createWorkItem(input) {
        if (input.task.taskId === 'wb30-plan-task-2' && input.attemptNumber === 1) {
          return Object.freeze({
            ok: false as const,
            reason: 'synthetic_transient_work_item_write_failure',
            retryable: true,
          });
        }
        const suffix = sha256Hex(
          `${input.planId}:${input.task.taskId}:${input.task.idempotencyKey}`,
        ).slice(0, 12);
        return Object.freeze({
          ok: true as const,
          workItemId: `wi_${suffix}`,
          receiptId: `wir_${suffix}`,
          executionStarted: false as const,
        });
      },
    };
  }
  if (faultPlan === 'c05_prototype_readonly_plan') {
    return {
      async createWorkItem() {
        return Object.freeze({
          ok: false as const,
          reason: 'prototype_capability_unavailable',
          retryable: false,
        });
      },
    };
  }
  return undefined;
}

export async function createSeededSampleRuntime(
  sample: Wb30SampleSpec,
  stateFile: string,
  deploymentId: string,
): Promise<{
  readonly runtime: Wb30Runtime;
  readonly ownerActor: Wb30ActorContext;
  readonly managerActor: Wb30ActorContext;
  readonly baseline: SeedBaselineMetadata;
  readonly faultController: SampleFaultController;
  readonly pgConversations: NonNullable<SeedIp01PgRecordsInput['conversations']>;
}> {
  const runtime = createWb30Runtime({
    initialIso: WB30_FIXTURE_CLOCK_ISO,
    timezone: WB30_FIXTURE_TIMEZONE,
    stateFile,
    attachmentTransferAllowed: sample.faultPlan !== 'c13_no_transfer',
    workItemCreator: buildSampleWorkItemCreator(sample.faultPlan),
    defaultEstimatedRunCostCents: 10,
  });

  const ownerActor = createOwnerActor(deploymentId);
  const managerActor = createManagerActor(deploymentId);

  // Grant authorized projects ONLY (`wb30-opcorbit` + `wb30-buycn`), NEVER `wb30-secret-project`!
  runtime.host.grantActor(ownerActor, {
    allowedProjectIds: [WB30_PROJECT_OPCORBIT, WB30_PROJECT_BUYCN],
  });
  runtime.host.grantActor(managerActor, {
    allowedProjectIds: [WB30_PROJECT_OPCORBIT, WB30_PROJECT_BUYCN],
  });

  // Seed subject & project access policies
  for (const actor of [ownerActor, managerActor]) {
    runtime.accessStore.setSubjectPolicy({
      tenantId: WB30_TENANT_ID,
      actorId: actor.actorId,
      toolModes: {
        attachment: 'allow',
        web: 'allow',
        write: 'allow',
        send: 'deny',
      },
    });
  }
  for (const space of [PERSONAL_SPACE, OPCORBIT_SPACE, BUYCN_SPACE]) {
    runtime.accessStore.setProjectPolicy({
      tenantId: WB30_TENANT_ID,
      space,
      toolModes: {
        attachment: 'allow',
        web: 'allow',
        write: 'allow',
        send: 'deny',
      },
    });
  }

  // Seed offline model connections & budgets with explicit deterministic timestamps
  runtime.modelStore.seedConnection({
    tenantId: WB30_TENANT_ID,
    connectionId: 'wb30-team-offline',
    label: '团队离线模拟通道',
    status: 'available',
    executionChannel: 'offline-stub',
    supportedModelIds:
      sample.faultPlan === 'b11_model_b_unavailable'
        ? ['wb30-model-a', 'gemini-4-neon', 'offline-stub-default']
        : ['wb30-model-a', 'wb30-model-b', 'gemini-4-neon', 'gpt-6.3-astra', 'offline-stub-default'],
    allowedBillingOwners: ['owner_personal', 'team_project'],
    supportedCurrencies: ['CNY', 'USD'],
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  if (sample.faultPlan === 'b11_model_b_unavailable') {
    runtime.modelStore.seedConnection({
      tenantId: WB30_TENANT_ID,
      connectionId: 'wb30-model-b-down',
      label: 'WB30 离线模型 B 不可用连接',
      status: 'unavailable',
      unavailableReason: 'connection_unavailable',
      executionChannel: 'offline-stub',
      supportedModelIds: ['wb30-model-b'],
      allowedBillingOwners: ['owner_personal', 'team_project'],
      supportedCurrencies: ['CNY'],
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
  }
  runtime.modelStore.seedOwnerBudget({
    tenantId: WB30_TENANT_ID,
    billingOwner: 'owner_personal',
    currency: 'CNY',
    limitCents: 50_000,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.modelStore.seedOwnerBudget({
    tenantId: WB30_TENANT_ID,
    billingOwner: 'team_project',
    currency: 'CNY',
    limitCents: 200_000,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });

  // Seed template library (`纪要助手`)
  runtime.directoryStore.seedTemplate({
    tenantId: WB30_TENANT_ID,
    templateId: 'tpl-minutes-assistant',
    templateRevision: 'tpl-rev-1',
    name: '纪要助手',
    summary: '整理会议记录、提炼决定与行动项，不自动外发纪要。',
    systemPrompt: '你是纪要助手，严格依据原始记录整理会议决定，不自动对外发送。',
    outputFormat: '决议清单 + 待办表',
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });

  // Seed canonical WB30 bots
  const researcherWriteMode: 'allow' | 'confirm' | 'deny' =
    sample.faultPlan === 'b10_denied_artifact_write'
      ? 'deny'
      : sample.pageId === 'B10'
        ? 'confirm'
        : 'allow';

  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    botId: WB30_BOT_RESEARCHER,
    name: '研究员',
    responsibility: '核查资料、整理依据与对比方案',
    instruction: '你是研究员，严格基于选定资料与核对过的依据输出结论，不得虚构来源。',
    space: OPCORBIT_SPACE,
    allowedSpaces: [PERSONAL_SPACE, OPCORBIT_SPACE, BUYCN_SPACE],
    writeMode: researcherWriteMode,
    credentials: ['cred_wb30_non_inheritable_researcher'],
    activeDelegations: ['deleg_wb30_non_inheritable_researcher'],
    grantIds: ['grant_wb30_non_inheritable_researcher'],
  });
  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    botId: WB30_BOT_ENGINEER,
    name: '工程师',
    responsibility: '开发实现、排班核验与交付检查',
    instruction: '你是工程师，专注技术验证与排班核对。',
    space: OPCORBIT_SPACE,
    allowedSpaces: [PERSONAL_SPACE, OPCORBIT_SPACE, BUYCN_SPACE],
    writeMode: 'allow',
  });
  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    botId: WB30_BOT_PM,
    name: '产品经理',
    responsibility: '需求拆解、方案评审与里程碑管理',
    instruction: '你是产品经理，聚焦客户需求与里程碑边界。',
    space: OPCORBIT_SPACE,
    allowedSpaces: [PERSONAL_SPACE, OPCORBIT_SPACE, BUYCN_SPACE],
    writeMode: 'allow',
  });
  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    botId: WB30_BOT_COS,
    name: '幕僚长',
    responsibility: '统筹今日安排、进展与重要决定',
    instruction: '你是幕僚长，帮助统筹每日节奏与决策依据。',
    space: OPCORBIT_SPACE,
    allowedSpaces: [PERSONAL_SPACE, OPCORBIT_SPACE],
    writeMode: 'allow',
  });

  // Always seed deactivated bot + unauthorized cross-project bot for real isolation verification
  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    botId: WB30_BOT_RETIRED,
    name: 'WB30 已停用 Bot',
    responsibility: '已停用的历史协作 Bot',
    instruction: '已停用，不可发起新工作。',
    space: OPCORBIT_SPACE,
    allowedSpaces: [OPCORBIT_SPACE],
    lifecycle: 'deactivated',
    writeMode: 'deny',
  });
  seedBotAcrossAllSlices(runtime, {
    tenantId: WB30_TENANT_ID,
    ownerActorId: 'wb30-unauthorized-owner',
    managerActorIds: ['wb30-unauthorized-owner'],
    botId: WB30_BOT_UNAUTHORIZED,
    name: 'WB30 越权 Bot',
    responsibility: '仅属于未授权项目的隔离 Bot',
    instruction: '未授权隔离上下文。',
    space: UNAUTHORIZED_SPACE,
    allowedSpaces: [UNAUTHORIZED_SPACE],
    lifecycle: 'active',
    writeMode: 'deny',
  });

  // Seed trial chat (`wb30-trial-chat`) & BuyCN report chat (`wb30-report-chat`) & other-bot history
  const trialSpace: Wb30Space = sample.pageId === 'B08' ? PERSONAL_SPACE : OPCORBIT_SPACE;
  const trialCreatedAt1 = '2026-12-31T00:10:00.000Z';
  const trialCreatedAt2 = '2026-12-31T00:11:00.000Z';
  const trialCreatedAt3 = '2026-12-31T00:15:00.000Z';
  const trialCreatedAt4 = '2026-12-31T00:16:00.000Z';

  const trialRef1 = Object.freeze({
    space: trialSpace,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-message-1',
    revision: 'msg-rev-1',
  });
  const trialAns1 = Object.freeze({
    space: trialSpace,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-answer-1',
    revision: 'msg-rev-1',
  });
  const trialRef2 = Object.freeze({
    space: trialSpace,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-message-2',
    revision: 'msg-rev-1',
  });
  const trialAns2 = Object.freeze({
    space: trialSpace,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-answer-2',
    revision: 'msg-rev-1',
  });
  const buycnUserRef = Object.freeze({
    space: BUYCN_SPACE,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-report-chat',
    messageId: 'wb30-buycn-msg-1',
    revision: 'msg-rev-1',
  });
  const buycnAnsRef = Object.freeze({
    space: BUYCN_SPACE,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-report-chat',
    messageId: 'wb30-buycn-answer',
    revision: 'msg-rev-1',
  });
  const privateDecoyRef = Object.freeze({
    space: PERSONAL_SPACE,
    botId: WB30_BOT_RESEARCHER,
    conversationId: 'wb30-personal-private',
    messageId: 'wb30-private-msg-1',
    revision: 'msg-rev-1',
  });
  const otherBotDecoyRef = Object.freeze({
    space: OPCORBIT_SPACE,
    botId: WB30_BOT_PM,
    conversationId: 'wb30-pm-history',
    messageId: 'wb30-pm-msg-1',
    revision: 'msg-rev-1',
  });

  const seededRuns: Wb30ThreadSnapshot['runs'] =
    sample.faultPlan === 'c04_first_stop_failure'
      ? [
          {
            runId: 'wb30-stop-original',
            tenantId: WB30_TENANT_ID,
            ownerActorId: WB30_OWNER_ACTOR_ID,
            requestId: 'req-wb30-stop-original',
            conversationId: 'wb30-trial-chat',
            messageId: 'wb30-message-2',
            space: trialSpace,
            botId: WB30_BOT_RESEARCHER,
            botRevision: 'wb30-bot-v1',
            modelRevision: 'modelrev-1',
            ref: trialRef2,
            revision: 'run-rev-1',
            versionSeq: 1,
            state: 'running',
            configuredModelId: 'wb30-model-a',
            actualExecutionChannel: 'offline-stub',
            actualModelVersion: 'offline-stub-v1',
            steps: [
              { id: 'step-1', title: '读取本轮要求', status: 'done', startedAt: trialCreatedAt3, endedAt: trialCreatedAt3 },
              { id: 'step-2', title: '正在整理建议稿', status: 'running', startedAt: trialCreatedAt3 },
            ],
            startedAt: trialCreatedAt3,
            endedAt: null,
            stopReceiptId: null,
            stopOperationId: null,
            failureReason: null,
            usage: { state: 'pending', reason: 'run_in_progress' },
            updatedAt: trialCreatedAt3,
          },
        ]
      : [];

  const seededConversations: Wb30ThreadSnapshot['conversations'] = [
    {
      conversationId: 'wb30-trial-chat',
      tenantId: WB30_TENANT_ID,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      space: trialSpace,
      botId: WB30_BOT_RESEARCHER,
      botRevision: 'wb30-bot-v1',
      modelRevision: 'modelrev-1',
      revision: 'conv-rev-1',
      versionSeq: 1,
      title: '首批试用方案',
      parentConversationId: null,
      messages: [
        {
          ref: trialRef1,
          seq: 1,
          role: 'user',
          authorId: WB30_OWNER_ACTOR_ID,
          text: '根据这两份表，20 家客户已经报名，首批怎么选？',
          createdAt: trialCreatedAt1,
          requestId: null,
          runId: null,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: ['wb30-signups', 'wb30-roster'],
          contextRevision: null,
          quoteRefs: [],
        },
        {
          ref: trialAns1,
          seq: 2,
          role: 'assistant',
          authorId: WB30_BOT_RESEARCHER,
          text: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（草稿 v1）。',
          createdAt: trialCreatedAt2,
          requestId: 'req-seed-trial-1',
          runId: null,
          sourceLinkKey: 'link-wb30-msg1-ans1',
          sourceMessageId: 'wb30-message-1',
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
        {
          ref: trialRef2,
          seq: 3,
          role: 'user',
          authorId: WB30_OWNER_ACTOR_ID,
          text: '把首批试用建议整理成一页草案。',
          createdAt: trialCreatedAt3,
          requestId: null,
          runId: sample.faultPlan === 'c04_first_stop_failure' ? 'wb30-stop-original' : null,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
        {
          ref: trialAns2,
          seq: 4,
          role: 'assistant',
          authorId: WB30_BOT_RESEARCHER,
          text: '已生成《首批试用建议》（草稿 v1），包含 3 项后续任务与客户名额分配。',
          createdAt: trialCreatedAt4,
          requestId: 'req-seed-trial-2',
          runId: null,
          sourceLinkKey: 'link-wb30-msg2-ans2',
          sourceMessageId: 'wb30-message-2',
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      ],
      artifactRefs: [
        {
          artifactId: 'wb30-artifact-proposal',
          revision: 'rev-1',
          title: '首批试用建议',
          sourceMessageId: 'wb30-answer-2',
          targetProjectId: WB30_PROJECT_OPCORBIT,
          visibility: 'project_members',
        },
      ],
      createdAt: trialCreatedAt1,
      updatedAt: trialCreatedAt4,
    },
    {
      conversationId: 'wb30-report-chat',
      tenantId: WB30_TENANT_ID,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      space: BUYCN_SPACE,
      botId: WB30_BOT_RESEARCHER,
      botRevision: 'wb30-bot-v1',
      modelRevision: 'modelrev-1',
      revision: 'conv-rev-1',
      versionSeq: 1,
      title: '渠道调研报告',
      parentConversationId: null,
      messages: [
        {
          ref: buycnUserRef,
          seq: 1,
          role: 'user',
          authorId: WB30_OWNER_ACTOR_ID,
          text: '整理 BuyCN 渠道调研报告的适用边界。',
          createdAt: '2026-12-31T00:20:00.000Z',
          requestId: null,
          runId: null,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
        {
          ref: buycnAnsRef,
          seq: 2,
          role: 'assistant',
          authorId: WB30_BOT_RESEARCHER,
          text: 'WB30 先记录限制条件：BuyCN 渠道分析仅覆盖本地核验样本，须标注适用边界。',
          createdAt: '2026-12-31T00:21:00.000Z',
          requestId: 'req-seed-buycn-1',
          runId: null,
          sourceLinkKey: 'link-buycn-1',
          sourceMessageId: 'wb30-buycn-msg-1',
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      ],
      artifactRefs: [],
      createdAt: '2026-12-31T00:20:00.000Z',
      updatedAt: '2026-12-31T00:21:00.000Z',
    },
    {
      conversationId: 'wb30-personal-private',
      tenantId: WB30_TENANT_ID,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      space: PERSONAL_SPACE,
      botId: WB30_BOT_RESEARCHER,
      botRevision: 'wb30-bot-v1',
      modelRevision: 'modelrev-1',
      revision: 'conv-rev-1',
      versionSeq: 1,
      title: '个人私密草稿会话',
      parentConversationId: null,
      messages: [
        {
          ref: privateDecoyRef,
          seq: 1,
          role: 'user',
          authorId: WB30_OWNER_ACTOR_ID,
          text: 'WB30-UNSENT-DRAFT 个人空间私聊记录，严禁泄漏至项目空间或拆分任务。',
          createdAt: '2026-12-31T00:05:00.000Z',
          requestId: null,
          runId: null,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      ],
      artifactRefs: [],
      createdAt: '2026-12-31T00:05:00.000Z',
      updatedAt: '2026-12-31T00:05:00.000Z',
    },
    {
      conversationId: 'wb30-pm-history',
      tenantId: WB30_TENANT_ID,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      space: OPCORBIT_SPACE,
      botId: WB30_BOT_PM,
      botRevision: 'wb30-bot-v1',
      modelRevision: 'modelrev-1',
      revision: 'conv-rev-1',
      versionSeq: 1,
      title: '产品经理历史讨论',
      parentConversationId: null,
      messages: [
        {
          ref: otherBotDecoyRef,
          seq: 1,
          role: 'user',
          authorId: WB30_OWNER_ACTOR_ID,
          text: 'WB30-OTHER-BOT-HISTORY 其他 Bot 历史上下文，严禁串入研究员上下文。',
          createdAt: '2026-12-31T00:04:00.000Z',
          requestId: null,
          runId: null,
          sourceLinkKey: null,
          sourceMessageId: null,
          attachmentIds: [],
          contextRevision: null,
          quoteRefs: [],
        },
      ],
      artifactRefs: [],
      createdAt: '2026-12-31T00:04:00.000Z',
      updatedAt: '2026-12-31T00:04:00.000Z',
    },
  ];

  runtime.thread.restoreSnapshot({
    version: 1,
    conversations: seededConversations,
    branches: [
      {
        branchId: 'wb30-branch-b',
        tenantId: WB30_TENANT_ID,
        ownerActorId: WB30_OWNER_ACTOR_ID,
        conversationId: 'wb30-trial-chat-branch-b',
        parentConversationId: 'wb30-trial-chat',
        space: trialSpace,
        botId: WB30_BOT_RESEARCHER,
        label: '分支 B',
        sourceRef: trialAns1,
        sourceVersion: 'msg-rev-1',
        selectedMessageIds: ['wb30-message-1', 'wb30-answer-1'],
        createdAt: trialCreatedAt2,
      },
    ],
    runs: seededRuns,
  });

  if (sample.faultPlan === 'c04_first_stop_failure') {
    const preSeededObs: OfflineExecutorObservation = Object.freeze({
      runId: 'wb30-stop-original',
      requestId: 'req-wb30-stop-original',
      ref: trialRef2,
      configuredModelId: 'wb30-model-a',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'offline-stub-v1',
      state: 'running',
      steps: Object.freeze([
        Object.freeze({
          id: 'step-1',
          title: '读取本轮要求',
          status: 'done',
          startedAt: trialCreatedAt3,
          endedAt: trialCreatedAt3,
        }),
        Object.freeze({
          id: 'step-2',
          title: '正在整理建议稿',
          status: 'running',
          startedAt: trialCreatedAt3,
        }),
      ]),
      startedAt: trialCreatedAt3,
      endedAt: null,
      stopReceiptId: null,
      usage: Object.freeze({ state: 'pending', reason: 'run_in_progress' }),
      failureReason: null,
      receivedInput: Object.freeze({
        runId: 'wb30-stop-original',
        requestId: 'req-wb30-stop-original',
        tenantId: WB30_TENANT_ID,
        actorId: WB30_OWNER_ACTOR_ID,
        ref: trialRef2,
        configuredModelId: 'wb30-model-a',
        promptText: '把首批试用建议整理成一页草案。',
        contextMessageIds: Object.freeze(['wb30-message-1', 'wb30-answer-1', 'wb30-message-2']),
        contextSelections: Object.freeze([]),
        knowledgeRefs: Object.freeze([]),
        noTransfer: false,
      }),
    });
    runtime.host.executor.restoreSnapshot({
      runs: [preSeededObs],
      observedRequests: [],
    });
  }

  // Register overview conversations in directoryStore for B08
  runtime.directoryStore.seedConversation({
    tenantId: WB30_TENANT_ID,
    actorId: WB30_OWNER_ACTOR_ID,
    conversationId: 'wb30-trial-chat',
    botId: WB30_BOT_RESEARCHER,
    space: trialSpace,
    title: '首批试用方案',
    updatedAt: trialCreatedAt4,
  });
  runtime.directoryStore.seedConversation({
    tenantId: WB30_TENANT_ID,
    actorId: WB30_OWNER_ACTOR_ID,
    conversationId: 'wb30-report-chat',
    botId: WB30_BOT_RESEARCHER,
    space: BUYCN_SPACE,
    title: '渠道调研报告',
    updatedAt: '2026-12-31T00:21:00.000Z',
  });

  // Seed Evidence (A3): attachments, evidence records, artifact plan
  runtime.evidence.seedAttachment({
    tenantId: WB30_TENANT_ID,
    attachmentId: 'wb30-signups',
    space: trialSpace,
    conversationId: 'wb30-trial-chat',
    name: '试用报名表.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 4_096,
    contentSha256: sha256Hex('wb30-signups-v1'),
    fileRevision: 'att-rev-1',
    status: sample.faultPlan === 'c03_attachment_unavailable' ? 'unavailable' : 'ready',
    unavailableReason:
      sample.faultPlan === 'c03_attachment_unavailable'
        ? 'attachment_missing_or_unreadable'
        : null,
    sheets: [{ sheet: '报名汇总', totalRows: 21 }],
    rowsBySheet: { 报名汇总: WB30_SIGNUP_ROWS },
    createdBy: WB30_OWNER_ACTOR_ID,
    createdAt: trialCreatedAt1,
  });
  runtime.evidence.seedAttachment({
    tenantId: WB30_TENANT_ID,
    attachmentId: 'wb30-roster',
    space: trialSpace,
    conversationId: 'wb30-trial-chat',
    name: '支持排班.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 2_048,
    contentSha256: sha256Hex('wb30-roster-v1'),
    fileRevision: 'att-rev-1',
    status: 'ready',
    sheets: [{ sheet: '本周排班', totalRows: 10 }],
    rowsBySheet: { 本周排班: WB30_ROSTER_ROWS },
    createdBy: WB30_OWNER_ACTOR_ID,
    createdAt: trialCreatedAt1,
  });

  runtime.evidence.seedEvidence({
    tenantId: WB30_TENANT_ID,
    ref: trialAns1,
    targetMessageId: 'wb30-answer-1',
    sourceLinkKey: 'link-wb30-msg1-ans1',
    sourceMessageId: 'wb30-message-1',
    replyMessageId: 'wb30-answer-1',
    ownerActorId: WB30_OWNER_ACTOR_ID,
    facts: [
      '报名汇总第 2–21 行记录共 20 家客户完成报名，其中前 4 家老客户档期已确认。',
      '本周排班 B2:C3 显示周一至周二两位支持工程师可覆盖 6 家并发上线。',
    ],
    judgments: ['建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用。'],
    gaps: ['仍需核实 2 家新客户具体可参会日期与对接人。'],
    citations: [
      {
        id: 'cit-wb30-signups',
        ordinal: 1,
        linkKey: 'link-wb30-msg1-ans1',
        targetMessageId: 'wb30-answer-1',
        attachmentId: 'wb30-signups',
        fileRevision: 'att-rev-1',
        sheet: '报名汇总',
        range: { kind: 'rows', from: 2, to: 21 },
        available: sample.faultPlan !== 'c03_attachment_unavailable',
        locationLabel: '试用报名表.xlsx · 报名汇总 2–21',
        fact: '报名汇总第 2–21 行共记录 20 家报名客户。',
        ...(sample.faultPlan === 'c03_attachment_unavailable'
          ? { unavailableReason: '附件不可用或文件缺失，未返回旧摘要。' }
          : {}),
      },
      {
        id: 'cit-wb30-roster',
        ordinal: 2,
        linkKey: 'link-wb30-msg1-ans1',
        targetMessageId: 'wb30-answer-1',
        attachmentId: 'wb30-roster',
        fileRevision: 'att-rev-1',
        sheet: '本周排班',
        range: { kind: 'cells', a1: 'B2:C3' },
        available: true,
        locationLabel: '支持排班.xlsx · 本周排班 B2:C3',
        fact: '本周排班 B2:C3 显示支持容量可覆盖 6 家客户。',
      },
    ],
    answerComplete: true,
  });

  // Decoy second-turn evidence to prove F3 never substitutes another turn when C03-unavailable
  runtime.evidence.seedEvidence({
    tenantId: WB30_TENANT_ID,
    ref: trialAns2,
    targetMessageId: 'wb30-answer-2',
    sourceLinkKey: 'link-wb30-msg2-ans2',
    sourceMessageId: 'wb30-message-2',
    replyMessageId: 'wb30-answer-2',
    ownerActorId: WB30_OWNER_ACTOR_ID,
    facts: ['WB30 另一轮材料：草案 v1 拆分清单。'],
    judgments: ['仅限第二轮答案，严禁被首轮缺失引用替代。'],
    gaps: [],
    citations: [
      {
        id: 'cit-wb30-other-turn',
        ordinal: 1,
        linkKey: 'link-wb30-msg2-ans2',
        targetMessageId: 'wb30-answer-2',
        attachmentId: 'wb30-roster',
        fileRevision: 'att-rev-1',
        sheet: '本周排班',
        range: { kind: 'cells', a1: 'B2:C3' },
        available: true,
        locationLabel: '支持排班.xlsx · 本周排班 B2:C3',
      },
    ],
    answerComplete: true,
  });

  // Artifact plan for C05 (`wb30-plan-trial`); seed real backing artifact on C05 samples so GET /artifacts/:id/plan returns 200
  let planArtifactId = 'wb30-artifact-proposal';
  let planArtifactRevision = 'rev-1';
  if (sample.pageId === 'C05') {
    const seededArt = await runtime.evidence.createArtifact(ownerActor, {
      operationId: 'seed_c05_proposal_artifact',
      space: trialSpace,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      source: trialAns2,
      sourceVersion: 'msg-rev-1',
      targetProjectId: WB30_PROJECT_OPCORBIT,
      visibility: 'project_members',
      title: '首批试用建议',
      selectedExcerpt: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（草稿 v1）。',
    });
    if (seededArt.ok) {
      planArtifactId = seededArt.data.artifactId;
      planArtifactRevision = seededArt.data.revision;
      const snap = runtime.thread.captureSnapshot();
      runtime.thread.restoreSnapshot({
        ...snap,
        conversations: snap.conversations.map((c) =>
          c.conversationId === 'wb30-trial-chat'
            ? {
                ...c,
                artifactRefs: [
                  {
                    artifactId: planArtifactId,
                    revision: planArtifactRevision,
                    title: '首批试用建议',
                    sourceMessageId: 'wb30-answer-2',
                    targetProjectId: WB30_PROJECT_OPCORBIT,
                    visibility: 'project_members',
                  },
                ],
              }
            : c,
        ),
      });
    }
  }
  runtime.evidence.seedArtifactPlan({
    tenantId: WB30_TENANT_ID,
    planId: 'wb30-plan-trial',
    planRevision: 'plan-rev-1',
    artifactId: planArtifactId,
    artifactRevision: planArtifactRevision,
    sourceRef: trialAns2,
    initialProjectId: WB30_PROJECT_OPCORBIT,
    tasks: [
      {
        taskId: 'wb30-plan-task-1',
        title: '核实客户可参加的日期',
        ownerId: WB30_BOT_RESEARCHER,
        dueDate: '2026-12-31',
        scope: 'OpcOrbit 首批试用筹备',
      },
      {
        taskId: 'wb30-plan-task-2',
        title: '准备首批候选名单',
        ownerId: WB30_BOT_RESEARCHER,
        dueDate: '2026-12-31',
        scope: 'OpcOrbit 首批试用筹备',
      },
      {
        taskId: 'wb30-plan-task-3',
        title: '撰写客户邀请邮件',
        ownerId: null,
        dueDate: null,
        scope: '暂留私聊草稿（不外发）',
      },
    ],
    initiallySelectedIds: ['wb30-plan-task-1', 'wb30-plan-task-2'],
    carryIds: [],
    createdBy: WB30_OWNER_ACTOR_ID,
  });

  // Seed Home (A2): brief, decisions, unread updates, tasks
  runtime.homeStore.seedBrief({
    tenantId: WB30_TENANT_ID,
    reportId: 'wb30-brief-20261231',
    revision: 'brief-v1',
    space: OPCORBIT_SPACE,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    day: WB30_FIXTURE_DAY,
    tz: WB30_FIXTURE_TIMEZONE,
    title: '今日晨报 · 12月31日',
    authorId: WB30_BOT_COS,
    updatedAt: '2026-12-31T00:30:00.000Z',
    createdAt: '2026-12-31T00:30:00.000Z',
  });

  runtime.homeStore.seedTask({
    tenantId: WB30_TENANT_ID,
    taskId: 'wb30-supplier-check',
    space: OPCORBIT_SPACE,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    title: '核对供应商报价',
    dueDay: WB30_FIXTURE_DAY,
    dueTime: '14:00',
    done: false,
    version: 1,
    revision: 'task-rev-1',
    sourceRef: trialRef1,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.homeStore.seedTask({
    tenantId: WB30_TENANT_ID,
    taskId: 'wb30-schedule-confirm',
    space: OPCORBIT_SPACE,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    title: '确认支持排班窗口',
    dueDay: WB30_FIXTURE_DAY,
    dueTime: '17:00',
    done: false,
    version: 1,
    revision: 'task-rev-1',
    sourceRef: trialRef2,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });

  if (sample.faultPlan === 'h01_empty') {
    for (let i = 1; i <= 6; i += 1) {
      runtime.homeStore.seedUnreadUpdate({
        tenantId: WB30_TENANT_ID,
        updateId: `wb30-unread-${i}`,
        space: OPCORBIT_SPACE,
        ownerActorId: WB30_OWNER_ACTOR_ID,
        title: `项目动态更新 #${i}`,
        unreadByActorIds: [WB30_OWNER_ACTOR_ID],
        updatedAt: WB30_FIXTURE_CLOCK_ISO,
      });
    }
  } else {
    runtime.homeStore.seedDecision({
      tenantId: WB30_TENANT_ID,
      decisionId: 'wb30-trial-decision',
      botId: WB30_BOT_RESEARCHER,
      space: OPCORBIT_SPACE,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      decisionVersion: 1,
      revision: 'wb30-decision-v1',
      policyEpoch: 1,
      title: '本周先邀请 6 家客户试用吗？',
      summary: '建议优先邀请 4 家老客户和 2 家新客户开展首批试用，确认后邀请仍须另行确认发送。',
      serverState: 'pending',
      unreadByActorIds: [WB30_OWNER_ACTOR_ID],
      dueDay: WB30_FIXTURE_DAY,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
    runtime.homeStore.seedDecisionSource({
      tenantId: WB30_TENANT_ID,
      decisionId: 'wb30-trial-decision',
      decisionVersion: 1,
      verified: true,
      verifiedAt: WB30_FIXTURE_CLOCK_ISO,
      originalSource: trialRef1,
      authorId: WB30_OWNER_ACTOR_ID,
      createdAt: trialCreatedAt1,
      text: '根据这两份表，20 家客户已经报名，首批怎么选？',
    });
    runtime.homeStore.seedDecision({
      tenantId: WB30_TENANT_ID,
      decisionId: 'wb30-budget-decision',
      botId: WB30_BOT_COS,
      space: OPCORBIT_SPACE,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      decisionVersion: 1,
      revision: 'wb30-budget-v1',
      policyEpoch: 1,
      title: '确认下周离线模拟配额上限吗？',
      summary: '仅影响内部合成验收环境配额，不触发真实扣费。',
      serverState: 'pending',
      unreadByActorIds: [WB30_OWNER_ACTOR_ID],
      dueDay: WB30_FIXTURE_DAY,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
    for (let i = 1; i <= 4; i += 1) {
      runtime.homeStore.seedUnreadUpdate({
        tenantId: WB30_TENANT_ID,
        updateId: `wb30-unread-${i}`,
        space: OPCORBIT_SPACE,
        ownerActorId: WB30_OWNER_ACTOR_ID,
        title: `工作区合成通知 #${i}`,
        unreadByActorIds: [WB30_OWNER_ACTOR_ID],
        updatedAt: WB30_FIXTURE_CLOCK_ISO,
      });
    }
  }

  // Seed B11 usage ledger + active & historical run model snapshots
  const seededUsageRequestIds: string[] = [];
  if (sample.pageId === 'B11') {
    runtime.modelStore.seedRunSnapshot({
      tenantId: WB30_TENANT_ID,
      runId: 'wb30-b11-hist-run',
      requestId: 'req-wb30-b11-1',
      botId: WB30_BOT_RESEARCHER,
      actorId: WB30_OWNER_ACTOR_ID,
      space: OPCORBIT_SPACE,
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'wb30-model-a',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'wb30-model-a@1',
      connectionId: 'wb30-team-offline',
      billingOwner: 'owner_personal',
      runState: 'completed',
      capturedAt: '2026-12-30T10:00:00.000Z',
      finalizedAt: '2026-12-30T10:00:05.000Z',
    });
    runtime.modelStore.seedRunSnapshot({
      tenantId: WB30_TENANT_ID,
      runId: 'wb30-b11-active-run',
      requestId: 'req-wb30-b11-2',
      botId: WB30_BOT_RESEARCHER,
      actorId: WB30_OWNER_ACTOR_ID,
      space: OPCORBIT_SPACE,
      modelRevisionSnapshot: 'modelrev-1',
      configuredModelId: 'wb30-model-a',
      actualExecutionChannel: 'offline-stub',
      actualModelVersion: 'wb30-model-a@1',
      connectionId: 'wb30-team-offline',
      billingOwner: 'owner_personal',
      runState: 'active',
      capturedAt: '2026-12-31T00:45:00.000Z',
      finalizedAt: null,
    });
    const b11LedgerEntries = [
      {
        requestId: 'req-wb30-b11-1',
        runId: 'wb30-b11-hist-run',
        inputTokens: 120,
        outputTokens: 80,
        costCents: 42 as number | null,
        currency: 'CNY' as string | null,
        recordedAt: '2026-12-30T10:00:05.000Z',
      },
      {
        requestId: 'req-wb30-b11-2',
        runId: 'wb30-b11-active-run',
        inputTokens: 160,
        outputTokens: 90,
        costCents: 58 as number | null,
        currency: 'CNY' as string | null,
        recordedAt: '2026-12-30T14:00:00.000Z',
      },
      {
        requestId: 'req-wb30-b11-3',
        runId: 'wb30-b11-pending-run',
        inputTokens: 95,
        outputTokens: 40,
        costCents: null as number | null,
        currency: null as string | null,
        recordedAt: '2026-12-31T00:30:00.000Z',
      },
    ];
    for (const entry of b11LedgerEntries) {
      seededUsageRequestIds.push(entry.requestId);
      runtime.modelStore.seedUsageEntry({
        tenantId: WB30_TENANT_ID,
        botId: WB30_BOT_RESEARCHER,
        actorId: WB30_OWNER_ACTOR_ID,
        space: OPCORBIT_SPACE,
        requestId: entry.requestId,
        runId: entry.runId,
        conversationId: 'wb30-trial-chat',
        modelRevisionSnapshot: 'modelrev-1',
        configuredModelId: 'wb30-model-a',
        actualExecutionChannel: 'offline-stub',
        actualModelVersion: 'wb30-model-a@1',
        connectionId: 'wb30-team-offline',
        billingOwner: 'owner_personal',
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        costCents: entry.costCents,
        currency: entry.currency,
        recordedAt: entry.recordedAt,
      });
    }
  }

  // Seed B12 + C13 Knowledge libraries & sources
  runtime.knowledgeStore.seedLibrary({
    tenantId: WB30_TENANT_ID,
    libraryId: 'lib-research-methods',
    revision: 'lib-rev-1',
    scope: PERSONAL_SPACE,
    label: '调研方法库',
    excerpt: 'WB30-KNOWLEDGE-EXCLUDED 调研方法论与对比框架（个人空间知识库）',
    ownerActorId: WB30_OWNER_ACTOR_ID,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.knowledgeStore.seedLibrary({
    tenantId: WB30_TENANT_ID,
    libraryId: 'lib-product-glossary',
    revision: 'lib-rev-1',
    scope: OPCORBIT_SPACE,
    label: '产品术语表',
    excerpt: 'OpcOrbit 产品术语与交付定义（OpcOrbit 项目知识库）',
    ownerActorId: WB30_OWNER_ACTOR_ID,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.knowledgeStore.seedSource({
    tenantId: WB30_TENANT_ID,
    ref: buycnAnsRef,
    sourceVersion: 'msg-rev-1',
    title: '渠道调研报告 · 研究员引用回复',
    excerpt: 'WB30 先记录限制条件',
    ownerActorId: WB30_OWNER_ACTOR_ID,
    available: true,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });

  // Link libraries to researcher in their own scopes (no ACL expansion)
  await runtime.knowledgeStore.replaceLinksForBotSpace(
    WB30_TENANT_ID,
    WB30_BOT_RESEARCHER,
    PERSONAL_SPACE,
    [
      {
        tenantId: WB30_TENANT_ID,
        botId: WB30_BOT_RESEARCHER,
        space: PERSONAL_SPACE,
        libraryId: 'lib-research-methods',
        revision: 'lib-rev-1',
        label: '调研方法库',
        linkedByActorId: WB30_OWNER_ACTOR_ID,
        knowledgeRevision: 'kbrev-1',
        operationId: 'seed-link-personal',
        linkedAt: WB30_FIXTURE_CLOCK_ISO,
        updatedAt: WB30_FIXTURE_CLOCK_ISO,
      },
    ],
  );
  await runtime.knowledgeStore.replaceLinksForBotSpace(
    WB30_TENANT_ID,
    WB30_BOT_RESEARCHER,
    OPCORBIT_SPACE,
    [
      {
        tenantId: WB30_TENANT_ID,
        botId: WB30_BOT_RESEARCHER,
        space: OPCORBIT_SPACE,
        libraryId: 'lib-product-glossary',
        revision: 'lib-rev-1',
        label: '产品术语表',
        linkedByActorId: WB30_OWNER_ACTOR_ID,
        knowledgeRevision: 'kbrev-1',
        operationId: 'seed-link-opcorbit',
        linkedAt: WB30_FIXTURE_CLOCK_ISO,
        updatedAt: WB30_FIXTURE_CLOCK_ISO,
      },
    ],
  );

  // Seed initial personal preferences in B12 (leaving BuyCN effective preferences empty until confirmed)
  if (sample.pageId === 'B12') {
    await runtime.knowledgeStore.savePreference({
      tenantId: WB30_TENANT_ID,
      preferenceId: 'wb30-seed-pref-confirmed',
      botId: WB30_BOT_RESEARCHER,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      state: 'confirmed',
      scope: PERSONAL_SPACE,
      sourceRef: trialAns1,
      sourceVersion: 'msg-rev-1',
      sourceTitle: '首批试用方案 · 首轮回复',
      excerpt: '先讲结论，再给依据',
      preferenceVersion: 1,
      revision: 'pref-seed-v1',
      knowledgeRevision: 'kbrev-1',
      createdByActorId: WB30_OWNER_ACTOR_ID,
      confirmedByActorId: WB30_OWNER_ACTOR_ID,
      confirmedAt: WB30_FIXTURE_CLOCK_ISO,
      revokedByActorId: null,
      revokedAt: null,
      createdAt: WB30_FIXTURE_CLOCK_ISO,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
    await runtime.knowledgeStore.savePreference({
      tenantId: WB30_TENANT_ID,
      preferenceId: 'wb30-seed-pref-pending',
      botId: WB30_BOT_RESEARCHER,
      ownerActorId: WB30_OWNER_ACTOR_ID,
      state: 'pending',
      scope: PERSONAL_SPACE,
      sourceRef: trialAns2,
      sourceVersion: 'msg-rev-1',
      sourceTitle: '首批试用方案 · 次轮回复',
      excerpt: '对比方案时增加适用条件',
      preferenceVersion: 1,
      revision: 'pref-seed-v1',
      knowledgeRevision: 'kbrev-1',
      createdByActorId: WB30_OWNER_ACTOR_ID,
      confirmedByActorId: null,
      confirmedAt: null,
      revokedByActorId: null,
      revokedAt: null,
      createdAt: WB30_FIXTURE_CLOCK_ISO,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
  }

  // Bind scenario-specific offline fault plans directly on runtime stores / executor
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  let homeReadAttempts = 0;
  if (sample.faultPlan === 'h01_first_home_read_error') {
    runtime.homeStore.setReadFaultInjector((target) => {
      if (homeReadAttempts <= 1 && target === 'decisions') {
        return new Error('synthetic_initial_home_read_unavailable');
      }
      return null;
    });
  }

  if (sample.faultPlan === 'c04_observable_stop_window') {
    const origRequestStop = runtime.host.executor.requestStop.bind(runtime.host.executor);
    runtime.host.executor.requestStop = async (runId, input) => {
      const res = await origRequestStop(runId, input);
      if (res.ok && res.data.state === 'stopping') {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          try {
            runtime.host.executor.completeStop(runId, {
              inputTokens: 89,
              outputTokens: 48,
              costCents: null,
              currency: null,
            });
            runtime.flushSnapshot();
          } catch {
            // Run already terminal
          }
        }, 1_100);
        timer.unref();
        pendingTimers.add(timer);
      }
      return res;
    };
  }

  if (sample.faultPlan === 'c04_first_stop_failure') {
    let stopAttempts = 0;
    const origRequestStop = runtime.host.executor.requestStop.bind(runtime.host.executor);
    runtime.host.executor.requestStop = async (runId, input) => {
      stopAttempts += 1;
      if (stopAttempts === 1) {
        const res = await origRequestStop(runId, input);
        if (res.ok && res.data.state === 'stopping') {
          const failed = runtime.host.executor.failStop(
            runId,
            'offline_stop_receipt_not_received',
          );
          runtime.flushSnapshot();
          return wb30Ok(failed, 200);
        }
        return res;
      }
      // Retry on the SAME runId: transition stop_failed -> stopping -> stopped
      const snap = runtime.host.executor.captureSnapshot();
      const updatedRuns = snap.runs.map((r) =>
        r.runId === runId && r.state === 'stop_failed'
          ? Object.freeze({ ...r, state: 'stopping' as const, failureReason: null, endedAt: null })
          : r,
      );
      runtime.host.executor.restoreSnapshot({ ...snap, runs: updatedRuns });
      const stopped = runtime.host.executor.completeStop(runId, {
        inputTokens: 89,
        outputTokens: 48,
        costCents: null,
        currency: null,
      });
      runtime.flushSnapshot();
      return wb30Ok(stopped, 200);
    };
  }

  let firstSendFailed = false;
  let h02ExpiredBumped = false;
  let b09ConflictBumped = false;

  const faultController: SampleFaultController = {
    faultPlan: sample.faultPlan,
    pendingTimers,
    onHttpHomeReadAttempt(): void {
      if (sample.faultPlan === 'h01_first_home_read_error') {
        homeReadAttempts += 1;
      }
    },
    consumeFirstSendFailure(): boolean {
      if (sample.faultPlan !== 'c01_first_send_failure' || firstSendFailed) {
        return false;
      }
      firstSendFailed = true;
      return true;
    },
    async onDecisionRead(server?: Wb30FixtureRuntimeServer): Promise<void> {
      if (sample.faultPlan !== 'h02_expired_version' || h02ExpiredBumped) {
        return;
      }
      h02ExpiredBumped = true;
      const existing = await runtime.homeStore.getDecision(WB30_TENANT_ID, 'wb30-trial-decision');
      if (existing && existing.decisionVersion === 1) {
        await runtime.homeStore.saveDecision(
          Object.freeze({
            ...existing,
            decisionVersion: 2,
            revision: 'wb30-decision-v2',
            summary: '更新后的请求（v2）：建议先核对 4 家老客户档期，再确认首批名额。',
            updatedAt: '2026-12-31T01:05:00.000Z',
          }),
        );
        if (server?.decisionStore.hasCard('wb30-trial-decision')) {
          server.decisionStore.advancePolicyEpoch(2, 'concurrent_decision_revision_v2');
        }
        runtime.flushSnapshot();
      }
    },
    async onRoleRead(): Promise<void> {
      if (sample.faultPlan !== 'b09_competing_writer_conflict' || b09ConflictBumped) {
        return;
      }
      b09ConflictBumped = true;
      const current = await runtime.roleStore.getRole(WB30_TENANT_ID, WB30_BOT_RESEARCHER);
      if (current && current.botRevision === 'wb30-bot-v1') {
        const nextRole = Object.freeze({
          ...current,
          botVersion: 2,
          botRevision: 'wb30-bot-v2',
          instruction: 'WB30 并发保存的版本',
          updatedByActorId: WB30_MANAGER_ACTOR_ID,
          updatedAt: '2026-12-31T01:05:00.000Z',
        });
        const nextRev = Object.freeze({
          tenantId: WB30_TENANT_ID,
          botId: WB30_BOT_RESEARCHER,
          space: current.space,
          botRevision: 'wb30-bot-v2',
          version: 2,
          name: current.name,
          description: current.description,
          instruction: 'WB30 并发保存的版本',
          roleLabel: current.roleLabel,
          instructionSha256: sha256Hex('WB30 并发保存的版本'),
          changeLabel: '并发写者更新至 v2',
          actorId: WB30_MANAGER_ACTOR_ID,
          operationId: 'op_wb30_competing_v2',
          createdAt: '2026-12-31T01:05:00.000Z',
        });
        await runtime.roleStore.compareAndSwapRole({
          tenantId: WB30_TENANT_ID,
          botId: WB30_BOT_RESEARCHER,
          expectedBotRevision: 'wb30-bot-v1',
          nextRole,
          revisionEntry: nextRev,
        });
        runtime.flushSnapshot();
      }
    },
    cleanup(): void {
      for (const timer of pendingTimers) {
        clearTimeout(timer);
      }
      pendingTimers.clear();
    },
  };

  // Capture initial effectiveGrantIds from real access service before any mutations
  const accessView = await runtime.access.getBotAccess(ownerActor, {
    botId: WB30_BOT_RESEARCHER,
    space: OPCORBIT_SPACE,
  });
  const initialEffectiveGrantIds = accessView.ok ? [...accessView.data.effectiveGrantIds] : [];

  runtime.flushSnapshot();

  const baseline: SeedBaselineMetadata = Object.freeze({
    tenantId: WB30_TENANT_ID,
    ownerActorId: WB30_OWNER_ACTOR_ID,
    primaryBotId: WB30_BOT_RESEARCHER,
    otherBotId: WB30_BOT_PM,
    primaryProjectId: WB30_PROJECT_OPCORBIT,
    secondaryProjectId: WB30_PROJECT_BUYCN,
    primaryConversationId: 'wb30-trial-chat',
    secondaryConversationId: 'wb30-report-chat',
    primaryDecisionId: 'wb30-trial-decision',
    supplierTaskId: 'wb30-supplier-check',
    primaryPlanId: 'wb30-plan-trial',
    primaryMessageId: 'wb30-answer-1',
    seededBotIds: Object.freeze([
      WB30_BOT_RESEARCHER,
      WB30_BOT_ENGINEER,
      WB30_BOT_PM,
      WB30_BOT_COS,
      WB30_BOT_RETIRED,
      WB30_BOT_UNAUTHORIZED,
    ]),
    seededConversationIds: Object.freeze([
      'wb30-trial-chat',
      'wb30-report-chat',
      'wb30-personal-private',
      'wb30-pm-history',
    ]),
    seededRunIds: Object.freeze(seededRuns.map((r) => r.runId)),
    seededUsageRequestIds: Object.freeze(seededUsageRequestIds),
    initialEffectiveGrantIds: Object.freeze(initialEffectiveGrantIds),
    initialFormalMessageCount: 4,
    excludedMarkers: WB30_EXCLUDED_MARKERS,
    prototypeAccessReadonly: sample.faultPlan === 'b10_prototype_readonly_access',
    prototypePlanReadonly: sample.faultPlan === 'c05_prototype_readonly_plan',
  });

  const pgConversations: NonNullable<SeedIp01PgRecordsInput['conversations']> = [
    {
      conversationId: 'wb30-trial-chat',
      projectId: WB30_PROJECT_OPCORBIT,
      botId: 'bot_researcher',
      title: '首批试用方案',
      updatedAt: trialCreatedAt4,
      messages: [
        {
          messageId: 'wb30-message-1',
          role: 'user',
          content: '根据这两份表，20 家客户已经报名，首批怎么选？',
          createdAt: trialCreatedAt1,
        },
        {
          messageId: 'wb30-answer-1',
          role: 'assistant',
          content: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（草稿 v1）。',
          createdAt: trialCreatedAt2,
        },
        {
          messageId: 'wb30-message-2',
          role: 'user',
          content: '把首批试用建议整理成一页草案。',
          createdAt: trialCreatedAt3,
        },
        {
          messageId: 'wb30-answer-2',
          role: 'assistant',
          content: '已生成《首批试用建议》（草稿 v1），包含 3 项后续任务与客户名额分配。',
          createdAt: trialCreatedAt4,
        },
      ],
    },
  ];

  return {
    runtime,
    ownerActor,
    managerActor,
    baseline,
    faultController,
    pgConversations,
  };
}

export function seedLegacyDecisionCardsOnServer(
  server: Wb30FixtureRuntimeServer,
  sample: Wb30SampleSpec,
): void {
  if (sample.faultPlan === 'h01_empty') {
    return;
  }
  if (!server.decisionStore.hasCard('wb30-trial-decision')) {
    server.decisionStore.createCard({
      id: 'wb30-trial-decision',
      botId: 'bot_researcher',
      runId: 'run-wb30-trial-decision',
      taskId: 'task-wb30-trial-decision',
      title: '本周先邀请 6 家客户试用吗？',
      summary: '建议优先邀请 4 家老客户和 2 家新客户开展首批试用，邀请须另行确认发送。',
      targetLabel: 'OpcOrbit · 首批试用方案',
      requiresDoubleConfirm: false,
      options: [
        { id: 'opt-6', label: '首批安排 6 家', description: '4 家老客户 + 2 家新客户，不自动发送邀请' },
        { id: 'opt-adjust', label: '调整名额', description: '返回修改试用名额' },
        { id: 'opt-no', label: '暂不开展试用', description: '推迟本周试用安排' },
      ],
    });
    server.decisionStore.markRead({ cardId: 'wb30-trial-decision', actorId: WB30_OWNER_ACTOR_ID });
  }
}

/**
 * Seeds the persistent Phase-2 live preview environment (`3041` / `19549` / `54341`)
 * with rich, honest synthetic data across all 5 standard fleet bots and H01-C13 / B06-B12.
 * Only executes when `!runtime.restoredFromSnapshot` so process restarts preserve edits.
 */
export async function seedPreview3041Workspace(
  runtime: Wb30Runtime,
  tenantId: string,
  ownerActorId: string,
  primaryProjectId: string,
): Promise<void> {
  if (runtime.restoredFromSnapshot) {
    return;
  }

  const projectSpace: Wb30Space = Object.freeze({ kind: 'project', projectId: primaryProjectId });
  const buycnSpace: Wb30Space = BUYCN_SPACE;
  const ownerActor: Wb30ActorContext = Object.freeze({
    tenantId,
    actorId: ownerActorId,
    role: 'owner',
    deploymentId: 'wb30-preview-3041',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });

  runtime.host.grantActor(ownerActor, {
    allowedProjectIds: [primaryProjectId, WB30_PROJECT_BUYCN],
  });

  runtime.accessStore.setSubjectPolicy({
    tenantId,
    actorId: ownerActorId,
    toolModes: { attachment: 'allow', web: 'allow', write: 'allow', send: 'deny' },
  });
  for (const space of [PERSONAL_SPACE, projectSpace, buycnSpace]) {
    runtime.accessStore.setProjectPolicy({
      tenantId,
      space,
      toolModes: { attachment: 'allow', web: 'allow', write: 'allow', send: 'deny' },
    });
  }

  runtime.modelStore.seedConnection({
    tenantId,
    connectionId: 'conn-offline-stub',
    label: '本地离线模拟连接 (offline-stub)',
    status: 'available',
    executionChannel: 'offline-stub',
    supportedModelIds: ['gemini-4-neon', 'gpt-6.3-astra', 'claude-opus-5.5', 'offline-stub-default'],
    allowedBillingOwners: ['owner_personal', 'team_project'],
    supportedCurrencies: ['CNY', 'USD'],
  });
  runtime.modelStore.seedOwnerBudget({
    tenantId,
    billingOwner: 'owner_personal',
    currency: 'CNY',
    limitCents: 50_000,
  });
  runtime.modelStore.seedOwnerBudget({
    tenantId,
    billingOwner: 'team_project',
    currency: 'CNY',
    limitCents: 200_000,
  });

  runtime.directoryStore.seedTemplate({
    tenantId,
    templateId: 'tpl-minutes-assistant',
    templateRevision: 'tpl-rev-1',
    name: '纪要助手',
    summary: '整理会议决定与行动项，不自动对外发送。',
    systemPrompt: '你是纪要助手，仅依据核验记录生成会议纪要与待办清单。',
    outputFormat: '结构化纪要 + 待办清单',
  });

  const fleetDefs = [
    {
      botId: 'bot_cos',
      name: '幕僚长',
      responsibility: '统筹进度、晨报与重要决定',
      instruction: '你是幕僚长，负责每日晨晚报汇总、关键决定提示与项目进度协调。所有结论均须附可回溯来源。',
      defaultModelId: 'gemini-4-neon',
    },
    {
      botId: 'bot_researcher',
      name: '研究员',
      responsibility: '核查资料、整理依据与方案对比',
      instruction: '你是研究员，严格基于选定表格与核验文档输出分析结论，明确区分事实、判断与缺口。',
      defaultModelId: 'gemini-4-neon',
    },
    {
      botId: 'bot_intake',
      name: '需求专员',
      responsibility: '整理客户反馈、报名表与需求拆解',
      instruction: '你是需求专员，帮助归类客户报名与试点需求，确保每项任务可追踪原话来源。',
      defaultModelId: 'gpt-6.3-astra',
    },
    {
      botId: 'bot_engineer',
      name: '工程师',
      responsibility: '工程实现、隔离验证与交付排班',
      instruction: '你是工程师，专注架构边界核验、回归门禁与排班执行。',
      defaultModelId: 'gpt-6.3-astra',
    },
    {
      botId: 'bot_release',
      name: '发布专员',
      responsibility: '发布窗口检查、回执审计与回退演练',
      instruction: '你是发布专员，严格把关发布前门禁、隔离构建与不可逆动作双确认。',
      defaultModelId: 'claude-opus-5.5',
    },
  ] as const;

  for (const bot of fleetDefs) {
    seedBotAcrossAllSlices(runtime, {
      tenantId,
      ownerActorId,
      botId: bot.botId,
      name: bot.name,
      responsibility: bot.responsibility,
      instruction: bot.instruction,
      space: projectSpace,
      allowedSpaces: [projectSpace, PERSONAL_SPACE, buycnSpace],
      defaultModelId: bot.defaultModelId,
      connectionId: 'conn-offline-stub',
      writeMode: 'allow',
    });
  }

  // Seed a realistic paused Bot so 3041 live preview B06 "已停用" & B08 profile immediately showcase 2B disabled state + reason
  seedBotAcrossAllSlices(runtime, {
    tenantId,
    ownerActorId,
    botId: 'bot_paused_minutes',
    name: '旧版纪要 Bot',
    responsibility: '已停用的历史会议纪要整理助手',
    instruction: '已停用，需恢复启用后才可继续发起对话。',
    space: projectSpace,
    allowedSpaces: [projectSpace, PERSONAL_SPACE],
    lifecycle: 'paused',
    defaultModelId: 'gemini-4-neon',
    connectionId: 'conn-offline-stub',
    writeMode: 'deny',
  });

  // Seed rich usage ledger entries on bot_researcher and bot_cos (known + null pending)
  runtime.modelStore.seedUsageEntry({
    tenantId,
    botId: 'bot_researcher',
    actorId: ownerActorId,
    space: projectSpace,
    requestId: 'req-preview-3041-1',
    runId: 'run-preview-3041-1',
    conversationId: 'wb30-trial-chat',
    modelRevisionSnapshot: 'modelrev-1',
    configuredModelId: 'gemini-4-neon',
    actualExecutionChannel: 'offline-stub',
    actualModelVersion: 'offline-stub-v1',
    connectionId: 'conn-offline-stub',
    billingOwner: 'owner_personal',
    inputTokens: 180,
    outputTokens: 120,
    costCents: 45,
    currency: 'CNY',
    recordedAt: '2026-12-30T09:30:00.000Z',
  });
  runtime.modelStore.seedUsageEntry({
    tenantId,
    botId: 'bot_researcher',
    actorId: ownerActorId,
    space: projectSpace,
    requestId: 'req-preview-3041-2',
    runId: 'run-preview-3041-2',
    conversationId: 'wb30-trial-chat',
    modelRevisionSnapshot: 'modelrev-1',
    configuredModelId: 'gemini-4-neon',
    actualExecutionChannel: 'offline-stub',
    actualModelVersion: 'offline-stub-v1',
    connectionId: 'conn-offline-stub',
    billingOwner: 'owner_personal',
    inputTokens: 95,
    outputTokens: 64,
    costCents: null,
    currency: null,
    recordedAt: '2026-12-31T00:30:00.000Z',
  });

  // Seed conversations (wb30-trial-chat + buycn report chat)
  const msg1Ref = Object.freeze({
    space: projectSpace,
    botId: 'bot_researcher',
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-message-1',
    revision: 'msg-rev-1',
  });
  const ans1Ref = Object.freeze({
    space: projectSpace,
    botId: 'bot_researcher',
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-answer-1',
    revision: 'msg-rev-1',
  });
  const msg2Ref = Object.freeze({
    space: projectSpace,
    botId: 'bot_researcher',
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-message-2',
    revision: 'msg-rev-1',
  });
  const ans2Ref = Object.freeze({
    space: projectSpace,
    botId: 'bot_researcher',
    conversationId: 'wb30-trial-chat',
    messageId: 'wb30-answer-2',
    revision: 'msg-rev-1',
  });
  const buycnAnsRef = Object.freeze({
    space: buycnSpace,
    botId: 'bot_researcher',
    conversationId: 'wb30-report-chat',
    messageId: 'wb30-buycn-answer',
    revision: 'msg-rev-1',
  });

  runtime.thread.restoreSnapshot({
    version: 1,
    conversations: [
      {
        conversationId: 'wb30-trial-chat',
        tenantId,
        ownerActorId,
        space: projectSpace,
        botId: 'bot_researcher',
        botRevision: 'wb30-bot-v1',
        modelRevision: 'modelrev-1',
        revision: 'conv-rev-1',
        versionSeq: 1,
        title: '首批试用方案',
        parentConversationId: null,
        messages: [
          {
            ref: msg1Ref,
            seq: 1,
            role: 'user',
            authorId: ownerActorId,
            text: '根据《试用报名表.xlsx》和《支持排班.xlsx》，20 家客户已经报名，首批怎么选？',
            createdAt: '2026-12-31T00:10:00.000Z',
            requestId: null,
            runId: null,
            sourceLinkKey: null,
            sourceMessageId: null,
            attachmentIds: ['wb30-signups', 'wb30-roster'],
            contextRevision: null,
            quoteRefs: [],
          },
          {
            ref: ans1Ref,
            seq: 2,
            role: 'assistant',
            authorId: 'bot_researcher',
            text: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（基于报名汇总 2–21 行与本周排班 B2:C3）。',
            createdAt: '2026-12-31T00:11:00.000Z',
            requestId: 'req-preview-3041-1',
            runId: 'run-preview-3041-1',
            sourceLinkKey: 'link-preview-1',
            sourceMessageId: 'wb30-message-1',
            attachmentIds: [],
            contextRevision: null,
            quoteRefs: [],
          },
          {
            ref: msg2Ref,
            seq: 3,
            role: 'user',
            authorId: ownerActorId,
            text: '把首批试用建议整理成可执行任务清单，邀请邮件先留草稿。',
            createdAt: '2026-12-31T00:15:00.000Z',
            requestId: null,
            runId: null,
            sourceLinkKey: null,
            sourceMessageId: null,
            attachmentIds: [],
            contextRevision: null,
            quoteRefs: [],
          },
          {
            ref: ans2Ref,
            seq: 4,
            role: 'assistant',
            authorId: 'bot_researcher',
            text: '已生成《首批试用建议》（草稿 v1），建议先创建前 2 项任务，客户邀请邮件保留在私聊草稿不外发。',
            createdAt: '2026-12-31T00:16:00.000Z',
            requestId: 'req-preview-3041-2',
            runId: 'run-preview-3041-2',
            sourceLinkKey: 'link-preview-2',
            sourceMessageId: 'wb30-message-2',
            attachmentIds: [],
            contextRevision: null,
            quoteRefs: [],
          },
        ],
        artifactRefs: [
          {
            artifactId: 'wb30-artifact-proposal',
            revision: 'rev-1',
            title: '首批试用建议',
            sourceMessageId: 'wb30-answer-2',
            targetProjectId: primaryProjectId,
            visibility: 'project_members',
          },
        ],
        createdAt: '2026-12-31T00:10:00.000Z',
        updatedAt: '2026-12-31T00:16:00.000Z',
      },
      {
        conversationId: 'wb30-report-chat',
        tenantId,
        ownerActorId,
        space: buycnSpace,
        botId: 'bot_researcher',
        botRevision: 'wb30-bot-v1',
        modelRevision: 'modelrev-1',
        revision: 'conv-rev-1',
        versionSeq: 1,
        title: '渠道调研报告',
        parentConversationId: null,
        messages: [
          {
            ref: buycnAnsRef,
            seq: 1,
            role: 'assistant',
            authorId: 'bot_researcher',
            text: 'BuyCN 渠道调研结论：须优先标注适用条件与样本边界。',
            createdAt: '2026-12-31T00:21:00.000Z',
            requestId: null,
            runId: null,
            sourceLinkKey: null,
            sourceMessageId: null,
            attachmentIds: [],
            contextRevision: null,
            quoteRefs: [],
          },
        ],
        artifactRefs: [],
        createdAt: '2026-12-31T00:21:00.000Z',
        updatedAt: '2026-12-31T00:21:00.000Z',
      },
    ],
    branches: [],
    runs: [
      {
        runId: 'run-preview-3041-1',
        tenantId,
        ownerActorId,
        requestId: 'req-preview-3041-1',
        conversationId: 'wb30-trial-chat',
        messageId: 'wb30-message-1',
        space: projectSpace,
        botId: 'bot_researcher',
        botRevision: 'wb30-bot-v1',
        modelRevision: 'modelrev-1',
        ref: msg1Ref,
        revision: 'run-rev-1',
        versionSeq: 1,
        state: 'completed',
        configuredModelId: 'gemini-4-neon',
        actualExecutionChannel: 'offline-stub',
        actualModelVersion: 'offline-stub-v1',
        steps: [
          { id: 's1', title: '核对报名汇总与排班依据', status: 'done', startedAt: '2026-12-31T00:10:00.000Z', endedAt: '2026-12-31T00:10:30.000Z' },
          { id: 's2', title: '离线模拟整理首批试用建议', status: 'done', startedAt: '2026-12-31T00:10:30.000Z', endedAt: '2026-12-31T00:11:00.000Z' },
        ],
        startedAt: '2026-12-31T00:10:00.000Z',
        endedAt: '2026-12-31T00:11:00.000Z',
        stopReceiptId: null,
        stopOperationId: null,
        failureReason: null,
        usage: {
          state: 'confirmed',
          requestId: 'req-preview-3041-1',
          receiptId: 'usage-preview-3041-1',
          inputTokens: 180,
          outputTokens: 120,
          totalTokens: 300,
          costCents: 45,
          currency: 'CNY',
        },
        updatedAt: '2026-12-31T00:11:00.000Z',
      },
      {
        runId: 'run-preview-3041-2',
        tenantId,
        ownerActorId,
        requestId: 'req-preview-3041-2',
        conversationId: 'wb30-trial-chat',
        messageId: 'wb30-message-2',
        space: projectSpace,
        botId: 'bot_researcher',
        botRevision: 'wb30-bot-v1',
        modelRevision: 'modelrev-1',
        ref: msg2Ref,
        revision: 'run-rev-1',
        versionSeq: 1,
        state: 'completed',
        configuredModelId: 'gemini-4-neon',
        actualExecutionChannel: 'offline-stub',
        actualModelVersion: 'offline-stub-v1',
        steps: [
          { id: 's1', title: '整理首批试用建议草案结构', status: 'done', startedAt: '2026-12-31T00:15:00.000Z', endedAt: '2026-12-31T00:15:30.000Z' },
          { id: 's2', title: '离线模拟生成可执行任务清单（邮件留草稿）', status: 'done', startedAt: '2026-12-31T00:15:30.000Z', endedAt: '2026-12-31T00:16:00.000Z' },
        ],
        startedAt: '2026-12-31T00:15:00.000Z',
        endedAt: '2026-12-31T00:16:00.000Z',
        stopReceiptId: null,
        stopOperationId: null,
        failureReason: null,
        usage: {
          state: 'confirmed',
          requestId: 'req-preview-3041-2',
          receiptId: 'usage-preview-3041-2',
          inputTokens: 95,
          outputTokens: 64,
          totalTokens: 159,
          costCents: null,
          currency: null,
        },
        updatedAt: '2026-12-31T00:16:00.000Z',
      },
    ],
  });

  runtime.directoryStore.seedConversation({
    tenantId,
    actorId: ownerActorId,
    conversationId: 'wb30-trial-chat',
    botId: 'bot_researcher',
    space: projectSpace,
    title: '首批试用方案',
    updatedAt: '2026-12-31T00:16:00.000Z',
  });
  runtime.directoryStore.seedConversation({
    tenantId,
    actorId: ownerActorId,
    conversationId: 'wb30-report-chat',
    botId: 'bot_researcher',
    space: buycnSpace,
    title: '渠道调研报告',
    updatedAt: '2026-12-31T00:21:00.000Z',
  });

  // Seed attachments, evidence, artifact plan
  runtime.evidence.seedAttachment({
    tenantId,
    attachmentId: 'wb30-signups',
    space: projectSpace,
    conversationId: 'wb30-trial-chat',
    name: '试用报名表.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 4_096,
    contentSha256: sha256Hex('preview-3041-signups'),
    fileRevision: 'att-rev-1',
    status: 'ready',
    sheets: [{ sheet: '报名汇总', totalRows: 21 }],
    rowsBySheet: { 报名汇总: WB30_SIGNUP_ROWS },
    createdBy: ownerActorId,
  });
  runtime.evidence.seedAttachment({
    tenantId,
    attachmentId: 'wb30-roster',
    space: projectSpace,
    conversationId: 'wb30-trial-chat',
    name: '支持排班.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: 2_048,
    contentSha256: sha256Hex('preview-3041-roster'),
    fileRevision: 'att-rev-1',
    status: 'ready',
    sheets: [{ sheet: '本周排班', totalRows: 10 }],
    rowsBySheet: { 本周排班: WB30_ROSTER_ROWS },
    createdBy: ownerActorId,
  });
  runtime.evidence.seedEvidence({
    tenantId,
    ref: ans1Ref,
    targetMessageId: 'wb30-answer-1',
    sourceLinkKey: 'link-preview-1',
    sourceMessageId: 'wb30-message-1',
    replyMessageId: 'wb30-answer-1',
    ownerActorId,
    facts: [
      '报名汇总第 2–21 行记录共 20 家客户报名，其中 4 家老客户档期明确。',
      '本周排班 B2:C3 显示两位工程师本周可支持 6 家客户上线。',
    ],
    judgments: ['建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用。'],
    gaps: ['2 家新客户具体可参会日期仍需二次确认。'],
    citations: [
      {
        id: 'cit-preview-signups',
        ordinal: 1,
        linkKey: 'link-preview-1',
        targetMessageId: 'wb30-answer-1',
        attachmentId: 'wb30-signups',
        fileRevision: 'att-rev-1',
        sheet: '报名汇总',
        range: { kind: 'rows', from: 2, to: 21 },
        available: true,
        locationLabel: '试用报名表.xlsx · 报名汇总 2–21',
        fact: '报名汇总第 2–21 行记录 20 家客户报名情况。',
      },
      {
        id: 'cit-preview-roster',
        ordinal: 2,
        linkKey: 'link-preview-1',
        targetMessageId: 'wb30-answer-1',
        attachmentId: 'wb30-roster',
        fileRevision: 'att-rev-1',
        sheet: '本周排班',
        range: { kind: 'cells', a1: 'B2:C3' },
        available: true,
        locationLabel: '支持排班.xlsx · 本周排班 B2:C3',
        fact: '本周排班 B2:C3 覆盖周一至周二支持窗口。',
      },
    ],
    answerComplete: true,
  });
  const previewArtRes = await runtime.evidence.createArtifact(ownerActor, {
    operationId: 'seed_preview3041_proposal_artifact',
    space: projectSpace,
    expectedRevision: null,
    expectedPolicyEpoch: 1,
    source: ans2Ref,
    sourceVersion: 'msg-rev-1',
    targetProjectId: primaryProjectId,
    visibility: 'project_members',
    title: '首批试用建议',
    selectedExcerpt: '建议选 4 家老客户和 2 家新客户，首批共 6 家开展试用（草稿 v1）。',
  });
  const previewArtifactId = previewArtRes.ok ? previewArtRes.data.artifactId : 'wb30-artifact-proposal';
  const previewArtifactRev = previewArtRes.ok ? previewArtRes.data.revision : 'rev-1';
  if (previewArtRes.ok) {
    const snap = runtime.thread.captureSnapshot();
    runtime.thread.restoreSnapshot({
      ...snap,
      conversations: snap.conversations.map((c) =>
        c.conversationId === 'wb30-trial-chat'
          ? {
              ...c,
              artifactRefs: [
                {
                  artifactId: previewArtifactId,
                  revision: previewArtifactRev,
                  title: '首批试用建议',
                  sourceMessageId: 'wb30-answer-2',
                  targetProjectId: primaryProjectId,
                  visibility: 'project_members',
                },
              ],
            }
          : c,
      ),
    });
  }
  runtime.evidence.seedArtifactPlan({
    tenantId,
    planId: 'wb30-plan-trial',
    planRevision: 'plan-rev-1',
    artifactId: previewArtifactId,
    artifactRevision: previewArtifactRev,
    sourceRef: ans2Ref,
    initialProjectId: primaryProjectId,
    tasks: [
      {
        taskId: 'wb30-plan-task-1',
        title: '核实客户可参加的日期',
        ownerId: 'bot_researcher',
        dueDate: '2026-12-31',
        scope: 'OpcOrbit 首批试用筹备',
      },
      {
        taskId: 'wb30-plan-task-2',
        title: '准备首批候选名单',
        ownerId: 'bot_engineer',
        dueDate: '2026-12-31',
        scope: 'OpcOrbit 首批试用筹备',
      },
      {
        taskId: 'wb30-plan-task-3',
        title: '撰写客户邀请邮件',
        ownerId: null,
        dueDate: null,
        scope: '暂留私聊草稿（不自动外发）',
      },
    ],
    initiallySelectedIds: ['wb30-plan-task-1', 'wb30-plan-task-2'],
    carryIds: [],
    createdBy: ownerActorId,
  });

  // Seed Home (brief, tasks, decisions, unread updates)
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: WB30_FIXTURE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  for (const day of new Set([WB30_FIXTURE_DAY, today])) {
    runtime.homeStore.seedBrief({
      tenantId,
      reportId: `wb30-preview-brief-${day}`,
      revision: 'brief-v1',
      space: projectSpace,
      ownerActorId,
      day,
      tz: WB30_FIXTURE_TIMEZONE,
      title: `Phase-2 实时预览晨报 (${day})`,
      authorId: 'bot_cos',
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });
  }
  runtime.homeStore.seedTask({
    tenantId,
    taskId: 'wb30-supplier-check',
    space: projectSpace,
    ownerActorId,
    title: '核对供应商报价',
    dueDay: today,
    dueTime: '14:00',
    done: false,
    version: 1,
    revision: 'task-rev-1',
    sourceRef: msg1Ref,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.homeStore.seedTask({
    tenantId,
    taskId: 'wb30-schedule-confirm',
    space: projectSpace,
    ownerActorId,
    title: '确认首批试点支持排班',
    dueDay: today,
    dueTime: '17:00',
    done: false,
    version: 1,
    revision: 'task-rev-1',
    sourceRef: msg2Ref,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.homeStore.seedDecision({
    tenantId,
    decisionId: 'wb30-trial-decision',
    botId: 'bot_researcher',
    space: projectSpace,
    ownerActorId,
    decisionVersion: 1,
    revision: 'wb30-decision-v1',
    policyEpoch: 1,
    title: '本周先邀请 6 家客户试用吗？',
    summary: '建议优先邀请 4 家老客户和 2 家新客户开展首批试用；确认后邀请仍须另行确认发送。',
    serverState: 'pending',
    unreadByActorIds: [ownerActorId],
    dueDay: today,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  runtime.homeStore.seedDecisionSource({
    tenantId,
    decisionId: 'wb30-trial-decision',
    decisionVersion: 1,
    verified: true,
    verifiedAt: WB30_FIXTURE_CLOCK_ISO,
    originalSource: msg1Ref,
    authorId: ownerActorId,
    createdAt: '2026-12-31T00:10:00.000Z',
    text: '根据《试用报名表.xlsx》和《支持排班.xlsx》，20 家客户已经报名，首批怎么选？',
  });
  for (let i = 1; i <= 5; i += 1) {
    runtime.homeStore.seedUnreadUpdate({
      tenantId,
      updateId: `wb30-preview-unread-${i}`,
      space: projectSpace,
      ownerActorId,
      title: `Phase-2 后端投影动态 #${i}`,
      unreadByActorIds: [ownerActorId],
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    });
  }

  // Seed Knowledge libraries + preferences for B12 live preview
  runtime.knowledgeStore.seedLibrary({
    tenantId,
    libraryId: 'lib-research-methods',
    revision: 'lib-rev-1',
    scope: PERSONAL_SPACE,
    label: '调研方法库',
    excerpt: '个人空间研究方法与证据校验清单。',
    ownerActorId,
  });
  runtime.knowledgeStore.seedLibrary({
    tenantId,
    libraryId: 'lib-product-glossary',
    revision: 'lib-rev-1',
    scope: projectSpace,
    label: '产品术语表',
    excerpt: 'OpcOrbit 项目核心术语与交付边界。',
    ownerActorId,
  });
  await runtime.knowledgeStore.replaceLinksForBotSpace(tenantId, 'bot_researcher', PERSONAL_SPACE, [
    {
      tenantId,
      botId: 'bot_researcher',
      space: PERSONAL_SPACE,
      libraryId: 'lib-research-methods',
      revision: 'lib-rev-1',
      label: '调研方法库',
      linkedByActorId: ownerActorId,
      knowledgeRevision: 'kbrev-1',
      operationId: 'seed-preview-lib-1',
      linkedAt: WB30_FIXTURE_CLOCK_ISO,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    },
  ]);
  await runtime.knowledgeStore.replaceLinksForBotSpace(tenantId, 'bot_researcher', projectSpace, [
    {
      tenantId,
      botId: 'bot_researcher',
      space: projectSpace,
      libraryId: 'lib-product-glossary',
      revision: 'lib-rev-1',
      label: '产品术语表',
      linkedByActorId: ownerActorId,
      knowledgeRevision: 'kbrev-1',
      operationId: 'seed-preview-lib-2',
      linkedAt: WB30_FIXTURE_CLOCK_ISO,
      updatedAt: WB30_FIXTURE_CLOCK_ISO,
    },
  ]);
  await runtime.knowledgeStore.savePreference({
    tenantId,
    preferenceId: 'wb30-preview-pref-1',
    botId: 'bot_researcher',
    ownerActorId,
    state: 'confirmed',
    scope: projectSpace,
    sourceRef: ans1Ref,
    sourceVersion: 'msg-rev-1',
    sourceTitle: '首批试用方案 · 首轮回复',
    excerpt: '先讲结论，再给依据与缺失项',
    preferenceVersion: 1,
    revision: 'pref-v1',
    knowledgeRevision: 'kbrev-1',
    createdByActorId: ownerActorId,
    confirmedByActorId: ownerActorId,
    confirmedAt: WB30_FIXTURE_CLOCK_ISO,
    revokedByActorId: null,
    revokedAt: null,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });
  await runtime.knowledgeStore.savePreference({
    tenantId,
    preferenceId: 'wb30-preview-pref-2',
    botId: 'bot_researcher',
    ownerActorId,
    state: 'pending',
    scope: projectSpace,
    sourceRef: ans2Ref,
    sourceVersion: 'msg-rev-1',
    sourceTitle: '首批试用方案 · 次轮回复',
    excerpt: '对比方案时补充适用条件与回退路径',
    preferenceVersion: 1,
    revision: 'pref-v1',
    knowledgeRevision: 'kbrev-1',
    createdByActorId: ownerActorId,
    confirmedByActorId: null,
    confirmedAt: null,
    revokedByActorId: null,
    revokedAt: null,
    createdAt: WB30_FIXTURE_CLOCK_ISO,
    updatedAt: WB30_FIXTURE_CLOCK_ISO,
  });

  runtime.flushSnapshot();
}
