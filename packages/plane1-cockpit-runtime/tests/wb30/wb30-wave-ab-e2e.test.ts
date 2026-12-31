/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-IB End-to-End HTTP Integration Suite (Full Wave A1-A4 + Wave B1-B4 Cross-Slice Closure & Restart Readback).
 *
 * Verifies real loopback HTTP server routing + typed HttpCockpitAdapter across all 47 WB30 routes:
 * 1. B09 (ROLE -> A1): save v2 -> competing writer 409 preserving draft -> isolated trial 0 formal impact
 *    -> new A1 run pins `latestRunBotRevision === 'botrev-2'` while historical run stays pinned to `'botrev-1'`.
 * 2. B10 (ACCESS -> A3/A1): set `write` to `deny` -> A3 `POST /artifacts` returns 403/404 + immutable denial audit
 *    + 0 artifacts persisted; skill toggles keep `addedGrantIds === []`; `attachment: 'deny'` blocks A1 attachment read.
 * 3. B11 (MODEL -> A1): 2 concurrent over-limit runs strictly accept 1 & reject 1 (422 budget_exceeded) ->
 *    unique `requestId` ledger dedupe + late-receipt reconcile -> PATCH to `modelrev-2` keeps historical & in-flight
 *    snapshots immutable -> offline/unavailable connection blocked with 422 & zero silent reroute.
 * 4. B12 (KNOWLEDGE -> A3/A1): create pending candidate (`effectivePreferenceIds === []`, blocked in A3 C13) ->
 *    confirm strictly for `(bot_buycn, BuyCN)` -> `OpcOrbit` & other bots stay strictly empty -> A3 C13 context
 *    staging & A1 turn hit -> revoke immediately empties `effectivePreferenceIds` & invalidates C13 context while
 *    permanently retaining `sourceRef`/`sourceVersion` audit.
 * 5. Full Process Restart / Cold Rebuild Persistence (BOTH snapshot-based `createWb30Runtime` AND atomic disk-backed
 *    `wb30StateFile` on `Plane1RuntimeServer`): stop server #1 -> cold start server #2 -> verify 100% readback of
 *    Wave A + Wave B state & audit; verify `realModelCalls === 0` throughout.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpCockpitAdapter } from '../../src/http-cockpit-adapter.ts';
import { Plane1RuntimeServer } from '../../src/server.ts';
import {
  WB30_ASSEMBLY_ORDER,
  createWb30Runtime,
  type Wb30ActorContext,
  type Wb30Runtime,
} from '../../src/wb30/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_SQL_PATH = path.resolve(__dirname, '../../src/wb30/migrations.sql');

const TENANT_ID = 'tenant_wb30_ab_e2e';
const BUYCN_PROJECT_ID = 'proj_buycn';
const OPCORBIT_PROJECT_ID = 'proj_opcorbit';
const BUYCN_SPACE = Object.freeze({ kind: 'project' as const, projectId: BUYCN_PROJECT_ID });
const OPCORBIT_SPACE = Object.freeze({ kind: 'project' as const, projectId: OPCORBIT_PROJECT_ID });
const PERSONAL_SPACE = Object.freeze({ kind: 'personal' as const });

const OWNER_ACTOR_ID = 'actor_owner_ab';
const MANAGER_ACTOR_ID = 'actor_manager_ab';
const READONLY_ACTOR_ID = 'actor_readonly_ab';

const OWNER_TOKEN = 'tok-wb30-ab-owner';
const MANAGER_TOKEN = 'tok-wb30-ab-manager';
const READONLY_TOKEN = 'tok-wb30-ab-readonly';

const OWNER_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: OWNER_ACTOR_ID,
  role: 'owner',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const MANAGER_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: MANAGER_ACTOR_ID,
  role: 'member',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const READONLY_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: READONLY_ACTOR_ID,
  role: 'readonly',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const serversToClose: Plane1RuntimeServer[] = [];
const tempDirsToRemove: string[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop();
    if (srv) {
      await srv.stop();
    }
  }
  while (tempDirsToRemove.length > 0) {
    const dir = tempDirsToRemove.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function seedFullBot(
  runtime: Wb30Runtime,
  params: Readonly<{
    botId: string;
    name: string;
    roleLabel: string;
    instruction: string;
    spaces: readonly (typeof BUYCN_SPACE | typeof OPCORBIT_SPACE | typeof PERSONAL_SPACE)[];
    writeMode?: 'allow' | 'confirm' | 'deny';
    attachmentMode?: 'allow' | 'confirm' | 'deny';
    budgetCents?: number | null;
    billingOwner?: string;
    connectionId?: string;
    defaultModelId?: string;
  }>,
) {
  const primarySpace = params.spaces[0] ?? BUYCN_SPACE;
  runtime.directoryStore.seedBot({
    botId: params.botId,
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    space: primarySpace,
    allowedSpaces: params.spaces,
    name: params.name,
    responsibility: params.roleLabel,
    systemPrompt: params.instruction,
    outputFormat: '结构化摘要',
    lifecycle: 'active',
    runtime: 'idle',
    botRevision: 'botrev-1',
    permissionRevision: 'perm-v1',
    modelRevision: 'modelrev-1',
    knowledgeRevision: 'kbrev-1',
    policyEpoch: 1,
    defaultModelId: params.defaultModelId ?? 'gemini-4-neon',
    sourceMode: 'seeded',
    createdByActorId: OWNER_ACTOR_ID,
  });
  runtime.roleStore.seedRole({
    botId: params.botId,
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    space: primarySpace,
    allowedSpaces: params.spaces,
    managerActorIds: [OWNER_ACTOR_ID, MANAGER_ACTOR_ID],
    botVersion: 1,
    botRevision: 'botrev-1',
    name: params.name,
    description: params.roleLabel,
    instruction: params.instruction,
    roleLabel: params.roleLabel,
    policyEpoch: 1,
    createdByActorId: OWNER_ACTOR_ID,
  });
  runtime.accessStore.seedBotAccess({
    botId: params.botId,
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    permissionVersion: 1,
    permissionRevision: 'perm-v1',
    policyEpoch: 1,
    skills: [
      { skillId: 'verify', label: '资料核查', description: '核对选定资料。', enabled: true, editable: true },
      { skillId: 'compare', label: '方案对比', description: '整理差异与风险。', enabled: false, editable: true },
    ],
    tools: [
      {
        toolId: 'attachment',
        label: '读取附件',
        description: '仅读取当前选中附件范围。',
        mode: params.attachmentMode ?? 'allow',
        ceilingMode: 'allow',
        requiresWriteRole: false,
      },
      {
        toolId: 'web',
        label: '联网查证',
        description: '使用获准搜索。',
        mode: 'confirm',
        ceilingMode: 'allow',
        requiresWriteRole: false,
      },
      {
        toolId: 'write',
        label: '保存项目成果',
        description: '仅限已授权项目。',
        mode: params.writeMode ?? 'allow',
        ceilingMode: 'allow',
        requiresWriteRole: true,
      },
      {
        toolId: 'send',
        label: '对外发送',
        description: '禁止外发邮件与邀请。',
        mode: 'deny',
        ceilingMode: 'deny',
        requiresWriteRole: true,
      },
    ],
    locations: params.spaces,
  });
  runtime.modelStore.seedBotModel({
    botId: params.botId,
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    space: primarySpace,
    allowedSpaces: params.spaces,
    modelVersion: 1,
    modelRevision: 'modelrev-1',
    policyEpoch: 1,
    defaultModelId: params.defaultModelId ?? 'gemini-4-neon',
    connectionId: params.connectionId ?? 'conn-offline-stub',
    budgetCents: params.budgetCents ?? 100,
    currency: 'CNY',
    billingOwner: params.billingOwner ?? 'owner_personal',
    unavailablePolicyId: 'ask',
  });
  runtime.knowledgeStore.seedBot({
    tenantId: TENANT_ID,
    botId: params.botId,
    ownerActorId: OWNER_ACTOR_ID,
    allowedSpaces: params.spaces,
    knowledgeVersion: 1,
    knowledgeRevision: 'kbrev-1',
    policyEpoch: 1,
  });
}

async function startWaveAbServer(options?: {
  stateFile?: string;
  defaultEstimatedRunCostCents?: number;
  skipSeeding?: boolean;
}) {
  const runtime = createWb30Runtime({
    initialIso: '2026-12-31T04:00:00.000Z',
    timezone: 'Asia/Shanghai',
    stateFile: options?.stateFile,
    defaultEstimatedRunCostCents: options?.defaultEstimatedRunCostCents ?? 10,
  });

  if (!options?.skipSeeding && !runtime.restoredFromSnapshot) {
    runtime.host.grantActor(OWNER_ACTOR, {
      allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
    });
    runtime.host.grantActor(MANAGER_ACTOR, {
      allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
    });
    runtime.host.grantActor(READONLY_ACTOR, {
      allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
    });

    for (const actor of [OWNER_ACTOR, MANAGER_ACTOR, READONLY_ACTOR]) {
      runtime.accessStore.setSubjectPolicy({
        tenantId: TENANT_ID,
        actorId: actor.actorId,
        toolModes: {
          attachment: 'allow',
          web: 'allow',
          write: 'allow',
          send: 'deny',
        },
      });
    }
    for (const space of [BUYCN_SPACE, OPCORBIT_SPACE, PERSONAL_SPACE]) {
      runtime.accessStore.setProjectPolicy({
        tenantId: TENANT_ID,
        space,
        toolModes: {
          attachment: 'allow',
          web: 'allow',
          write: 'allow',
          send: 'deny',
        },
      });
    }

    runtime.modelStore.seedConnection({
      tenantId: TENANT_ID,
      connectionId: 'conn-offline-stub',
      label: '本地离线模拟连接',
      status: 'available',
      executionChannel: 'offline-stub',
      supportedModelIds: ['gemini-4-neon', 'gpt-6.3-astra', 'offline-stub-default'],
      allowedBillingOwners: ['owner_personal', 'team_buycn'],
      supportedCurrencies: ['CNY', 'USD'],
    });
    runtime.modelStore.seedConnection({
      tenantId: TENANT_ID,
      connectionId: 'conn-offline-down',
      label: '故障不可用连接',
      status: 'offline',
      unavailableReason: 'provider_circuit_open',
      executionChannel: 'byok',
      supportedModelIds: ['gemini-4-neon', 'gpt-6.3-astra'],
      allowedBillingOwners: ['owner_personal', 'team_buycn'],
      supportedCurrencies: ['CNY'],
    });
    runtime.modelStore.seedOwnerBudget({
      tenantId: TENANT_ID,
      billingOwner: 'owner_personal',
      currency: 'CNY',
      limitCents: 1000,
    });
    runtime.modelStore.seedOwnerBudget({
      tenantId: TENANT_ID,
      billingOwner: 'team_buycn',
      currency: 'CNY',
      limitCents: 100,
    });

    seedFullBot(runtime, {
      botId: 'bot_buycn',
      name: 'BuyCN 采购研究员',
      roleLabel: '采购与交付核查',
      instruction: 'v1: 仅根据核验后的材料给出结论。',
      spaces: [BUYCN_SPACE, OPCORBIT_SPACE, PERSONAL_SPACE],
      writeMode: 'allow',
      budgetCents: 1000,
      billingOwner: 'owner_personal',
    });
    seedFullBot(runtime, {
      botId: 'bot_other',
      name: '其他协作助手',
      roleLabel: '辅助整理',
      instruction: '辅助整理摘要。',
      spaces: [BUYCN_SPACE, OPCORBIT_SPACE],
      writeMode: 'allow',
      budgetCents: 1000,
      billingOwner: 'owner_personal',
    });
    seedFullBot(runtime, {
      botId: 'bot_budget',
      name: '预算并发测试助手',
      roleLabel: '预算门禁核验',
      instruction: '验证并发预算预留上限。',
      spaces: [BUYCN_SPACE],
      writeMode: 'allow',
      budgetCents: 100,
      billingOwner: 'team_buycn',
    });

    runtime.flushSnapshot();
  }

  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: 0,
    tenantId: TENANT_ID,
    defaultActorId: OWNER_ACTOR_ID,
    sessionToken: OWNER_TOKEN,
    enableWb30: true,
    wb30: runtime,
    wb30ProjectId: BUYCN_PROJECT_ID,
    wb30ActorTokens: {
      [OWNER_TOKEN]: {
        actor: OWNER_ACTOR,
        allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
      },
      [MANAGER_TOKEN]: {
        actor: MANAGER_ACTOR,
        allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
      },
      [READONLY_TOKEN]: {
        actor: READONLY_ACTOR,
        allowedProjectIds: [BUYCN_PROJECT_ID, OPCORBIT_PROJECT_ID],
      },
    },
  });
  serversToClose.push(server);
  const addr = await server.start();

  const makeAdapter = (token: string) =>
    new HttpCockpitAdapter({ baseUrl: addr.url, sessionToken: token });

  return {
    server,
    addr,
    runtime,
    ownerAdapter: makeAdapter(OWNER_TOKEN),
    managerAdapter: makeAdapter(MANAGER_TOKEN),
    readonlyAdapter: makeAdapter(READONLY_TOKEN),
  };
}

describe('OOH-WB1230-BE-IB · Full Wave A + Wave B Cross-Slice HTTP E2E & Restart Readback', () => {
  it('B09 (ROLE -> A1): saves v2, rejects competing stale writer with 409 preserving v2, isolates trials (0 formal impact), and pins latestRunBotRevision === v2 while preserving historical v1', async () => {
    const { runtime, ownerAdapter, managerAdapter } = await startWaveAbServer();

    // Verify full 8-slice assembly & 47 collision-free routes & 33 DDL tables / 60 explicit indexes
    expect(WB30_ASSEMBLY_ORDER).toHaveLength(8);
    expect(runtime.listRoutes()).toHaveLength(47);
    const sqlText = fs.readFileSync(MIGRATIONS_SQL_PATH, 'utf8').replace(/--[^\n]*/g, '');
    expect(sqlText).not.toMatch(/\b(DROP|ALTER|TRUNCATE|DELETE)\b/i);
    expect(
      new Set([...sqlText.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi)].map((m) => m[1])).size,
    ).toBe(33);
    expect(
      new Set(
        [...sqlText.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi)].map(
          (m) => m[1],
        ),
      ).size,
    ).toBe(60);

    // 1. Historical run starts on v1 (`botrev-1`)
    const convV1 = await ownerAdapter.wb30.createConversation({
      operationId: 'op_b09_run_v1',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draftId: 'draft_v1',
      firstMessage: { text: '历史 v1 正式对话消息。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(convV1.ok).toBe(true);
    if (!convV1.ok) throw new Error('expected convV1');
    expect(convV1.data.botRevision).toBe('botrev-1');
    const run1Id = convV1.data.runId;

    // 2. Two-writer competition: Writer 1 advances v1 -> v2, stale Writer 2 receives 409 REVISION_CONFLICT
    const [saveW1, saveW2] = await Promise.all([
      ownerAdapter.wb30.patchBotRole('bot_buycn', {
        operationId: 'op_b09_save_w1',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedBotRevision: 'botrev-1',
        expectedPolicyEpoch: 1,
        botId: 'bot_buycn',
        draft: {
          name: 'BuyCN 采购研究员',
          description: '采购与交付核查 · v2',
          instruction: 'v2: 输出先给结论、再列逐条证据与缺口。',
          roleLabel: '采购与交付核查',
        },
        changeLabel: '升级为 v2 结构化输出',
      }),
      managerAdapter.wb30.patchBotRole('bot_buycn', {
        operationId: 'op_b09_save_w2_stale',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedBotRevision: 'botrev-1',
        expectedPolicyEpoch: 1,
        botId: 'bot_buycn',
        draft: {
          name: 'BuyCN 采购研究员',
          description: '竞争写者覆盖草稿',
          instruction: 'stale: 不应覆盖已提交的 v2',
          roleLabel: '采购与交付核查',
        },
      }),
    ]);

    const winners = [saveW1, saveW2].filter((r) => r.ok);
    const losers = [saveW1, saveW2].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0]!;
    const loser = losers[0]!;
    if (!winner.ok || loser.ok) throw new Error('expected 1 winner and 1 loser');
    expect(winner.data.botRevision).toBe('botrev-2');
    expect(loser.status).toBe(409);
    expect(loser.code).toBe('REVISION_CONFLICT');
    expect(loser.error.currentRevision).toBe('botrev-2');

    // Readback confirms committed v2 was NOT overwritten and non-role revisions stay untouched
    const roleRead = await ownerAdapter.wb30.getBotRole('bot_buycn', BUYCN_SPACE);
    expect(roleRead.ok).toBe(true);
    if (!roleRead.ok) throw new Error('expected roleRead');
    expect(roleRead.data.botRevision).toBe('botrev-2');
    expect(roleRead.data.history).toHaveLength(2);
    const overviewAfterRole = await ownerAdapter.wb30.getBotOverview('bot_buycn', BUYCN_SPACE);
    expect(overviewAfterRole.ok).toBe(true);
    if (overviewAfterRole.ok) {
      expect(overviewAfterRole.data.bot.botRevision).toBe('botrev-2');
      expect(overviewAfterRole.data.permissionRevision).toBe('perm-v1');
      expect(overviewAfterRole.data.modelRevision).toBe('modelrev-1');
      expect(overviewAfterRole.data.knowledgeRevision).toBe('kbrev-1');
    }

    // 3. Isolated trial (profile-trial-only) -> 0 formal message impact, botRevision stays botrev-2
    const formalConvBeforeTrial = await ownerAdapter.wb30.getConversation(convV1.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(formalConvBeforeTrial.ok).toBe(true);
    const trialRes = await ownerAdapter.wb30.createBotTrial('bot_buycn', {
      operationId: 'op_b09_trial_1',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-2',
      expectedBotRevision: 'botrev-2',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draft: {
        name: 'BuyCN 试聊草稿',
        description: '仅隔离试聊',
        instruction: 'trial-draft: 试运行测试草稿，不写入正式版本。',
        roleLabel: '采购与交付核查',
      },
      input: '请用试聊草稿做一次演练。',
      isolation: 'profile-trial-only',
    });
    expect(trialRes.ok).toBe(true);
    if (!trialRes.ok) throw new Error('expected trial ok');
    expect(trialRes.data.isolation).toBe('profile-trial-only');
    expect(trialRes.data.formalMessageCountImpact).toBe(0);
    expect(trialRes.data.externalDispatchCount).toBe(0);
    expect(trialRes.data.realModelCalls).toBe(0);
    expect(trialRes.data.actualExecutionChannel).toBe('offline-stub');

    const formalConvAfterTrial = await ownerAdapter.wb30.getConversation(convV1.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(formalConvAfterTrial.ok).toBe(true);
    if (formalConvBeforeTrial.ok && formalConvAfterTrial.ok) {
      expect(formalConvAfterTrial.data.messages).toHaveLength(formalConvBeforeTrial.data.messages.length);
    }

    // 4. New A1 run pins `latestRunBotRevision === 'botrev-2'` while historical run stays `'botrev-1'`
    const turnV2 = await ownerAdapter.wb30.createTurn(convV1.data.conversationId, {
      operationId: 'op_b09_run_v2',
      space: BUYCN_SPACE,
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: 1,
      conversationId: convV1.data.conversationId,
      botId: 'bot_buycn',
      message: { text: '在 v2 角色保存后的新运行。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(turnV2.ok).toBe(true);
    if (!turnV2.ok) throw new Error('expected turnV2');
    expect(turnV2.data.botRevision).toBe('botrev-2');
    expect(runtime.thread.getLatestRunBotRevision(TENANT_ID, 'bot_buycn')).toBe('botrev-2');
    expect(runtime.thread.getRunBotRevision(TENANT_ID, run1Id)).toBe('botrev-1');

    const run1View = await ownerAdapter.wb30.getRun(run1Id);
    const run2View = await ownerAdapter.wb30.getRun(turnV2.data.runId);
    expect(run1View.ok && run1View.data.botRevision).toBe('botrev-1');
    expect(run2View.ok && run2View.data.botRevision).toBe('botrev-2');
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('B10 (ACCESS -> A3/A1): deny blocks A3 artifact save with 403 + immutable denial audit + 0 persisted artifacts, and skill toggle never expands grants', async () => {
    const { runtime, ownerAdapter } = await startWaveAbServer();

    const conv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_b10_conv',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draftId: 'draft_b10',
      firstMessage: { text: '准备保存成果测试。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) throw new Error('expected conv');

    const convRead = await ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(convRead.ok).toBe(true);
    if (!convRead.ok) throw new Error('expected convRead');
    const sourceRef = convRead.data.messages[0]!.ref;

    // Toggle skill + set `write` and `attachment` to `deny`
    const patchAcc = await ownerAdapter.wb30.patchBotAccess('bot_buycn', {
      operationId: 'op_b10_deny_write',
      space: BUYCN_SPACE,
      expectedRevision: 'perm-v1',
      expectedPermissionRevision: 'perm-v1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      skillChanges: [{ skillId: 'compare', enabled: true }],
      toolChanges: [
        { toolId: 'write', mode: 'deny' },
        { toolId: 'attachment', mode: 'deny' },
      ],
      locationSpaces: [BUYCN_SPACE, OPCORBIT_SPACE, PERSONAL_SPACE],
    });
    expect(patchAcc.ok).toBe(true);
    if (!patchAcc.ok) throw new Error('expected patchAcc');
    expect(patchAcc.data.permissionRevision).toBe('perm-v2');
    expect(patchAcc.data.addedGrantIds).toEqual([]);

    // Trigger A3 `POST /artifacts` -> real-time 4-layer intersection MUST return 403 & persist 0 artifacts
    const deniedArtifact = await ownerAdapter.wb30.createArtifact({
      operationId: 'op_b10_art_denied',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      source: sourceRef,
      sourceVersion: sourceRef.revision,
      targetProjectId: BUYCN_PROJECT_ID,
      visibility: 'project_members',
      title: '被 B10 禁止的成果',
      selectedExcerpt: '不应落库的内容。',
    });
    expect(deniedArtifact.ok).toBe(false);
    if (!deniedArtifact.ok) {
      expect([403, 404]).toContain(deniedArtifact.status);
      expect(deniedArtifact.code).toBe('FORBIDDEN');
    }

    // Verify 0 artifacts exist in evidence snapshot
    const evSnap = runtime.evidence.captureSnapshot() as { artifacts?: unknown[] };
    expect(evSnap.artifacts ?? []).toHaveLength(0);

    // Verify immutable denial audit recorded in B10 audit log AND core audit log
    const auditRes = await ownerAdapter.wb30.getBotAccessAudit('bot_buycn', BUYCN_SPACE);
    expect(auditRes.ok).toBe(true);
    if (!auditRes.ok) throw new Error('expected auditRes');
    const denialAudit = auditRes.data.entries.find(
      (e) => e.eventKind === 'tool_access_denied' && e.toolId === 'write' && e.outcome === 'denied',
    );
    expect(denialAudit).toBeDefined();
    expect(denialAudit?.httpStatus).toBe(403);

    // Verify `attachment: 'deny'` also blocks A1 turn attempting to attach files
    const deniedAttachTurn = await ownerAdapter.wb30.createTurn(conv.data.conversationId, {
      operationId: 'op_b10_attach_denied',
      space: BUYCN_SPACE,
      expectedRevision: convRead.data.revision,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_buycn',
      message: { text: '尝试读取受禁附件。', attachmentIds: ['att_blocked_1'], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(deniedAttachTurn.ok).toBe(false);
    if (!deniedAttachTurn.ok) {
      expect(deniedAttachTurn.status).toBe(403);
      expect(deniedAttachTurn.code).toBe('FORBIDDEN');
    }
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('B11 (MODEL -> A1): two concurrent over-limit runs strictly accept 1 & reject 1, deduplicate requestId ledger, keep historical snapshots immutable, and block unavailable connections without silent reroute', async () => {
    // Budget for `bot_budget` (`team_buycn`) is 100 cents; each run estimates 70 cents -> 2 concurrent runs exceed 100!
    const { runtime, ownerAdapter } = await startWaveAbServer({
      defaultEstimatedRunCostCents: 70,
    });

    // 1. Two concurrent over-limit conversations via HTTP `Promise.all`
    const [r1, r2] = await Promise.all([
      ownerAdapter.wb30.createConversation({
        operationId: 'op_b11_race_1',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot_budget',
        draftId: 'draft_race_1',
        firstMessage: { text: '并发超限请求 1', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      }),
      ownerAdapter.wb30.createConversation({
        operationId: 'op_b11_race_2',
        space: BUYCN_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot_budget',
        draftId: 'draft_race_2',
        firstMessage: { text: '并发超限请求 2', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      }),
    ]);

    const accepted = [r1, r2].filter((r) => r.ok);
    const rejected = [r1, r2].filter((r) => !r.ok);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const win = accepted[0]!;
    const rej = rejected[0]!;
    if (!win.ok || rej.ok) throw new Error('expected strictly 1 accepted & 1 rejected');
    expect(rej.status).toBe(422);
    expect(rej.code).toBe('CAPABILITY_UNSUPPORTED');
    expect(rej.error.details?.reason).toBe('budget_exceeded');
    expect(runtime.thread.getRunCount(TENANT_ID)).toBe(1);

    // 2. Usage ledger has strictly 1 unique requestId entry (initially costCents: null -> unknownCostRequestIds)
    const usageBeforePatch = await ownerAdapter.wb30.getBotUsage('bot_budget', {
      from: '2026-12-30T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      space: BUYCN_SPACE,
    });
    expect(usageBeforePatch.ok).toBe(true);
    if (!usageBeforePatch.ok) throw new Error('expected usage');
    expect(usageBeforePatch.data.entries).toHaveLength(1);
    expect(usageBeforePatch.data.entries[0]?.requestId).toBe(win.data.requestId);
    expect(usageBeforePatch.data.entries[0]?.modelRevisionSnapshot).toBe('modelrev-1');
    expect(usageBeforePatch.data.entries[0]?.configuredModelId).toBe('gemini-4-neon');
    expect(usageBeforePatch.data.entries[0]?.actualExecutionChannel).toBe('offline-stub');
    expect(usageBeforePatch.data.unknownCostRequestIds).toEqual([win.data.requestId]);

    // 3. Reconcile verified late receipt in-place on the SAME unique requestId (0 double-booking)
    const lateRes = await runtime.model.reconcileLateReceipt(OWNER_ACTOR, {
      operationId: 'op_b11_late_rcpt',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_budget',
      runId: win.data.runId,
      requestId: win.data.requestId,
      receiptId: 'rcpt_verified_01',
      inputTokens: 120,
      outputTokens: 60,
      totalTokens: 180,
      costCents: 25,
      currency: 'CNY',
    });
    expect(lateRes.ok).toBe(true);

    // 4. PATCH bot model to `modelrev-2` (`gpt-6.3-astra`): historical & active snapshot NEVER change!
    const patchModel = await ownerAdapter.wb30.patchBotModel('bot_budget', {
      operationId: 'op_b11_patch_v2',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedModelRevision: 'modelrev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot_budget',
      defaultModelId: 'gpt-6.3-astra',
      connectionId: 'conn-offline-stub',
      budgetCents: 200,
      currency: 'CNY',
      billingOwner: 'team_buycn',
      unavailablePolicyId: 'stop',
    });
    expect(patchModel.ok).toBe(true);
    if (!patchModel.ok) throw new Error('expected patchModel');
    expect(patchModel.data.modelRevision).toBe('modelrev-2');

    const usageAfterPatch = await ownerAdapter.wb30.getBotUsage('bot_budget', {
      from: '2026-12-30T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      space: BUYCN_SPACE,
    });
    expect(usageAfterPatch.ok).toBe(true);
    if (usageAfterPatch.ok) {
      expect(usageAfterPatch.data.modelRevision).toBe('modelrev-2');
      expect(usageAfterPatch.data.entries).toHaveLength(1);
      expect(usageAfterPatch.data.entries[0]?.modelRevisionSnapshot).toBe('modelrev-1');
      expect(usageAfterPatch.data.entries[0]?.configuredModelId).toBe('gemini-4-neon');
      expect(usageAfterPatch.data.entries[0]?.actualModelVersion).toBe('offline-stub-v1');
      expect(usageAfterPatch.data.knownCostCentsByCurrency).toEqual({ CNY: 25 });
      expect(usageAfterPatch.data.unknownCostRequestIds).toEqual([]);
    }

    // 5. Offline/unavailable connection MUST block save AND block new runs with zero silent reroute
    const offlinePatch = await ownerAdapter.wb30.patchBotModel('bot_budget', {
      operationId: 'op_b11_patch_offline',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-2',
      expectedModelRevision: 'modelrev-2',
      expectedPolicyEpoch: 1,
      botId: 'bot_budget',
      defaultModelId: 'gpt-6.3-astra',
      connectionId: 'conn-offline-down',
      budgetCents: 200,
      currency: 'CNY',
      billingOwner: 'team_buycn',
      unavailablePolicyId: 'ask',
    });
    expect(offlinePatch.ok).toBe(false);
    if (!offlinePatch.ok) {
      expect(offlinePatch.status).toBe(422);
      expect(offlinePatch.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(offlinePatch.error.details?.silentFallbackBlocked).toBe(true);
    }

    // Take current connection offline -> new conversation MUST fail with 422 & 0 silent reroute
    runtime.modelStore.setConnectionStatus(
      TENANT_ID,
      'conn-offline-stub',
      'offline',
      'maintenance_window',
    );
    const runWhileOffline = await ownerAdapter.wb30.createConversation({
      operationId: 'op_b11_run_while_offline',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_budget',
      draftId: 'draft_offline_conn',
      firstMessage: { text: '连接不可用时绝不可静默切路。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-2',
    });
    expect(runWhileOffline.ok).toBe(false);
    if (!runWhileOffline.ok) {
      expect(runWhileOffline.status).toBe(422);
      expect(runWhileOffline.code).toBe('CAPABILITY_UNSUPPORTED');
      expect(runWhileOffline.error.details?.silentFallbackBlocked).toBe(true);
    }
    expect(runtime.thread.getRunCount(TENANT_ID)).toBe(1);
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('B12 (KNOWLEDGE -> A3/A1): pending stays empty, BuyCN single-bot confirm isolates OpcOrbit & other bots, A3 C13 context hits, and revoke empties immediately while keeping sourceRef/sourceVersion audit', async () => {
    const { runtime, ownerAdapter } = await startWaveAbServer();

    // Create a real verified BuyCN conversation message as preference source
    const conv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_b12_src_conv',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draftId: 'draft_b12',
      firstMessage: {
        text: 'BuyCN 供应商报价对比必须优先列出交期与质保条款。',
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) throw new Error('expected conv');

    const convRead = await ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(convRead.ok).toBe(true);
    if (!convRead.ok) throw new Error('expected convRead');
    const sourceRef = convRead.data.messages[0]!.ref;

    // 1. Create pending preference candidate -> effectivePreferenceIds MUST be []
    const createPref = await ownerAdapter.wb30.createBotPreference('bot_buycn', {
      operationId: 'op_b12_create_pref',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-1',
      expectedKnowledgeRevision: 'kbrev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      sourceRef,
      sourceVersion: sourceRef.revision,
      excerpt: '供应商报价对比优先列出交期与质保条款。',
    });
    expect(createPref.ok).toBe(true);
    if (!createPref.ok) throw new Error('expected createPref');
    const pref = createPref.data.preference;
    expect(pref.state).toBe('pending');

    const knPending = await ownerAdapter.wb30.getBotKnowledge('bot_buycn', BUYCN_SPACE);
    expect(knPending.ok).toBe(true);
    if (knPending.ok) {
      expect(knPending.data.effectivePreferenceIds).toEqual([]);
    }

    // Pending preference MUST be rejected by A3 `POST /contexts`
    const stagePending = await ownerAdapter.wb30.stageContext({
      operationId: 'op_b12_stage_pending',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_buycn',
      messageIds: [sourceRef.messageId],
      selections: [],
      knowledgeRefs: [
        { knowledgeId: pref.preferenceId, revision: pref.revision, scope: BUYCN_SPACE },
      ],
    });
    expect(stagePending.ok).toBe(false);
    if (!stagePending.ok) {
      expect(stagePending.status).toBe(403);
      expect(stagePending.code).toBe('FORBIDDEN');
    }

    // 2. Confirm strictly for `(bot_buycn, BuyCN)`
    const confirmPref = await ownerAdapter.wb30.confirmBotPreference(
      'bot_buycn',
      pref.preferenceId,
      {
        operationId: 'op_b12_confirm_pref',
        space: BUYCN_SPACE,
        expectedRevision: createPref.data.knowledgeRevision,
        expectedKnowledgeRevision: createPref.data.knowledgeRevision,
        expectedPolicyEpoch: 1,
        botId: 'bot_buycn',
        preferenceId: pref.preferenceId,
        scope: BUYCN_SPACE,
      },
    );
    expect(confirmPref.ok).toBe(true);
    if (!confirmPref.ok) throw new Error('expected confirmPref');
    const confirmedPref = confirmPref.data.preference;
    expect(confirmedPref.state).toBe('confirmed');

    // Verify strict isolation: BuyCN hits, OpcOrbit empty, other bot empty
    const knBuycn = await ownerAdapter.wb30.getBotKnowledge('bot_buycn', BUYCN_SPACE);
    const knOpcOrbit = await ownerAdapter.wb30.getBotKnowledge('bot_buycn', OPCORBIT_SPACE);
    const knOtherBot = await ownerAdapter.wb30.getBotKnowledge('bot_other', BUYCN_SPACE);
    expect(knBuycn.ok && knBuycn.data.effectivePreferenceIds).toEqual([pref.preferenceId]);
    expect(knOpcOrbit.ok && knOpcOrbit.data.effectivePreferenceIds).toEqual([]);
    expect(knOtherBot.ok && knOtherBot.data.effectivePreferenceIds).toEqual([]);

    // 3. A3 `POST /contexts` + `materializeContextForExecution` + A1 turn HIT confirmed preference
    const stageConfirmed = await ownerAdapter.wb30.stageContext({
      operationId: 'op_b12_stage_confirmed',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_buycn',
      messageIds: [sourceRef.messageId],
      selections: [],
      knowledgeRefs: [
        {
          knowledgeId: confirmedPref.preferenceId,
          revision: confirmedPref.revision,
          scope: BUYCN_SPACE,
        },
      ],
    });
    expect(stageConfirmed.ok).toBe(true);
    if (!stageConfirmed.ok) throw new Error('expected stageConfirmed');

    const materialized = await runtime.evidence.materializeContextForExecution(OWNER_ACTOR, {
      space: BUYCN_SPACE,
      botId: 'bot_buycn',
      conversationId: conv.data.conversationId,
      contextRevision: stageConfirmed.data.contextRevision,
    });
    expect(materialized.ok).toBe(true);
    if (materialized.ok) {
      expect(materialized.data.knowledgeItems).toHaveLength(1);
      expect(materialized.data.knowledgeItems[0]?.knowledgeId).toBe(confirmedPref.preferenceId);
    }

    const turnWithKnowledge = await ownerAdapter.wb30.createTurn(conv.data.conversationId, {
      operationId: 'op_b12_turn_with_kn',
      space: BUYCN_SPACE,
      expectedRevision: convRead.data.revision,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_buycn',
      message: {
        text: '按已确认习惯比较 3 家报价。',
        attachmentIds: [],
        contextRevision: stageConfirmed.data.contextRevision,
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(turnWithKnowledge.ok).toBe(true);
    const lastExecReq = runtime.host.executor.listObservedRequests().at(-1);
    expect(lastExecReq?.knowledgeRefs).toHaveLength(1);
    expect(lastExecReq?.knowledgeRefs[0]?.knowledgeId).toBe(confirmedPref.preferenceId);

    // 4. Revoke -> immediately empties effectivePreferenceIds, invalidates staged C13 context, retains audit
    const revokePref = await ownerAdapter.wb30.revokeBotPreference(
      'bot_buycn',
      pref.preferenceId,
      {
        operationId: 'op_b12_revoke_pref',
        space: BUYCN_SPACE,
        expectedRevision: confirmPref.data.knowledgeRevision,
        expectedKnowledgeRevision: confirmPref.data.knowledgeRevision,
        expectedPolicyEpoch: 1,
        botId: 'bot_buycn',
        preferenceId: pref.preferenceId,
        scope: BUYCN_SPACE,
      },
    );
    expect(revokePref.ok).toBe(true);

    const knAfterRevoke = await ownerAdapter.wb30.getBotKnowledge('bot_buycn', BUYCN_SPACE);
    expect(knAfterRevoke.ok && knAfterRevoke.data.effectivePreferenceIds).toEqual([]);

    const turnAfterRevoke = await ownerAdapter.wb30.createTurn(conv.data.conversationId, {
      operationId: 'op_b12_turn_after_revoke',
      space: BUYCN_SPACE,
      expectedRevision: 'rev-2',
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_buycn',
      message: {
        text: '尝试复用已撤回习惯的上下文选区。',
        attachmentIds: [],
        contextRevision: stageConfirmed.data.contextRevision,
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(turnAfterRevoke.ok).toBe(false);
    if (!turnAfterRevoke.ok) {
      expect(turnAfterRevoke.status).toBe(403);
      expect(turnAfterRevoke.code).toBe('FORBIDDEN');
    }

    const auditAfterRevoke = await ownerAdapter.wb30.getBotKnowledgeAudit('bot_buycn', {
      space: BUYCN_SPACE,
      preferenceId: pref.preferenceId,
    });
    expect(auditAfterRevoke.ok).toBe(true);
    if (auditAfterRevoke.ok) {
      expect(auditAfterRevoke.data.entries.map((e) => e.action)).toEqual([
        'created',
        'confirmed',
        'revoked',
      ]);
      for (const entry of auditAfterRevoke.data.entries) {
        expect(entry.sourceRef).toEqual(sourceRef);
        expect(entry.sourceVersion).toBe(sourceRef.revision);
      }
    }
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('PERSISTENCE & RESTART READBACK: atomic wb30StateFile survives full server stop + cold restart across Wave A + Wave B (0 file side effects in memory mode)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb30-ib-restart-'));
    tempDirsToRemove.push(tmpDir);
    const stateFile = path.join(tmpDir, 'wb30-state.json');

    // Boot #1 with atomic disk persistence
    const boot1 = await startWaveAbServer({ stateFile });
    expect(boot1.runtime.stateFile).toBe(path.resolve(stateFile));
    expect(fs.existsSync(stateFile)).toBe(true);

    // Seed a Wave A2 Home task + decision and mutate across Wave A & Wave B
    boot1.runtime.homeStore.seedTask({
      tenantId: TENANT_ID,
      taskId: 'task_restart_01',
      space: BUYCN_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      title: '重启后必须保持已完成的任务',
      dueDay: '2026-12-31',
      done: false,
      version: 1,
      revision: 'rev-1',
      createdAt: '2026-12-31T02:00:00.000Z',
      updatedAt: '2026-12-31T02:00:00.000Z',
    });
    boot1.runtime.homeStore.seedDecision({
      tenantId: TENANT_ID,
      decisionId: 'dec_restart_01',
      botId: 'bot_buycn',
      space: BUYCN_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      decisionVersion: 1,
      revision: 'drev-1',
      policyEpoch: 1,
      title: '重启持久决定',
      summary: '重启后必须保持暂缓状态',
      serverState: 'pending',
      unreadByActorIds: [OWNER_ACTOR_ID],
      updatedAt: '2026-12-31T02:05:00.000Z',
    });
    boot1.runtime.flushSnapshot();

    // A1: create conversation
    const conv = await boot1.ownerAdapter.wb30.createConversation({
      operationId: 'op_rst_conv',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draftId: 'draft_rst',
      firstMessage: { text: '重启恢复核心会话消息。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) throw new Error('expected conv');

    // A2: complete task + defer decision
    const taskDone = await boot1.ownerAdapter.wb30.setTaskCompletion('task_restart_01', {
      operationId: 'op_rst_task',
      space: BUYCN_SPACE,
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: 1,
      taskId: 'task_restart_01',
      done: true,
    });
    expect(taskDone.ok).toBe(true);
    const decDefer = await boot1.ownerAdapter.wb30.setDecisionDeferral('dec_restart_01', {
      operationId: 'op_rst_defer',
      space: BUYCN_SPACE,
      expectedRevision: 'drev-1',
      expectedPolicyEpoch: 1,
      decisionId: 'dec_restart_01',
      deferred: true,
    });
    expect(decDefer.ok).toBe(true);

    // A4: create new directory bot (auto-initializes B09-B12 partitions too!)
    const newBot = await boot1.ownerAdapter.wb30.createBot({
      operationId: 'op_rst_newbot',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      mode: 'blank',
      config: {
        name: '重启校验专用助手',
        responsibility: '验证重启动读回',
        systemPrompt: '你是重启校验专用助手。',
        outputFormat: '简要清单',
      },
    });
    expect(newBot.ok).toBe(true);
    if (!newBot.ok) throw new Error('expected newBot');
    const createdBotId = newBot.data.bot.botId;

    // B09: save role v2
    const rolePatch = await boot1.ownerAdapter.wb30.patchBotRole('bot_buycn', {
      operationId: 'op_rst_role',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedBotRevision: 'botrev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      draft: {
        name: 'BuyCN 采购研究员',
        description: '重启保留 v2 角色',
        instruction: 'v2: 重启后必须完整恢复此指令。',
        roleLabel: '采购与交付核查',
      },
    });
    expect(rolePatch.ok).toBe(true);

    // B10: deny write + trigger denied A3 artifact so denial audit persists across restart
    const accPatch = await boot1.ownerAdapter.wb30.patchBotAccess('bot_buycn', {
      operationId: 'op_rst_acc',
      space: BUYCN_SPACE,
      expectedRevision: 'perm-v1',
      expectedPermissionRevision: 'perm-v1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      skillChanges: [],
      toolChanges: [{ toolId: 'write', mode: 'deny' }],
      locationSpaces: [BUYCN_SPACE, OPCORBIT_SPACE, PERSONAL_SPACE],
    });
    expect(accPatch.ok).toBe(true);

    const convRead1 = await boot1.ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(convRead1.ok).toBe(true);
    if (!convRead1.ok) throw new Error('expected convRead1');
    const msgRef = convRead1.data.messages[0]!.ref;

    const deniedArt = await boot1.ownerAdapter.wb30.createArtifact({
      operationId: 'op_rst_art_denied',
      space: BUYCN_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      source: msgRef,
      sourceVersion: msgRef.revision,
      targetProjectId: BUYCN_PROJECT_ID,
      visibility: 'project_members',
      title: '重启前被拒成果',
      selectedExcerpt: '拒绝后不应落库。',
    });
    expect(deniedArt.ok).toBe(false);

    // B11: save model v2
    const modPatch = await boot1.ownerAdapter.wb30.patchBotModel('bot_buycn', {
      operationId: 'op_rst_mod',
      space: BUYCN_SPACE,
      expectedRevision: 'modelrev-1',
      expectedModelRevision: 'modelrev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      defaultModelId: 'gpt-6.3-astra',
      connectionId: 'conn-offline-stub',
      budgetCents: 2000,
      currency: 'CNY',
      billingOwner: 'owner_personal',
      unavailablePolicyId: 'stop',
    });
    expect(modPatch.ok).toBe(true);

    // B12: create + confirm preference
    const prefCreate = await boot1.ownerAdapter.wb30.createBotPreference('bot_buycn', {
      operationId: 'op_rst_pref_c',
      space: BUYCN_SPACE,
      expectedRevision: 'kbrev-1',
      expectedKnowledgeRevision: 'kbrev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot_buycn',
      sourceRef: msgRef,
      sourceVersion: msgRef.revision,
      excerpt: '重启后必须保持已确认的 BuyCN 工作习惯。',
    });
    expect(prefCreate.ok).toBe(true);
    if (!prefCreate.ok) throw new Error('expected prefCreate');
    const prefConfirm = await boot1.ownerAdapter.wb30.confirmBotPreference(
      'bot_buycn',
      prefCreate.data.preference.preferenceId,
      {
        operationId: 'op_rst_pref_ok',
        space: BUYCN_SPACE,
        expectedRevision: prefCreate.data.knowledgeRevision,
        expectedKnowledgeRevision: prefCreate.data.knowledgeRevision,
        expectedPolicyEpoch: 1,
        botId: 'bot_buycn',
        preferenceId: prefCreate.data.preference.preferenceId,
        scope: BUYCN_SPACE,
      },
    );
    expect(prefConfirm.ok).toBe(true);

    // Stop server #1 completely!
    await boot1.server.stop();
    serversToClose.pop();

    // Boot #2 cold from the EXACT SAME `stateFile` with skipSeeding=true (proves 100% disk restore)
    const boot2 = await startWaveAbServer({ stateFile, skipSeeding: true });
    expect(boot2.runtime.restoredFromSnapshot).toBe(true);

    // Verify 100% Wave A + Wave B readback after cold server restart!
    const convAfter = await boot2.ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: BUYCN_PROJECT_ID,
      botId: 'bot_buycn',
    });
    expect(convAfter.ok).toBe(true);
    if (convAfter.ok) {
      expect(convAfter.data.messages[0]?.text).toBe('重启恢复核心会话消息。');
    }

    const homeAfter = await boot2.ownerAdapter.wb30.getHome({
      day: '2026-12-31',
      tz: 'Asia/Shanghai',
    });
    expect(homeAfter.ok).toBe(true);
    if (homeAfter.ok) {
      expect(homeAfter.data.tasks.find((t) => t.taskId === 'task_restart_01')?.done).toBe(true);
      expect(homeAfter.data.decisions.find((d) => d.decisionId === 'dec_restart_01')?.deferred).toBe(true);
    }

    const botsAfter = await boot2.ownerAdapter.wb30.listBots({ space: BUYCN_SPACE });
    expect(botsAfter.ok).toBe(true);
    if (botsAfter.ok) {
      expect(botsAfter.data.items.some((b) => b.botId === createdBotId)).toBe(true);
    }

    const createdBotRoleAfter = await boot2.ownerAdapter.wb30.getBotRole(createdBotId, BUYCN_SPACE);
    expect(createdBotRoleAfter.ok && createdBotRoleAfter.data.name).toBe('重启校验专用助手');

    const roleAfter = await boot2.ownerAdapter.wb30.getBotRole('bot_buycn', BUYCN_SPACE);
    expect(roleAfter.ok).toBe(true);
    if (roleAfter.ok) {
      expect(roleAfter.data.botRevision).toBe('botrev-2');
      expect(roleAfter.data.instruction).toBe('v2: 重启后必须完整恢复此指令。');
    }

    const accAfter = await boot2.ownerAdapter.wb30.getBotAccess('bot_buycn', BUYCN_SPACE);
    expect(accAfter.ok).toBe(true);
    if (accAfter.ok) {
      expect(accAfter.data.permissionRevision).toBe('perm-v2');
      expect(accAfter.data.tools.find((t) => t.toolId === 'write')?.mode).toBe('deny');
    }
    const accAuditAfter = await boot2.ownerAdapter.wb30.getBotAccessAudit('bot_buycn', BUYCN_SPACE);
    expect(accAuditAfter.ok).toBe(true);
    if (accAuditAfter.ok) {
      expect(accAuditAfter.data.entries.some((e) => e.eventKind === 'tool_access_denied')).toBe(true);
    }

    const modAfter = await boot2.ownerAdapter.wb30.getBotModel('bot_buycn', BUYCN_SPACE);
    expect(modAfter.ok).toBe(true);
    if (modAfter.ok) {
      expect(modAfter.data.modelRevision).toBe('modelrev-2');
      expect(modAfter.data.defaultModelId).toBe('gpt-6.3-astra');
    }
    const usageAfter = await boot2.ownerAdapter.wb30.getBotUsage('bot_buycn', {
      from: '2026-12-30T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      space: BUYCN_SPACE,
    });
    expect(usageAfter.ok).toBe(true);
    if (usageAfter.ok) {
      expect(usageAfter.data.entries).toHaveLength(1);
      expect(usageAfter.data.entries[0]?.requestId).toBe(conv.data.requestId);
      expect(usageAfter.data.entries[0]?.modelRevisionSnapshot).toBe('modelrev-1');
    }

    const knAfter = await boot2.ownerAdapter.wb30.getBotKnowledge('bot_buycn', BUYCN_SPACE);
    expect(knAfter.ok).toBe(true);
    if (knAfter.ok) {
      expect(knAfter.data.effectivePreferenceIds).toEqual([
        prefCreate.data.preference.preferenceId,
      ]);
    }

    // Also verify snapshot-only in-memory rebuild has ZERO file side effects
    const memRebuilt = createWb30Runtime({ snapshot: boot2.runtime.serializeSnapshot() });
    expect(memRebuilt.stateFile).toBeNull();
    expect(memRebuilt.restoredFromSnapshot).toBe(true);
    const memRole = await memRebuilt.role.getBotRole(OWNER_ACTOR, {
      botId: 'bot_buycn',
      space: BUYCN_SPACE,
    });
    expect(memRole.ok && memRole.data.botRevision).toBe('botrev-2');
    expect(boot1.runtime.host.executor.realModelCalls).toBe(0);
    expect(boot2.runtime.host.executor.realModelCalls).toBe(0);
    expect(memRebuilt.host.executor.realModelCalls).toBe(0);
  });
});
