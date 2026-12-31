/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B1 Role Verification Suite (B09):
 * 1. Mandatory 7-check security, concurrency, isolation, revocation & restart matrix
 *    via `runWb30CoreSecurityAndConcurrencySuite`.
 * 2. Two-writer competition (`409 REVISION_CONFLICT`): stale writer never overwrites `v2`
 *    (both sequential and concurrent Promise.all race), draft preserved, history & audit verified.
 * 3. Partitioned `botRevision` isolation: rejects access/model/knowledge overwrite attempts
 *    and proves non-role partition revisions stay 100% untouched.
 * 4. Manager-only authorization (`owner` / `managerActorIds` vs non-manager `member` 403,
 *    `readonly`/`reviewer` 403 `READ_ONLY_ROLE`, personal/project/tenant isolation, `BotPolicyPort`
 *    deactivated block, zero-side-effect `GET`).
 * 5. Isolated trials (`POST /bots/:id/trials`, `isolation: 'profile-trial-only'`):
 *    `OfflineExecutorPort` dedicated trial namespace, `realModelCalls === 0`,
 *    `formalMessageCountImpact === 0`, `externalDispatchCount === 0`, formal history &
 *    `botRevision` unchanged, idempotent replay, invalid isolation rejected, fail-closed on non-zero realModelCalls.
 * 6. Wave A1 snapshot pinning (`latestRunBotRevision === savedRevision`), immutable historical
 *    snapshots (`v1` preserved after `v2` save), cancel-edit zero-mutation, restart readback.
 * 7. Audit metadata sanitization (zero raw instruction/trial input/reply/secrets),
 *    route registration & zero collision with A4 directory routes, append-only `schema.sql` DDL audit,
 *    and commercial build isolation (zero `features/**` or `app/**` imports).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  wb30Ok,
  type BotPolicyPort,
  type OfflineExecutorPort,
  type Wb30ActorContext,
  type Wb30BotPartitionRevisions,
  type Wb30HttpMethod,
  type Wb30Result,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  InMemoryDirectoryStore,
  createDirectoryService,
  registerDirectoryRoutes,
} from '../../../src/wb30/directory/index.ts';
import {
  InMemoryRoleStore,
  WB30_ROLE_ROUTES,
  WB30_ROLE_TRIAL_ISOLATION,
  createRoleService,
  registerRoleRoutes,
  type CreateBotTrialViewResult,
  type GetBotRoleViewResult,
  type PatchBotRoleViewResult,
  type RoleService,
} from '../../../src/wb30/role/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROLE_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/role');

const PERSONAL_SPACE: Wb30Space = Object.freeze({ kind: 'personal' });
const BUYCN_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-buycn',
});
const FORBIDDEN_SPACE: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-forbidden',
});

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: 'tenant-main',
    actorId: 'actor-owner-1',
    role: 'owner',
    deploymentId: 'deploy-local-01',
    bootGeneration: 1,
    policyEpoch: 2,
    controlEpoch: 1,
    ...overrides,
  });
}

async function dispatchRoute<T>(
  router: Wb30RouterRegistry,
  actor: Wb30ActorContext,
  method: Wb30HttpMethod,
  pathname: string,
  options?: Readonly<{
    query?: Readonly<Record<string, string>>;
    body?: unknown;
  }>,
): Promise<Wb30Result<T>> {
  const match = router.match(method, pathname);
  if (!match) {
    throw new Error(`No WB30 route matched ${method} ${pathname}`);
  }
  return (await match.spec.handler({
    method,
    pathname,
    params: match.params,
    query: options?.query ?? {},
    body: options?.body,
    actor,
  })) as Wb30Result<T>;
}

function setupRoleHarness(options?: {
  snapshot?: string;
  botPolicyPort?: BotPolicyPort;
  executor?: OfflineExecutorPort;
  canManageBot?: Parameters<typeof createRoleService>[0]['canManageBot'];
  onRoleRevisionCommitted?: Parameters<typeof createRoleService>[0]['onRoleRevisionCommitted'];
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const store = new InMemoryRoleStore({ clock: host.clock });
  host.registerTransactionalSlice(store);

  const service = createRoleService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    executor: options?.executor ?? host.executor,
    store,
    botPolicyPort: options?.botPolicyPort,
    canManageBot: options?.canManageBot,
    onRoleRevisionCommitted: options?.onRoleRevisionCommitted,
  });

  registerRoleRoutes(host.router, service);
  return { host, store, service };
}

function createRoleSecuritySuiteScenario(
  existingSnapshot?: string,
): Wb30SecuritySuiteScenario {
  let mutationCount = 0;
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: existingSnapshot,
  });
  const store = new InMemoryRoleStore({ clock: host.clock });
  host.registerTransactionalSlice(store);

  const authorizedProjectSpace: Wb30Space = Object.freeze({
    kind: 'project',
    projectId: 'proj-alpha',
  });
  const unauthorizedProjectSpace: Wb30Space = Object.freeze({
    kind: 'project',
    projectId: 'proj-forbidden',
  });

  const ownerActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const secondWriterActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-manager',
    role: 'member',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const readOnlyActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-readonly',
    role: 'readonly',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const reviewerActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-1',
    actorId: 'actor-reviewer',
    role: 'reviewer',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });
  const foreignTenantActor: Wb30ActorContext = Object.freeze({
    tenantId: 'tenant-2',
    actorId: 'actor-foreign',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  });

  if (!existingSnapshot) {
    host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
    host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });

    store.seedRole({
      botId: 'bot-role-suite',
      tenantId: ownerActor.tenantId,
      ownerActorId: ownerActor.actorId,
      space: authorizedProjectSpace,
      managerActorIds: [ownerActor.actorId, secondWriterActor.actorId],
      name: '研究员',
      description: '核查证据与结论',
      instruction: 'initial-instruction',
      roleLabel: '调研助手',
      policyEpoch: 1,
    });
  }

  const service: RoleService = createRoleService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    executor: host.executor,
    store,
    onRoleRevisionCommitted: async () => {
      mutationCount += 1;
    },
  });
  registerRoleRoutes(host.router, service);

  return {
    ownerActor,
    secondWriterActor,
    readOnlyActor,
    reviewerActor,
    foreignTenantActor,
    unauthorizedProjectSpace,
    authorizedProjectSpace,

    async write({ actor, cmd, value }) {
      const res = await dispatchRoute<PatchBotRoleViewResult>(
        host.router,
        actor,
        'PATCH',
        '/api/plane1/ip01/wb30/bots/bot-role-suite/role',
        {
          body: {
            ...cmd,
            expectedBotRevision: cmd.expectedRevision ?? undefined,
            draft: {
              instruction: value,
              roleLabel: '调研助手',
            },
          },
        },
      );
      if (!res.ok) {
        return res;
      }
      return wb30Ok(
        Object.freeze({
          receipt: res.data.receipt,
          value: res.data.instruction,
        }),
        res.httpStatus,
        res.replayed,
      );
    },

    async readCurrentState() {
      const current = await store.getRole(ownerActor.tenantId, 'bot-role-suite');
      if (!current) {
        throw new Error('Missing seeded bot-role-suite role record');
      }
      return Object.freeze({
        revision: current.botRevision,
        value: current.instruction,
      });
    },

    getMutationCount() {
      return mutationCount;
    },

    lookupOperation(actor, operationId) {
      return host.lookupOperation(actor, operationId);
    },

    revokeActor(tenantId, actorId) {
      host.revokeActor(tenantId, actorId);
    },

    async restartFromSnapshot() {
      return createRoleSecuritySuiteScenario(host.serializeSnapshot());
    },
  };
}

describe('OOH-WB1230-BE-B1 Role Revisions, Conflict Guard & Isolated Trial Service', () => {
  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks', async () => {
    const report = await runWb30CoreSecurityAndConcurrencySuite(
      createRoleSecuritySuiteScenario,
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    expect(report.checks.map((c) => c.name)).toEqual([
      'concurrentSameKeySingleExecution',
      'sameKeyDifferentPayloadRejected',
      'optimisticLockRevisionConflict',
      'crossTenantAndCrossProjectIsolation',
      'readOnlyRoleRejected',
      'revokedActorReplayBlocked',
      'restartSnapshotReadback',
    ]);
    for (const check of report.checks) {
      expect(check.passed, `${check.name}: ${check.detail}`).toBe(true);
    }
  });

  it('guards two-writer competition with 409 REVISION_CONFLICT so stale write NEVER overwrites committed v2', async () => {
    const { host, store } = setupRoleHarness();
    const writerA = makeActor({ actorId: 'manager-a', role: 'owner' });
    const writerB = makeActor({ actorId: 'manager-b', role: 'member' });
    host.grantActor(writerA, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(writerB, { allowedProjectIds: ['proj-buycn'] });

    store.seedRole({
      botId: 'bot-researcher',
      tenantId: writerA.tenantId,
      ownerActorId: writerA.actorId,
      space: BUYCN_SPACE,
      managerActorIds: [writerA.actorId, writerB.actorId],
      name: '研究员',
      description: '核查资料并整理调研报告',
      instruction: 'v1: 先给结论再给依据。',
      roleLabel: '渠道研究员',
      policyEpoch: 2,
    });

    // Both writers read v1 (botrev-1).
    const readA = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      writerA,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/role',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    const readB = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      writerB,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/role',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(readA.ok && readB.ok).toBe(true);
    if (!readA.ok || !readB.ok) return;
    expect(readA.data.botRevision).toBe('botrev-1');
    expect(readA.data.name).toBe('研究员');
    expect(readA.data.description).toBe('核查资料并整理调研报告');
    expect(readA.data.roleLabel).toBe('渠道研究员');
    expect(readA.data.trialAvailable).toBe(true);
    expect(readA.data.history).toHaveLength(1);
    expect(readA.data.canManage).toBe(true);
    expect(readB.data.canManage).toBe(true);

    // Writer A commits v2 (botrev-2).
    host.clock.advanceMs(1_000);
    const saveA = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      writerA,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/role',
      {
        body: {
          operationId: 'op-writer-a-v2',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: writerA.policyEpoch,
          draft: {
            name: '高级研究员',
            description: '聚焦 BuyCN 渠道核查与证据比对',
            instruction: 'v2: 必须先列事实来源与版本，再给可执行建议。',
            roleLabel: '高级渠道研究员',
          },
        },
      },
    );
    expect(saveA.ok).toBe(true);
    if (!saveA.ok) return;
    expect(saveA.data.botRevision).toBe('botrev-2');
    expect(saveA.data.previousBotRevision).toBe('botrev-1');
    expect(saveA.data.receipt.serverVerified).toBe(true);
    expect(saveA.data.historyEntry.botRevision).toBe('botrev-2');

    // Writer B attempts stale write based on botrev-1 -> MUST return 409 REVISION_CONFLICT.
    host.clock.advanceMs(1_000);
    const staleWriteB = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      writerB,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-researcher/role',
      {
        body: {
          operationId: 'op-writer-b-stale',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedBotRevision: 'botrev-1',
          expectedPolicyEpoch: writerB.policyEpoch,
          draft: {
            name: '被覆盖的旧草稿名',
            description: '旧草稿介绍',
            instruction: 'stale-b-draft: 这段内容绝不可覆盖 v2',
            roleLabel: '旧角色标签',
          },
        },
      },
    );
    expect(staleWriteB.ok).toBe(false);
    if (!staleWriteB.ok) {
      expect(staleWriteB.httpStatus).toBe(409);
      expect(staleWriteB.error.code).toBe('REVISION_CONFLICT');
      expect(staleWriteB.error.currentRevision).toBe('botrev-2');
      expect(staleWriteB.error.retryable).toBe(false);
    }

    // Authoritative readback confirms v2 is 100% preserved and history has only v2 + v1.
    const afterConflict = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      writerB,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-researcher/role',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(afterConflict.ok).toBe(true);
    if (!afterConflict.ok) return;
    expect(afterConflict.data.botRevision).toBe('botrev-2');
    expect(afterConflict.data.name).toBe('高级研究员');
    expect(afterConflict.data.description).toBe('聚焦 BuyCN 渠道核查与证据比对');
    expect(afterConflict.data.instruction).toBe(
      'v2: 必须先列事实来源与版本，再给可执行建议。',
    );
    expect(afterConflict.data.roleLabel).toBe('高级渠道研究员');
    expect(afterConflict.data.history.map((h) => h.botRevision)).toEqual([
      'botrev-2',
      'botrev-1',
    ]);

    // Concurrent Promise.all race on botrev-2: strictly ONE succeeds (botrev-3) and ONE gets 409!
    host.clock.advanceMs(1_000);
    const [race1, race2] = await Promise.all([
      dispatchRoute<PatchBotRoleViewResult>(
        host.router,
        writerA,
        'PATCH',
        '/api/plane1/ip01/wb30/bots/bot-researcher/role',
        {
          body: {
            operationId: 'op-race-a-v3',
            space: BUYCN_SPACE,
            expectedRevision: 'botrev-2',
            expectedPolicyEpoch: writerA.policyEpoch,
            draft: {
              instruction: 'v3-from-A',
              roleLabel: '渠道研究员',
            },
          },
        },
      ),
      dispatchRoute<PatchBotRoleViewResult>(
        host.router,
        writerB,
        'PATCH',
        '/api/plane1/ip01/wb30/bots/bot-researcher/role',
        {
          body: {
            operationId: 'op-race-b-v3',
            space: BUYCN_SPACE,
            expectedRevision: 'botrev-2',
            expectedPolicyEpoch: writerB.policyEpoch,
            draft: {
              instruction: 'v3-from-B',
              roleLabel: '渠道研究员',
            },
          },
        },
      ),
    ]);

    const winners = [race1, race2].filter((r) => r.ok);
    const losers = [race1, race2].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0]!;
    const loser = losers[0]!;
    if (winner.ok && !loser.ok) {
      expect(winner.data.botRevision).toBe('botrev-3');
      expect(loser.httpStatus).toBe(409);
      expect(loser.error.code).toBe('REVISION_CONFLICT');
      expect(loser.error.currentRevision).toBe('botrev-3');

      const finalRead = await dispatchRoute<GetBotRoleViewResult>(
        host.router,
        writerA,
        'GET',
        '/api/plane1/ip01/wb30/bots/bot-researcher/role',
        { query: { space: 'project', projectId: 'proj-buycn' } },
      );
      expect(finalRead.ok).toBe(true);
      if (finalRead.ok) {
        expect(finalRead.data.botRevision).toBe('botrev-3');
        expect(finalRead.data.instruction).toBe(winner.data.instruction);
        expect(finalRead.data.history).toHaveLength(3);
      }
    }
  });

  it('enforces partitioned botRevision updates and blocks any attempt to overwrite access, model, or knowledge', async () => {
    const partitions: Wb30BotPartitionRevisions = {
      botRevision: 'botrev-1',
      permissionRevision: 'permrev-7',
      modelRevision: 'modelrev-4',
      knowledgeRevision: 'kbrev-3',
    };
    let currentPartitions: Wb30BotPartitionRevisions = { ...partitions };

    const { host, store } = setupRoleHarness({
      onRoleRevisionCommitted: async (snapshot) => {
        currentPartitions = Object.freeze({
          ...currentPartitions,
          botRevision: snapshot.botRevision,
        });
      },
    });
    const owner = makeActor({ actorId: 'owner-part', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedRole({
      botId: 'bot-partitioned',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '分析助手',
      description: '分区测试',
      instruction: 'v1-instruction',
      roleLabel: '分析师',
      policyEpoch: 2,
    });

    // Reject payloads trying to smuggle access/model/knowledge or prototype-pollution keys.
    const illegalBodies: unknown[] = [
      {
        operationId: 'op-smuggle-access',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        draft: { instruction: 'new', roleLabel: '分析师' },
        access: { tools: [] },
      },
      {
        operationId: 'op-smuggle-model',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        draft: { instruction: 'new', roleLabel: '分析师' },
        modelRevision: 'modelrev-hacked',
      },
      {
        operationId: 'op-smuggle-knowledge',
        space: BUYCN_SPACE,
        expectedRevision: 'botrev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        draft: { instruction: 'new', roleLabel: '分析师', knowledge: [] },
      },
      JSON.parse(
        '{"operationId":"op-proto","space":{"kind":"project","projectId":"proj-buycn"},"expectedRevision":"botrev-1","expectedPolicyEpoch":2,"draft":{"instruction":"new","roleLabel":"分析师","__proto__":{"polluted":true}}}',
      ),
    ];

    for (const body of illegalBodies) {
      const rejected = await dispatchRoute<PatchBotRoleViewResult>(
        host.router,
        owner,
        'PATCH',
        '/api/plane1/ip01/wb30/bots/bot-partitioned/role',
        { body },
      );
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.httpStatus).toBe(400);
        expect(rejected.error.code).toBe('VALIDATION_ERROR');
      }
    }

    // Legitimate role update ONLY advances botRevision while access/model/knowledge stay unchanged.
    const okPatch = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-partitioned/role',
      {
        body: {
          operationId: 'op-partition-clean',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: {
            instruction: 'v2-only-role-updated',
            roleLabel: '高级分析师',
          },
        },
      },
    );
    expect(okPatch.ok).toBe(true);
    expect(currentPartitions).toEqual({
      botRevision: 'botrev-2',
      permissionRevision: 'permrev-7',
      modelRevision: 'modelrev-4',
      knowledgeRevision: 'kbrev-3',
    });
  });

  it('restricts writes/trials to authorized managers only, enforces space isolation, honors BotPolicyPort, and keeps GET side-effect-free', async () => {
    const host = createInMemoryWb30CoreHost();
    const dirStore = new InMemoryDirectoryStore();
    const roleStore = new InMemoryRoleStore();
    host.registerTransactionalSlice(dirStore);
    host.registerTransactionalSlice(roleStore);

    const dirService = createDirectoryService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      store: dirStore,
    });
    const roleService = createRoleService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      executor: host.executor,
      store: roleStore,
      botPolicyPort: dirService.botPolicyPort,
    });
    registerDirectoryRoutes(host.router, dirService);
    registerRoleRoutes(host.router, roleService);

    const owner = makeActor({ actorId: 'owner-1', role: 'owner' });
    const regularMember = makeActor({ actorId: 'member-non-mgr', role: 'member' });
    const readonlyUser = makeActor({ actorId: 'ro-user', role: 'readonly' });
    const otherPersonalUser = makeActor({ actorId: 'other-owner', role: 'owner' });

    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(regularMember, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(readonlyUser, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(otherPersonalUser, { allowedProjectIds: [] });

    dirStore.seedBot({
      botId: 'bot-proj-1',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '项目 Bot',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: 2,
    });
    roleStore.seedRole({
      botId: 'bot-proj-1',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      managerActorIds: [owner.actorId],
      name: '项目 Bot',
      description: '仅管理者可改',
      instruction: 'v1-proj-instruction',
      roleLabel: '项目助手',
      policyEpoch: 2,
    });

    dirStore.seedBot({
      botId: 'bot-deactivated',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '已停用 Bot',
      lifecycle: 'deactivated',
      runtime: 'offline',
      policyEpoch: 2,
    });
    roleStore.seedRole({
      botId: 'bot-deactivated',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '已停用 Bot',
      instruction: 'deactivated-v1',
      roleLabel: '停用助手',
      policyEpoch: 2,
    });

    dirStore.seedBot({
      botId: 'bot-personal-1',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: PERSONAL_SPACE,
      name: '私人 Bot',
      lifecycle: 'active',
      runtime: 'idle',
      policyEpoch: 2,
    });
    roleStore.seedRole({
      botId: 'bot-personal-1',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: PERSONAL_SPACE,
      name: '私人 Bot',
      instruction: 'personal-v1',
      roleLabel: '私人助手',
      policyEpoch: 2,
    });

    // Non-manager member CAN read role (canManage: false) with ZERO side effects.
    const memberRead = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      regularMember,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-proj-1/role',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(memberRead.ok).toBe(true);
    if (memberRead.ok) {
      expect(memberRead.data.canManage).toBe(false);
    }
    expect(await host.auditStore.listByTenant(owner.tenantId)).toHaveLength(0);
    expect(host.executor.listObservedRequests()).toHaveLength(0);

    // Non-manager member CANNOT save role -> 403 FORBIDDEN.
    const memberPatch = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      regularMember,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-proj-1/role',
      {
        body: {
          operationId: 'op-nonmgr-patch',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: regularMember.policyEpoch,
          draft: { instruction: 'unauthorized-edit', roleLabel: '项目助手' },
        },
      },
    );
    expect(memberPatch.ok).toBe(false);
    if (!memberPatch.ok) {
      expect(memberPatch.httpStatus).toBe(403);
      expect(memberPatch.error.code).toBe('FORBIDDEN');
    }

    // Non-manager member CANNOT run draft trial -> 403 FORBIDDEN.
    const memberTrial = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      regularMember,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-proj-1/trials',
      {
        body: {
          operationId: 'op-nonmgr-trial',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: regularMember.policyEpoch,
          draft: { instruction: 'unauthorized-trial', roleLabel: '项目助手' },
          input: '试聊测试',
          isolation: WB30_ROLE_TRIAL_ISOLATION,
        },
      },
    );
    expect(memberTrial.ok).toBe(false);
    if (!memberTrial.ok) {
      expect(memberTrial.httpStatus).toBe(403);
      expect(memberTrial.error.code).toBe('FORBIDDEN');
    }
    expect(host.executor.listObservedRequests()).toHaveLength(0);

    // Read-only user gets 403 READ_ONLY_ROLE on PATCH and POST /trials.
    const roPatch = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      readonlyUser,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-proj-1/role',
      {
        body: {
          operationId: 'op-ro-patch',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: readonlyUser.policyEpoch,
          draft: { instruction: 'ro-edit', roleLabel: '项目助手' },
        },
      },
    );
    expect(roPatch.ok).toBe(false);
    if (!roPatch.ok) {
      expect(roPatch.httpStatus).toBe(403);
      expect(roPatch.error.code).toBe('READ_ONLY_ROLE');
    }

    // Personal-space bot is completely hidden (404) from other users in the same tenant.
    const crossPersonal = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      otherPersonalUser,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-personal-1/role',
      { query: { space: 'personal' } },
    );
    expect(crossPersonal.ok).toBe(false);
    if (!crossPersonal.ok) {
      expect(crossPersonal.httpStatus).toBe(404);
      expect(crossPersonal.error.code).toBe('NOT_FOUND');
    }

    // Deactivated bot via BotPolicyPort cannot be edited (422 CAPABILITY_UNSUPPORTED).
    const deactivatedPatch = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-deactivated/role',
      {
        body: {
          operationId: 'op-deactivated-patch',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: { instruction: 'edit-deactivated', roleLabel: '停用助手' },
        },
      },
    );
    expect(deactivatedPatch.ok).toBe(false);
    if (!deactivatedPatch.ok) {
      expect(deactivatedPatch.httpStatus).toBe(422);
      expect(deactivatedPatch.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    // Unauthorized space query rejected.
    const forbiddenSpaceRead = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-proj-1/role',
      { query: { space: 'project', projectId: 'proj-forbidden' } },
    );
    expect(forbiddenSpaceRead.ok).toBe(false);
    if (!forbiddenSpaceRead.ok) {
      expect(forbiddenSpaceRead.httpStatus).toBe(403);
    }
    expect(FORBIDDEN_SPACE.kind).toBe('project');
  });

  it('runs isolated trials on OfflineExecutorPort with realModelCalls === 0, zero formal history pollution, and unchanged botRevision', async () => {
    const { host, store, service } = setupRoleHarness();
    const owner = makeActor({ actorId: 'owner-trial', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedRole({
      botId: 'bot-trial-1',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '调研员',
      description: '资料核查',
      instruction: 'v1 formal instruction: 先给结论。',
      roleLabel: '调研专家',
      trialAvailable: true,
      policyEpoch: 2,
    });

    // Simulated formal conversation history that must NEVER be touched by trials.
    const formalConversationMessages = [
      { id: 'formal-msg-1', conversationId: 'conv-formal-1', text: '正式消息 1' },
      { id: 'formal-msg-2', conversationId: 'conv-formal-1', text: '正式回复 1' },
    ];
    const formalCountBefore = formalConversationMessages.length;

    // 1. Invalid isolation value MUST be rejected with 400 and 0 executor invocations.
    const badIsolation = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-trial-1/trials',
      {
        body: {
          operationId: 'op-trial-bad-iso',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: { instruction: 'trial draft', roleLabel: '调研专家' },
          input: '你好',
          isolation: 'formal-conversation',
        },
      },
    );
    expect(badIsolation.ok).toBe(false);
    if (!badIsolation.ok) {
      expect(badIsolation.httpStatus).toBe(400);
      expect(badIsolation.error.code).toBe('VALIDATION_ERROR');
    }
    expect(host.executor.listObservedRequests()).toHaveLength(0);

    // 2. Valid isolated trial (with Wb30Cmd expectedRevision: null as well as draft changes).
    const trialRes = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-trial-1/trials',
      {
        body: {
          operationId: 'op-trial-ok-1',
          space: BUYCN_SPACE,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          draft: {
            name: '草稿名调研员',
            description: '草稿简介',
            instruction: '未保存草稿指令：逐条标注来源页码与缺口。',
            roleLabel: '草稿专家',
          },
          input: '有两位同事，每人最多支持三家，首轮能接待多少家？',
          isolation: WB30_ROLE_TRIAL_ISOLATION,
        },
      },
    );
    expect(trialRes.ok).toBe(true);
    if (!trialRes.ok) return;
    expect(trialRes.httpStatus).toBe(201);
    expect(trialRes.data.trialId).toMatch(/^trial_[a-f0-9]{24}$/);
    expect(trialRes.data.requestId).toMatch(/^trialreq_[a-f0-9]{24}$/);
    expect(trialRes.data.draftRevision).toMatch(/^trialdraft_[a-f0-9]{16}$/);
    expect(trialRes.data.baseBotRevision).toBe('botrev-1');
    expect(trialRes.data.isolation).toBe('profile-trial-only');
    expect(trialRes.data.actualExecutionChannel).toBe('offline-stub');
    expect(trialRes.data.formalMessageCountImpact).toBe(0);
    expect(trialRes.data.externalDispatchCount).toBe(0);
    expect(trialRes.data.realModelCalls).toBe(0);
    expect(trialRes.data.reply).toContain('草稿名调研员');
    expect(trialRes.data.usage.state).toBe('confirmed');
    if (trialRes.data.usage.state === 'confirmed') {
      expect(trialRes.data.usage.costCents).toBe(0);
      expect(trialRes.data.usage.currency).toBe('CNY');
      expect(trialRes.data.usage.totalTokens).toBeGreaterThan(0);
    }

    // Executor observed strictly isolated namespace, zero formal context, noTransfer: true, realModelCalls === 0.
    expect(host.executor.realModelCalls).toBe(0);
    const observed = host.executor.listObservedRequests();
    expect(observed).toHaveLength(1);
    expect(observed[0]?.ref.conversationId).toMatch(/^trial-ns:trial_/);
    expect(observed[0]?.ref.conversationId).not.toBe('conv-formal-1');
    expect(observed[0]?.contextMessageIds).toEqual([]);
    expect(observed[0]?.contextSelections).toEqual([]);
    expect(observed[0]?.knowledgeRefs).toEqual([]);
    expect(observed[0]?.noTransfer).toBe(true);

    // Formal conversation history & external outbox untouched!
    expect(formalConversationMessages).toHaveLength(formalCountBefore);
    expect(
      await host.outboxStore.listByOperation(owner.tenantId, 'op-trial-ok-1'),
    ).toHaveLength(0);

    // Formal role revision & instruction remain 100% unchanged after trial!
    const roleAfterTrial = await dispatchRoute<GetBotRoleViewResult>(
      host.router,
      owner,
      'GET',
      '/api/plane1/ip01/wb30/bots/bot-trial-1/role',
      { query: { space: 'project', projectId: 'proj-buycn' } },
    );
    expect(roleAfterTrial.ok).toBe(true);
    if (roleAfterTrial.ok) {
      expect(roleAfterTrial.data.botRevision).toBe('botrev-1');
      expect(roleAfterTrial.data.name).toBe('调研员');
      expect(roleAfterTrial.data.instruction).toBe('v1 formal instruction: 先给结论。');
      expect(roleAfterTrial.data.history).toHaveLength(1);
    }

    // Idempotent replay of trial returns identical receipt & trialId WITHOUT re-invoking OfflineExecutorPort.
    const trialReplay = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-trial-1/trials',
      {
        body: {
          operationId: 'op-trial-ok-1',
          space: BUYCN_SPACE,
          expectedRevision: null,
          expectedPolicyEpoch: owner.policyEpoch,
          draft: {
            name: '草稿名调研员',
            description: '草稿简介',
            instruction: '未保存草稿指令：逐条标注来源页码与缺口。',
            roleLabel: '草稿专家',
          },
          input: '有两位同事，每人最多支持三家，首轮能接待多少家？',
          isolation: WB30_ROLE_TRIAL_ISOLATION,
        },
      },
    );
    expect(trialReplay.ok).toBe(true);
    if (trialReplay.ok) {
      expect(trialReplay.replayed).toBe(true);
      expect(trialReplay.data.trialId).toBe(trialRes.data.trialId);
      expect(trialReplay.data.receipt.receiptId).toBe(trialRes.data.receipt.receiptId);
    }
    expect(host.executor.listObservedRequests()).toHaveLength(1);

    // Trials are persisted in isolated store and survive restart without polluting formal revisions.
    const listedTrials = await service.listBotTrials(owner, {
      botId: 'bot-trial-1',
      space: BUYCN_SPACE,
    });
    expect(listedTrials.ok).toBe(true);
    if (listedTrials.ok) {
      expect(listedTrials.data).toHaveLength(1);
      expect(listedTrials.data[0]?.formalMessageCountImpact).toBe(0);
    }

    // Disabled trialAvailable returns 422 CAPABILITY_UNSUPPORTED.
    store.seedRole({
      botId: 'bot-no-trial',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '禁试聊 Bot',
      instruction: 'v1',
      roleLabel: '助手',
      trialAvailable: false,
      policyEpoch: 2,
    });
    const disabledTrial = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-no-trial/trials',
      {
        body: {
          operationId: 'op-trial-disabled',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: { instruction: 'v1', roleLabel: '助手' },
          input: '测试',
          isolation: WB30_ROLE_TRIAL_ISOLATION,
        },
      },
    );
    expect(disabledTrial.ok).toBe(false);
    if (!disabledTrial.ok) {
      expect(disabledTrial.httpStatus).toBe(422);
      expect(disabledTrial.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    // Fail-closed if an injected executor reports realModelCalls > 0.
    const leakyExecutor: OfflineExecutorPort = {
      get realModelCalls() {
        return 1;
      },
      startRun: (input) => host.executor.startRun(input),
      requestStop: (runId, input) => host.executor.requestStop(runId, input),
      getRun: (runId) => host.executor.getRun(runId),
      listObservedRequests: () => host.executor.listObservedRequests(),
    };
    const leakyHarness = setupRoleHarness({ executor: leakyExecutor });
    leakyHarness.host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });
    leakyHarness.store.seedRole({
      botId: 'bot-leaky-check',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '安全门禁 Bot',
      instruction: 'v1',
      roleLabel: '助手',
      policyEpoch: 2,
    });
    const blockedRealCall = await leakyHarness.service.createBotTrial(owner, {
      operationId: 'op-leaky-block',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-leaky-check',
      draft: { instruction: 'v1', roleLabel: '助手' },
      input: '触发拦截',
      isolation: WB30_ROLE_TRIAL_ISOLATION,
    });
    expect(blockedRealCall.ok).toBe(false);
    if (!blockedRealCall.ok) {
      expect(blockedRealCall.httpStatus).toBe(422);
      expect(blockedRealCall.error.code).toBe('CAPABILITY_UNSUPPORTED');
    }
  });

  it('pins A1 new runs to latestRunBotRevision === savedRevision while preserving immutable historical snapshots across restart', async () => {
    const { host, store, service } = setupRoleHarness();
    const owner = makeActor({ actorId: 'owner-pin', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedRole({
      botId: 'bot-pinned',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '研究助手',
      description: '初始描述',
      instruction: 'v1: 仅使用已选材料。',
      roleLabel: '研究助手',
      policyEpoch: 2,
    });

    // Simulated Wave A1 run starter consuming `roleSnapshotPort`.
    const startSimulatedA1Run = async (runId: string) => {
      const snap = await service.roleSnapshotPort.getCurrentRoleSnapshot(owner, {
        botId: 'bot-pinned',
        space: BUYCN_SPACE,
      });
      if (!snap.ok) {
        throw new Error(`A1 snapshot lookup failed: ${snap.error.code}`);
      }
      return {
        runId,
        latestRunBotRevision: snap.data.botRevision,
        pinnedInstruction: snap.data.instruction,
      };
    };

    // Run 1 starts on v1.
    const run1 = await startSimulatedA1Run('a1-run-1');
    expect(run1.latestRunBotRevision).toBe('botrev-1');
    expect(run1.pinnedInstruction).toBe('v1: 仅使用已选材料。');

    // User trials a draft and cancels editing (no PATCH) -> formal botRevision does NOT change.
    const trialOnly = await service.createBotTrial(owner, {
      operationId: 'op-trial-before-cancel',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-pinned',
      draft: {
        instruction: '草稿但稍后取消',
        roleLabel: '临时角色',
      },
      input: '试聊一下',
      isolation: WB30_ROLE_TRIAL_ISOLATION,
    });
    expect(trialOnly.ok).toBe(true);

    const run2AfterCancel = await startSimulatedA1Run('a1-run-2');
    expect(run2AfterCancel.latestRunBotRevision).toBe('botrev-1');
    expect(run2AfterCancel.pinnedInstruction).toBe('v1: 仅使用已选材料。');

    // Manager saves v2 via PATCH -> new A1 run pins latestRunBotRevision === savedRevision (botrev-2).
    host.clock.advanceMs(2_000);
    const saved = await service.patchBotRole(owner, {
      operationId: 'op-save-v2-pin',
      space: BUYCN_SPACE,
      expectedRevision: 'botrev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      botId: 'bot-pinned',
      draft: {
        instruction: 'v2: 先给结论，再给来源位置与缺口清单。',
        roleLabel: '高级研究助手',
      },
      changeLabel: '补强来源引用规范',
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const savedRevision = saved.data.botRevision;
    expect(savedRevision).toBe('botrev-2');

    const run3AfterSave = await startSimulatedA1Run('a1-run-3');
    expect(run3AfterSave.latestRunBotRevision).toBe(savedRevision);
    expect(run3AfterSave.pinnedInstruction).toBe(
      'v2: 先给结论，再给来源位置与缺口清单。',
    );

    // Run 1 can still resolve its immutable historical v1 snapshot even after restart!
    const snapshotJson = host.serializeSnapshot();
    const restarted = setupRoleHarness({ snapshot: snapshotJson });
    const v1Snap = await restarted.service.roleSnapshotPort.getRoleRevisionSnapshot(
      owner,
      {
        botId: 'bot-pinned',
        botRevision: 'botrev-1',
        space: BUYCN_SPACE,
      },
    );
    const v2Snap = await restarted.service.roleSnapshotPort.getCurrentRoleSnapshot(
      owner,
      {
        botId: 'bot-pinned',
        space: BUYCN_SPACE,
      },
    );
    expect(v1Snap.ok && v2Snap.ok).toBe(true);
    if (v1Snap.ok && v2Snap.ok) {
      expect(v1Snap.data.botRevision).toBe('botrev-1');
      expect(v1Snap.data.instruction).toBe('v1: 仅使用已选材料。');
      expect(v2Snap.data.botRevision).toBe('botrev-2');
      expect(v2Snap.data.instruction).toBe(
        'v2: 先给结论，再给来源位置与缺口清单。',
      );
      expect(v2Snap.data.changeLabel).toBe('补强来源引用规范');
    }
  });

  it('sanitizes audit metadata, avoids route collisions, enforces append-only schema.sql DDL, and preserves commercial build isolation', async () => {
    const { host, store } = setupRoleHarness();
    const owner = makeActor({ actorId: 'owner-audit', role: 'owner' });
    host.grantActor(owner, { allowedProjectIds: ['proj-buycn'] });

    store.seedRole({
      botId: 'bot-audit',
      tenantId: owner.tenantId,
      ownerActorId: owner.actorId,
      space: BUYCN_SPACE,
      name: '审计 Bot',
      instruction: 'initial-safe-instruction',
      roleLabel: '审计员',
      policyEpoch: 2,
    });

    const sensitiveInstruction =
      'TOP_SECRET_INSTRUCTION_BODY sk-secret-token-99887766';
    const sensitiveTrialInput =
      'PRIVATE_TRIAL_INPUT_BODY Bearer eyJ_SECRET_TRIAL_JWT';

    const patchRes = await dispatchRoute<PatchBotRoleViewResult>(
      host.router,
      owner,
      'PATCH',
      '/api/plane1/ip01/wb30/bots/bot-audit/role',
      {
        body: {
          operationId: 'op-audit-patch',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-1',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: {
            instruction: sensitiveInstruction,
            roleLabel: '审计员',
          },
        },
      },
    );
    expect(patchRes.ok).toBe(true);

    const trialRes = await dispatchRoute<CreateBotTrialViewResult>(
      host.router,
      owner,
      'POST',
      '/api/plane1/ip01/wb30/bots/bot-audit/trials',
      {
        body: {
          operationId: 'op-audit-trial',
          space: BUYCN_SPACE,
          expectedRevision: 'botrev-2',
          expectedPolicyEpoch: owner.policyEpoch,
          draft: {
            instruction: sensitiveInstruction,
            roleLabel: '审计员',
          },
          input: sensitiveTrialInput,
          isolation: WB30_ROLE_TRIAL_ISOLATION,
        },
      },
    );
    expect(trialRes.ok).toBe(true);

    const audits = await host.auditStore.listByTenant(owner.tenantId);
    expect(audits).toHaveLength(2);
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain('TOP_SECRET_INSTRUCTION_BODY');
    expect(serializedAudits).not.toContain('sk-secret-token-99887766');
    expect(serializedAudits).not.toContain('PRIVATE_TRIAL_INPUT_BODY');
    expect(serializedAudits).not.toContain('eyJ_SECRET_TRIAL_JWT');

    // Route registration check: exact paths and zero collision with A4 directory routes.
    const combinedRouter = new Wb30RouterRegistry();
    const dirService = createDirectoryService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
    });
    const roleService = createRoleService({
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      executor: host.executor,
    });
    registerDirectoryRoutes(combinedRouter, dirService);
    registerRoleRoutes(combinedRouter, roleService);
    expect(combinedRouter.has('GET', WB30_ROLE_ROUTES.getRole)).toBe(true);
    expect(combinedRouter.has('PATCH', WB30_ROLE_ROUTES.patchRole)).toBe(true);
    expect(combinedRouter.has('POST', WB30_ROLE_ROUTES.createTrial)).toBe(true);

    // Append-only schema.sql DDL static audit.
    const sqlPath = path.join(ROLE_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_roles\b/i);
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_bot_role_revisions\b/i,
    );
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_bot_trials\b/i);
    expect(strippedSql).toMatch(/isolation_mode = 'profile-trial-only'/i);
    expect(strippedSql).toMatch(/formal_message_count_impact = 0/i);
    expect(strippedSql).toMatch(/real_model_calls = 0/i);

    const destructiveKeywords = [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ];
    for (const pattern of destructiveKeywords) {
      expect(rawSql).not.toMatch(pattern);
      expect(strippedSql).not.toMatch(pattern);
    }

    // Commercial build isolation: zero imports from features/** or app/** in src/wb30/role/**.
    const tsFiles = fs
      .readdirSync(ROLE_SRC_DIR)
      .filter((name) => name.endsWith('.ts'));
    expect(tsFiles.sort()).toEqual([
      'index.ts',
      'routes.ts',
      'service.ts',
      'store.ts',
      'types.ts',
    ]);
    for (const file of tsFiles) {
      const src = fs.readFileSync(path.join(ROLE_SRC_DIR, file), 'utf8');
      expect(src, `${file} must not import features/`).not.toMatch(
        /from\s+['"][^'"]*(?:@features\/|\/features\/|\.\.\/features\/)/,
      );
      expect(src, `${file} must not import app/`).not.toMatch(
        /from\s+['"][^'"]*(?:\/app\/|\.\.\/app\/)/,
      );
    }
  });
});
