/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A2 (HOME) Comprehensive Backend Verification Suite:
 * 1. Reusable 7-check security/concurrency/isolation/revocation/restart matrix on HOME commands
 * 2. Independent unread / pendingDecisions / todayDue counts, zero-pending preserves unread, fail-closed on read error
 * 3. Real brief updatedAt (never fabricated), task completion + undo advancing revision on identical taskId
 * 4. Server-verified original source bound to decisionVersion (rejects summary fallback & isolated sessionId; closes F2)
 * 5. Personal-scoped decision deferral preserving original server state & auto-clearing upon confirmation
 * 6. 409 decision operation reconciliation (committed, terminal rejected same-version vs version-changed, bare 409 / unknown stays locked)
 * 7. Route registry, append-only schema.sql static DDL audit, commercial isolation & realModelCalls === 0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Wb30RouterRegistry,
  createInMemoryWb30CoreHost,
  hashCanonicalPayload,
  runWb30CoreSecurityAndConcurrencySuite,
  wb30Err,
  wb30Ok,
  type ThreadReadPort,
  type Wb30ActorContext,
  type Wb30Ref,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  HOME_ROUTE_PATTERNS,
  createHomeService,
  createInMemoryHomeStore,
  registerHomeRoutes,
  type HomeService,
  type InMemoryHomeStore,
} from '../../../src/wb30/home/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/home');

const PROJECT_ORBIT: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-orbit',
});
const PROJECT_BUYCN: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-buycn',
});
const PROJECT_SECRET: Wb30Space = Object.freeze({
  kind: 'project',
  projectId: 'proj-secret',
});
const SPACE_PERSONAL: Wb30Space = Object.freeze({ kind: 'personal' });

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: 'tenant-main',
    actorId: 'actor-owner',
    role: 'owner',
    deploymentId: 'deploy-local-01',
    bootGeneration: 1,
    policyEpoch: 7,
    controlEpoch: 1,
    ...overrides,
  });
}

function createHomeTestContext(options?: {
  initialIso?: string;
  snapshot?: string;
  threadReadPort?: ThreadReadPort;
}) {
  const host = createInMemoryWb30CoreHost({
    initialIso: options?.initialIso ?? '2026-12-30T02:15:00.000Z', // 10:15 Asia/Shanghai
    snapshot: options?.snapshot,
  });
  const store = createInMemoryHomeStore();
  host.registerTransactionalSlice(store);

  const service = createHomeService({
    store,
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    ...(options?.threadReadPort
      ? { threadReadPort: options.threadReadPort }
      : {}),
  });

  const router = new Wb30RouterRegistry();
  registerHomeRoutes(router, service);

  return { host, store, service, router };
}

function seedBaselineHomeFixture(
  store: InMemoryHomeStore,
  owner: Wb30ActorContext,
  peer: Wb30ActorContext,
) {
  const verifiedRef: Wb30Ref = Object.freeze({
    space: PROJECT_ORBIT,
    botId: 'bot-ops',
    conversationId: 'conv-trial-01',
    messageId: 'msg-orig-01',
    revision: 'mrev-1',
  });

  store.seedBrief({
    tenantId: owner.tenantId,
    reportId: 'brief-2026-12-30',
    revision: 'brief-rev-3',
    space: SPACE_PERSONAL,
    ownerActorId: owner.actorId,
    day: '2026-12-30',
    tz: 'Asia/Shanghai',
    title: '12 月 30 日晨报',
    authorId: 'bot-chief',
    updatedAt: '2026-12-30T01:10:00.000Z', // 09:10 Asia/Shanghai (distinct from clock 10:15!)
    createdAt: '2026-12-30T01:05:00.000Z',
  });

  // 2 tasks due today (not done), 1 task due tomorrow, 1 task already done today
  store.seedTask({
    tenantId: owner.tenantId,
    taskId: 'supplier-task-01',
    space: PROJECT_BUYCN,
    ownerActorId: owner.actorId,
    title: '核对供应商报价',
    dueDay: '2026-12-30',
    dueTime: '13:00',
    done: false,
    version: 1,
    revision: 'rev-1',
    sourceRef: {
      space: PROJECT_BUYCN,
      botId: 'bot-buycn',
      conversationId: 'conv-prices',
      messageId: 'msg-prices',
      revision: 'mrev-1',
    },
    createdAt: '2026-12-30T00:30:00.000Z',
    updatedAt: '2026-12-30T00:30:00.000Z',
  });

  store.seedTask({
    tenantId: owner.tenantId,
    taskId: 'content-task-02',
    space: SPACE_PERSONAL,
    ownerActorId: owner.actorId,
    title: '确认下周内容排期',
    dueDay: '2026-12-30',
    dueTime: '16:00',
    done: false,
    version: 1,
    revision: 'rev-1',
    createdAt: '2026-12-30T00:40:00.000Z',
    updatedAt: '2026-12-30T00:40:00.000Z',
  });

  store.seedTask({
    tenantId: owner.tenantId,
    taskId: 'tomorrow-task-03',
    space: SPACE_PERSONAL,
    ownerActorId: owner.actorId,
    title: '复核次日汇总',
    dueDay: '2026-12-31',
    dueTime: null,
    done: false,
    version: 1,
    revision: 'rev-1',
    createdAt: '2026-12-30T00:45:00.000Z',
    updatedAt: '2026-12-30T00:45:00.000Z',
  });

  store.seedTask({
    tenantId: owner.tenantId,
    taskId: 'already-done-today-04',
    space: SPACE_PERSONAL,
    ownerActorId: owner.actorId,
    title: '今日晨会同步',
    dueDay: '2026-12-30',
    dueTime: '09:00',
    done: true,
    version: 2,
    revision: 'rev-2',
    createdAt: '2026-12-30T00:10:00.000Z',
    updatedAt: '2026-12-30T01:00:00.000Z',
  });

  // 2 pending decisions (1 unread, 1 read) -> pendingDecisions = 2
  store.seedDecision({
    tenantId: owner.tenantId,
    decisionId: 'dec-trial-01',
    botId: 'bot-ops',
    space: PROJECT_ORBIT,
    ownerActorId: owner.actorId,
    decisionVersion: 1,
    revision: 'dec-rev-1',
    policyEpoch: owner.policyEpoch,
    title: '本周先邀请 6 家客户试用吗？',
    summary: '已有 20 家客户报名。团队本周最多能跟进 6 家。',
    serverState: 'pending',
    executionPermission: 'pending',
    unreadByActorIds: [owner.actorId, peer.actorId],
    dueDay: '2026-12-30',
    updatedAt: '2026-12-30T01:50:00.000Z',
  });

  store.seedDecisionSource({
    tenantId: owner.tenantId,
    decisionId: 'dec-trial-01',
    decisionVersion: 1,
    verified: true,
    verifiedAt: '2026-12-30T01:50:00.000Z',
    originalSource: verifiedRef,
    authorId: 'bot-ops',
    createdAt: '2026-12-30T00:50:00.000Z',
    text: '20 家客户已经报名。每位同事这周能跟进 3 家，目前有 2 位同事。首批先排 6 家，可以吗？',
  });

  store.seedDecision({
    tenantId: owner.tenantId,
    decisionId: 'dec-review-02',
    botId: 'bot-ops',
    space: PROJECT_ORBIT,
    ownerActorId: owner.actorId,
    decisionVersion: 1,
    revision: 'dec-rev-1',
    policyEpoch: owner.policyEpoch,
    title: '下周试用排期需要补证',
    summary: '待核对支持排班。',
    serverState: 'needs_evidence',
    executionPermission: 'none',
    unreadByActorIds: [owner.actorId],
    dueDay: '2026-12-30',
    updatedAt: '2026-12-30T01:40:00.000Z',
  });

  // 4 independent unread updates -> total unreadCount = 2 unread decisions + 4 unread updates = 6!
  for (let i = 1; i <= 4; i += 1) {
    store.seedUnreadUpdate({
      tenantId: owner.tenantId,
      updateId: `upd-0${i}`,
      space: i <= 2 ? PROJECT_ORBIT : SPACE_PERSONAL,
      ownerActorId: owner.actorId,
      title: `未读更新 #${i}`,
      unreadByActorIds: [owner.actorId],
      updatedAt: `2026-12-30T01:0${i}:00.000Z`,
    });
  }

  return { verifiedRef };
}

function createHomeTaskSecurityScenario(
  existingSnapshot?: string,
): Wb30SecuritySuiteScenario {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-30T02:15:00.000Z',
    snapshot: existingSnapshot,
  });
  const baseStore = createInMemoryHomeStore();
  host.registerTransactionalSlice(baseStore);

  let mutations = 0;
  // Proxy saveTask to count true authoritative store mutations.
  const storeProxy = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'saveTask') {
        return async (...args: Parameters<typeof baseStore.saveTask>) => {
          mutations += 1;
          return target.saveTask(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const service = createHomeService({
    store: storeProxy,
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
  });

  const authorizedProjectSpace = PROJECT_BUYCN;
  const unauthorizedProjectSpace = PROJECT_SECRET;

  const ownerActor = makeActor({ actorId: 'actor-owner', role: 'owner' });
  const secondWriterActor = makeActor({
    actorId: 'actor-member',
    role: 'member',
  });
  const readOnlyActor = makeActor({
    actorId: 'actor-readonly',
    role: 'readonly',
  });
  const reviewerActor = makeActor({
    actorId: 'actor-reviewer',
    role: 'reviewer',
  });
  const foreignTenantActor = makeActor({
    tenantId: 'tenant-foreign',
    actorId: 'actor-foreign',
    role: 'owner',
  });

  if (!existingSnapshot) {
    host.grantActor(ownerActor, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(reviewerActor, { allowedProjectIds: ['proj-buycn'] });
    host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-buycn'] });

    baseStore.seedTask({
      tenantId: ownerActor.tenantId,
      taskId: 'suite-task-1',
      space: authorizedProjectSpace,
      ownerActorId: ownerActor.actorId,
      title: '核对供应商报价',
      dueDay: '2026-12-30',
      done: false,
      version: 1,
      revision: 'rev-1',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
  }

  return {
    ownerActor,
    secondWriterActor,
    readOnlyActor,
    reviewerActor,
    foreignTenantActor,
    unauthorizedProjectSpace,
    authorizedProjectSpace,

    async write({ actor, cmd, value }) {
      const done = value !== 'tampered-val' && value !== 'false';
      const res = await service.setTaskCompletion(actor, {
        ...cmd,
        taskId: 'suite-task-1',
        done,
      });
      if (!res.ok) {
        return res;
      }
      return wb30Ok(
        Object.freeze({
          receipt: res.data.receipt,
          value,
        }),
        res.httpStatus,
        res.replayed,
      );
    },

    async readCurrentState() {
      const task = await baseStore.getTask(ownerActor.tenantId, 'suite-task-1');
      return Object.freeze({
        revision: task?.revision ?? 'rev-0',
        value: task?.done ? 'writer-1-v2' : 'initial',
      });
    },

    getMutationCount() {
      return mutations;
    },

    lookupOperation(actor, operationId) {
      return host.lookupOperation(actor, operationId);
    },

    revokeActor(tenantId, actorId) {
      host.revokeActor(tenantId, actorId);
    },

    async restartFromSnapshot() {
      return createHomeTaskSecurityScenario(host.serializeSnapshot());
    },
  };
}

describe('OOH-WB1230-BE-A2 HOME Backend Service, Routes & Security Matrix', () => {
  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks on HOME task writes', async () => {
    const report = await runWb30CoreSecurityAndConcurrencySuite(
      createHomeTaskSecurityScenario,
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    for (const check of report.checks) {
      expect(check.passed, `${check.name}: ${check.detail}`).toBe(true);
    }
  });

  it('returns independent unread/pending/todayDue counts (6/2/2), real brief updatedAt, preserves unread at 0 pending, and never fakes 0 on failure', async () => {
    const { host, store, service, router } = createHomeTestContext();
    const owner = makeActor({ actorId: 'actor-owner' });
    const peer = makeActor({ actorId: 'actor-peer', role: 'member' });
    const outsider = makeActor({ actorId: 'actor-outsider', role: 'member' });
    const foreignTenant = makeActor({
      tenantId: 'tenant-other',
      actorId: 'actor-owner',
    });

    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });
    host.grantActor(peer, { allowedProjectIds: ['proj-orbit'] });
    host.grantActor(outsider, { allowedProjectIds: ['proj-secret'] });
    host.grantActor(foreignTenant, {
      allowedProjectIds: ['proj-orbit', 'proj-buycn'],
    });

    seedBaselineHomeFixture(store, owner, peer);

    // Seed an unauthorized project decision & another user's personal task to prove strict isolation.
    store.seedDecision({
      tenantId: owner.tenantId,
      decisionId: 'dec-secret-99',
      botId: 'bot-secret',
      space: PROJECT_SECRET,
      ownerActorId: outsider.actorId,
      decisionVersion: 1,
      revision: 'dec-rev-1',
      policyEpoch: outsider.policyEpoch,
      title: '机密项目决定',
      summary: '不应对未授权成员可见',
      serverState: 'pending',
      unreadByActorIds: [owner.actorId, outsider.actorId],
      updatedAt: '2026-12-30T02:00:00.000Z',
    });
    store.seedTask({
      tenantId: owner.tenantId,
      taskId: 'peer-personal-task',
      space: SPACE_PERSONAL,
      ownerActorId: peer.actorId,
      title: '他人私密待办',
      dueDay: '2026-12-30',
      done: false,
      version: 1,
      revision: 'rev-1',
      createdAt: '2026-12-30T00:15:00.000Z',
      updatedAt: '2026-12-30T00:15:00.000Z',
    });

    // Call via registered router to verify HTTP route contract.
    const routeMatch = router.match('GET', HOME_ROUTE_PATTERNS.getHome);
    expect(routeMatch).not.toBeNull();
    const homeRes = await routeMatch!.spec.handler({
      method: 'GET',
      pathname: HOME_ROUTE_PATTERNS.getHome,
      params: routeMatch!.params,
      query: { day: '2026-12-30', tz: 'Asia/Shanghai' },
      body: undefined,
      actor: owner,
    });

    expect(homeRes.ok).toBe(true);
    if (!homeRes.ok) return;
    const data = homeRes.data as Awaited<
      ReturnType<HomeService['getHome']>
    > extends infer R
      ? R extends { ok: true; data: infer D }
        ? D
        : never
      : never;

    // Independent counts: unread=6, pendingDecisions=2, todayDue=2
    expect(data.unreadCount).toBe(6);
    expect(data.pendingDecisions).toBe(2);
    expect(data.todayDue).toBe(2);

    // Real authoritative brief updatedAt (01:10Z != clock 02:15Z)
    expect(data.asOf).toBe('2026-12-30T02:15:00.000Z');
    expect(data.brief).toEqual({
      reportId: 'brief-2026-12-30',
      revision: 'brief-rev-3',
      updatedAt: '2026-12-30T01:10:00.000Z',
      authorId: 'bot-chief',
      title: '12 月 30 日晨报',
    });
    expect(data.brief?.updatedAt).not.toBe(data.asOf);

    // Cross-project & other-actor personal items are strictly excluded.
    expect(data.decisions.map((d) => d.decisionId)).not.toContain('dec-secret-99');
    expect(data.tasks.map((t) => t.taskId)).not.toContain('peer-personal-task');

    // Foreign tenant sees zero items from tenant-main.
    const foreignHome = await service.getHome(foreignTenant, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(foreignHome.ok).toBe(true);
    if (foreignHome.ok) {
      expect(foreignHome.data.brief).toBeNull();
      expect(foreignHome.data.tasks).toHaveLength(0);
      expect(foreignHome.data.decisions).toHaveLength(0);
      expect(foreignHome.data.unreadCount).toBe(0);
    }

    // Zero pending decisions MUST STILL preserve unreadCount!
    const d1 = await service.setDecisionDeferral(owner, {
      operationId: 'op-defer-1',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-trial-01',
      deferred: true,
      until: '2026-12-30T08:00:00.000Z',
    });
    const d2 = await service.setDecisionDeferral(owner, {
      operationId: 'op-defer-2',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-review-02',
      deferred: true,
    });
    expect(d1.ok && d2.ok).toBe(true);

    const zeroPendingHome = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(zeroPendingHome.ok).toBe(true);
    if (zeroPendingHome.ok) {
      expect(zeroPendingHome.data.pendingDecisions).toBe(0);
      // Still 6 unread (4 unread updates + 2 unread deferred decisions)!
      expect(zeroPendingHome.data.unreadCount).toBe(6);
      expect(zeroPendingHome.data.todayDue).toBe(2);
    }

    // Read failure MUST NEVER silently return 0!
    store.setReadFaultInjector((target) =>
      target === 'decisions' ? new Error('pg_connection_lost') : null,
    );
    await expect(
      service.getHome(owner, { day: '2026-12-30', tz: 'Asia/Shanghai' }),
    ).rejects.toThrow('pg_connection_lost');
    store.setReadFaultInjector(null);

    // Invalid day / tz rejected with 400 VALIDATION_ERROR.
    const badDay = await service.getHome(owner, {
      day: '2026-02-30',
      tz: 'Asia/Shanghai',
    });
    expect(badDay.ok).toBe(false);
    if (!badDay.ok) {
      expect(badDay.httpStatus).toBe(400);
      expect(badDay.error.code).toBe('VALIDATION_ERROR');
    }
    const badTz = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Invalid/Zone_Name',
    });
    expect(badTz.ok).toBe(false);
    if (!badTz.ok) {
      expect(badTz.httpStatus).toBe(400);
      expect(badTz.error.code).toBe('VALIDATION_ERROR');
    }

    // GET /home generates ZERO model calls.
    expect(host.executor.realModelCalls).toBe(0);
  });

  it('tracks task completion and undo on the exact same taskId while advancing revision each time', async () => {
    const { host, store, service, router } = createHomeTestContext();
    const owner = makeActor();
    const peer = makeActor({ actorId: 'actor-peer', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });
    seedBaselineHomeFixture(store, owner, peer);

    // Complete supplier-task-01 via route handler
    const match = router.match(
      'POST',
      '/api/plane1/ip01/wb30/tasks/supplier-task-01/completion',
    );
    expect(match).not.toBeNull();

    const completeRes = await match!.spec.handler({
      method: 'POST',
      pathname: '/api/plane1/ip01/wb30/tasks/supplier-task-01/completion',
      params: match!.params,
      query: {},
      body: {
        operationId: 'op-task-done-1',
        space: PROJECT_BUYCN,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: owner.policyEpoch,
        done: true,
      },
      actor: owner,
    });
    expect(completeRes.ok).toBe(true);
    if (!completeRes.ok) return;
    const completed = completeRes.data as {
      taskId: string;
      done: boolean;
      revision: string;
      receipt: { receiptId: string; serverVerified: true };
    };
    expect(completed.taskId).toBe('supplier-task-01');
    expect(completed.done).toBe(true);
    expect(completed.revision).toBe('rev-2');
    expect(completed.receipt.serverVerified).toBe(true);

    // Home todayDue drops from 2 -> 1
    const homeAfterDone = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(homeAfterDone.ok && homeAfterDone.data.todayDue).toBe(1);

    // Undo using the NEW revision (rev-2 -> rev-3) on the SAME taskId
    const undoRes = await service.setTaskCompletion(owner, {
      operationId: 'op-task-undo-2',
      space: PROJECT_BUYCN,
      expectedRevision: 'rev-2',
      expectedPolicyEpoch: owner.policyEpoch,
      taskId: 'supplier-task-01',
      done: false,
    });
    expect(undoRes.ok).toBe(true);
    if (undoRes.ok) {
      expect(undoRes.data.taskId).toBe('supplier-task-01');
      expect(undoRes.data.done).toBe(false);
      expect(undoRes.data.revision).toBe('rev-3');
    }

    // Home todayDue returns from 1 -> 2
    const homeAfterUndo = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(homeAfterUndo.ok && homeAfterUndo.data.todayDue).toBe(2);

    // Stale revision rejected with 409 REVISION_CONFLICT
    const staleRes = await service.setTaskCompletion(owner, {
      operationId: 'op-task-stale-3',
      space: PROJECT_BUYCN,
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      taskId: 'supplier-task-01',
      done: true,
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) {
      expect(staleRes.httpStatus).toBe(409);
      expect(staleRes.error.code).toBe('REVISION_CONFLICT');
      expect(staleRes.error.currentRevision).toBe('rev-3');
    }

    // Mismatched body taskId vs path :id rejected with 400
    const mismatchPathRes = await match!.spec.handler({
      method: 'POST',
      pathname: '/api/plane1/ip01/wb30/tasks/supplier-task-01/completion',
      params: match!.params,
      query: {},
      body: {
        operationId: 'op-task-bad-path',
        space: PROJECT_BUYCN,
        expectedRevision: 'rev-3',
        expectedPolicyEpoch: owner.policyEpoch,
        taskId: 'other-task-99',
        done: true,
      },
      actor: owner,
    });
    expect(mismatchPathRes.ok).toBe(false);
    if (!mismatchPathRes.ok) {
      expect(mismatchPathRes.httpStatus).toBe(400);
      expect(mismatchPathRes.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('strictly verifies decision original source bound to decisionVersion and rejects summaries, isolated sessionIds, and mismatched refs (closes F2)', async () => {
    const verifiedRef: Wb30Ref = Object.freeze({
      space: PROJECT_ORBIT,
      botId: 'bot-ops',
      conversationId: 'conv-trial-01',
      messageId: 'msg-orig-01',
      revision: 'mrev-1',
    });

    const threadMessages = new Map<string, { ref: Wb30Ref; authorId: string; text: string; createdAt: string }>([
      [
        'msg-orig-01',
        {
          ref: verifiedRef,
          authorId: 'bot-ops',
          text: '原始消息：20 家客户已报名，建议首批先安排 6 家。',
          createdAt: '2026-12-30T00:50:00.000Z',
        },
      ],
    ]);

    const threadReadPort: ThreadReadPort = {
      async getMessageByRef(_actor, ref) {
        const hit = threadMessages.get(ref.messageId);
        if (!hit) {
          return wb30Err('NOT_FOUND', 'Original message does not exist.');
        }
        return wb30Ok(
          Object.freeze({
            ref: hit.ref,
            role: 'assistant',
            authorId: hit.authorId,
            text: hit.text,
            createdAt: hit.createdAt,
            runId: 'run-1',
            requestId: 'req-1',
            attachmentIds: [],
            sourceLinkKey: 'link-1',
          }),
        );
      },
      async getMessagesByIds() {
        return wb30Ok([]);
      },
    };

    const { host, store, service, router } = createHomeTestContext({
      threadReadPort,
    });
    const owner = makeActor();
    const unauthorizedActor = makeActor({ actorId: 'actor-no-orbit' });
    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });
    host.grantActor(unauthorizedActor, { allowedProjectIds: ['proj-buycn'] });

    // Case 1: Server-verified source matching decisionVersion -> verified with live message text (distinct from summary!)
    store.seedDecision({
      tenantId: owner.tenantId,
      decisionId: 'dec-verified',
      botId: 'bot-ops',
      space: PROJECT_ORBIT,
      ownerActorId: owner.actorId,
      decisionVersion: 1,
      revision: 'dec-rev-1',
      policyEpoch: owner.policyEpoch,
      title: '试用名额决定',
      summary: '【这是摘要文本，绝不能冒充原话】',
      serverState: 'pending',
      unreadByActorIds: [],
      updatedAt: '2026-12-30T01:50:00.000Z',
    });
    store.seedDecisionSource({
      tenantId: owner.tenantId,
      decisionId: 'dec-verified',
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-30T01:50:00.000Z',
      originalSource: verifiedRef,
      authorId: 'bot-ops',
      createdAt: '2026-12-30T00:50:00.000Z',
      text: 'cached text',
    });

    const sourceMatch = router.match(
      'GET',
      '/api/plane1/ip01/wb30/decisions/dec-verified/source',
    );
    expect(sourceMatch).not.toBeNull();
    const verifiedRes = await sourceMatch!.spec.handler({
      method: 'GET',
      pathname: '/api/plane1/ip01/wb30/decisions/dec-verified/source',
      params: sourceMatch!.params,
      query: {},
      body: undefined,
      actor: owner,
    });
    expect(verifiedRes.ok).toBe(true);
    if (verifiedRes.ok) {
      expect(verifiedRes.data).toEqual({
        status: 'verified',
        decisionId: 'dec-verified',
        decisionVersion: 1,
        originalSource: verifiedRef,
        authorId: 'bot-ops',
        createdAt: '2026-12-30T00:50:00.000Z',
        text: '原始消息：20 家客户已报名，建议首批先安排 6 家。',
      });
    }

    // Case 2: Summary fallback MUST be rejected -> unavailable (never masquerades as original request)
    store.seedDecision({
      tenantId: owner.tenantId,
      decisionId: 'dec-summary-only',
      botId: 'bot-ops',
      space: PROJECT_ORBIT,
      ownerActorId: owner.actorId,
      decisionVersion: 1,
      revision: 'dec-rev-1',
      policyEpoch: owner.policyEpoch,
      title: '仅摘要决定',
      summary: '卡片摘要内容',
      serverState: 'pending',
      unreadByActorIds: [],
      updatedAt: '2026-12-30T01:51:00.000Z',
    });
    store.seedDecisionSource({
      tenantId: owner.tenantId,
      decisionId: 'dec-summary-only',
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-30T01:51:00.000Z',
      originalSource: verifiedRef,
      isSummaryFallback: true,
      authorId: 'bot-ops',
      createdAt: '2026-12-30T00:51:00.000Z',
      text: '卡片摘要内容',
    });
    const summaryRes = await service.getDecisionSource(
      owner,
      'dec-summary-only',
    );
    expect(summaryRes.ok).toBe(true);
    if (summaryRes.ok) {
      expect(summaryRes.data.status).toBe('unavailable');
    }

    // Case 3: Isolated sessionId without complete Wb30Ref MUST return unavailable
    store.seedDecision({
      tenantId: owner.tenantId,
      decisionId: 'dec-session-only',
      botId: 'bot-ops',
      space: PROJECT_ORBIT,
      ownerActorId: owner.actorId,
      decisionVersion: 1,
      revision: 'dec-rev-1',
      policyEpoch: owner.policyEpoch,
      title: '仅有孤立 sessionId',
      summary: '孤立 session 摘要',
      serverState: 'pending',
      unreadByActorIds: [],
      updatedAt: '2026-12-30T01:52:00.000Z',
    });
    store.seedDecisionSource({
      tenantId: owner.tenantId,
      decisionId: 'dec-session-only',
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-30T01:52:00.000Z',
      originalSource: null,
      isolatedSessionIdOnly: 'session-lonely-123',
      authorId: 'bot-ops',
      createdAt: '2026-12-30T00:52:00.000Z',
      text: '孤立 session 摘要',
    });
    const sessionOnlyRes = await service.getDecisionSource(
      owner,
      'dec-session-only',
    );
    expect(sessionOnlyRes.ok).toBe(true);
    if (sessionOnlyRes.ok) {
      expect(sessionOnlyRes.data.status).toBe('unavailable');
    }

    // Case 4: Decision version bumped to v2, source only verified for v1 -> unavailable
    store.seedDecision({
      tenantId: owner.tenantId,
      decisionId: 'dec-stale-ver',
      botId: 'bot-ops',
      space: PROJECT_ORBIT,
      ownerActorId: owner.actorId,
      decisionVersion: 2,
      revision: 'dec-rev-2',
      policyEpoch: owner.policyEpoch,
      title: '已升版决定',
      summary: 'v2 摘要',
      serverState: 'pending',
      unreadByActorIds: [],
      updatedAt: '2026-12-30T01:53:00.000Z',
    });
    store.seedDecisionSource({
      tenantId: owner.tenantId,
      decisionId: 'dec-stale-ver',
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-30T01:50:00.000Z',
      originalSource: verifiedRef,
      authorId: 'bot-ops',
      createdAt: '2026-12-30T00:50:00.000Z',
      text: 'v1 原话',
    });
    const staleVerRes = await service.getDecisionSource(owner, 'dec-stale-ver');
    expect(staleVerRes.ok).toBe(true);
    if (staleVerRes.ok) {
      expect(staleVerRes.data.status).toBe('unavailable');
    }

    // Case 5: Original source message deleted / missing in ThreadReadPort -> unavailable (never fallback)
    threadMessages.delete('msg-orig-01');
    const missingMsgRes = await service.getDecisionSource(owner, 'dec-verified');
    expect(missingMsgRes.ok).toBe(true);
    if (missingMsgRes.ok) {
      expect(missingMsgRes.data.status).toBe('unavailable');
      if (missingMsgRes.data.status === 'unavailable') {
        expect(missingMsgRes.data.reason).toBe('original_source_message_not_found');
      }
    }

    // Case 6: Unauthorized project actor blocked with 403 FORBIDDEN
    const forbiddenRes = await service.getDecisionSource(
      unauthorizedActor,
      'dec-verified',
    );
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.httpStatus).toBe(403);
      expect(forbiddenRes.error.code).toBe('FORBIDDEN');
    }
  });

  it('persists personal-scoped deferrals without mutating server decision state and auto-clears deferrals upon confirmation', async () => {
    const { host, store, service } = createHomeTestContext();
    const owner = makeActor({ actorId: 'actor-owner' });
    const peer = makeActor({ actorId: 'actor-peer', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });
    host.grantActor(peer, { allowedProjectIds: ['proj-orbit'] });
    seedBaselineHomeFixture(store, owner, peer);

    // Owner defers dec-trial-01 in personal projection
    const deferRes = await service.setDecisionDeferral(owner, {
      operationId: 'op-defer-personal-1',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-trial-01',
      deferred: true,
      until: '2026-12-30T09:00:00.000Z',
    });
    expect(deferRes.ok).toBe(true);
    if (deferRes.ok) {
      expect(deferRes.data.deferred).toBe(true);
      expect(deferRes.data.decisionStatePreserved).toBe(true);
      expect(deferRes.data.until).toBe('2026-12-30T09:00:00.000Z');
    }

    // Underlying server decision state MUST remain 'pending' and version 1!
    const rawDecision = await store.getDecision(owner.tenantId, 'dec-trial-01');
    expect(rawDecision?.serverState).toBe('pending');
    expect(rawDecision?.decisionVersion).toBe(1);
    expect(rawDecision?.recordedReceipt).toBeUndefined();

    // Owner's home sees dec-trial-01 as 'deferred'; peer's home STILL sees it as 'pending'!
    const ownerHome = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    const peerHome = await service.getHome(peer, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(ownerHome.ok && peerHome.ok).toBe(true);
    if (ownerHome.ok && peerHome.ok) {
      const ownerCard = ownerHome.data.decisions.find(
        (d) => d.decisionId === 'dec-trial-01',
      );
      const peerCard = peerHome.data.decisions.find(
        (d) => d.decisionId === 'dec-trial-01',
      );
      expect(ownerCard?.state).toBe('deferred');
      expect(ownerCard?.deferred).toBe(true);
      expect(ownerHome.data.pendingDecisions).toBe(1);
      expect(peerCard?.state).toBe('pending');
      expect(peerCard?.deferred).toBe(false);
    }

    // Double-click confirmation with same operationId records strictly 1 decision and auto-clears deferral projection!
    const submitCmd = {
      operationId: 'op-confirm-trial-01',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-trial-01',
      expectedDecisionVersion: 1,
      selectedOptionIds: ['six'],
    } as const;
    const [sub1, sub2] = await Promise.all([
      service.recordDecisionSubmission(owner, submitCmd),
      service.recordDecisionSubmission(owner, submitCmd),
    ]);
    expect(sub1.ok && sub2.ok).toBe(true);
    if (sub1.ok && sub2.ok) {
      expect(sub1.data.decisionVersion).toBe(2);
      expect(sub2.data.decisionVersion).toBe(2);
      expect(sub1.data.receipt.receiptId).toBe(sub2.data.receipt.receiptId);
      expect(sub1.data.clearedDeferralCount).toBe(1);
    }

    // Verify deferral projection was automatically cleared and decision is now resolved at version 2!
    const deferralAfterConfirm = await store.getDeferral(
      owner.tenantId,
      owner.actorId,
      'dec-trial-01',
    );
    expect(deferralAfterConfirm?.deferred).toBe(false);
    expect(deferralAfterConfirm?.clearedByResolutionAt).not.toBeNull();

    const homeAfterConfirm = await service.getHome(owner, {
      day: '2026-12-30',
      tz: 'Asia/Shanghai',
    });
    expect(homeAfterConfirm.ok).toBe(true);
    if (homeAfterConfirm.ok) {
      const card = homeAfterConfirm.data.decisions.find(
        (d) => d.decisionId === 'dec-trial-01',
      );
      expect(card?.state).toBe('resolved');
      expect(card?.deferred).toBe(false);
      expect(card?.decisionVersion).toBe(2);
    }
  });

  it('reconciles 409 decision operations safely: committed shows verified receipt, terminal rejected unlocks only if still answerable & same version, bare 409/unknown stays locked', async () => {
    const { host, store, service, router } = createHomeTestContext();
    const owner = makeActor({ actorId: 'actor-owner' });
    const peer = makeActor({ actorId: 'actor-peer', role: 'member' });
    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });
    host.grantActor(peer, { allowedProjectIds: ['proj-orbit'] });
    seedBaselineHomeFixture(store, owner, peer);

    // 1. Bare 409 / unknown operationId -> MUST keep locked (status: 'unknown', keepLocked: true)!
    const unknownRes = await service.reconcileDecisionOperation(owner, {
      decisionId: 'dec-trial-01',
      operationId: 'op-lost-in-flight-unknown',
      expectedDecisionVersion: 1,
      expectedSelectedOptionIds: ['six'],
    });
    expect(unknownRes.ok).toBe(true);
    if (unknownRes.ok) {
      expect(unknownRes.data.status).toBe('unknown');
      if (unknownRes.data.status === 'unknown') {
        expect(unknownRes.data.keepLocked).toBe(true);
      }
    }

    // 2. Operation still pending in wb30_operations -> MUST keep locked!
    const pendingHash = hashCanonicalPayload({ pending: true });
    await host.operationStore.tryBegin({
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      operationId: 'op-still-pending-1',
      action: 'wb30.home.decision.submit',
      space: PROJECT_ORBIT,
      payloadSha256: pendingHash,
      createdAt: host.clock.nowIso(),
      updatedAt: host.clock.nowIso(),
    });
    const pendingRes = await service.reconcileDecisionOperation(owner, {
      decisionId: 'dec-trial-01',
      operationId: 'op-still-pending-1',
      expectedDecisionVersion: 1,
      expectedSelectedOptionIds: ['six'],
    });
    expect(pendingRes.ok).toBe(true);
    if (pendingRes.ok) {
      expect(pendingRes.data.status).toBe('pending');
      if (pendingRes.data.status === 'pending') {
        expect(pendingRes.data.keepLocked).toBe(true);
      }
    }

    // 3. Bare 409 DECISION_RECEIPT_UNVERIFIED stored in op store MUST STILL NOT unlock!
    await host.operationStore.tryBegin({
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      operationId: 'op-bare-409-unverified',
      action: 'wb30.home.decision.submit',
      space: PROJECT_ORBIT,
      payloadSha256: pendingHash,
      createdAt: host.clock.nowIso(),
      updatedAt: host.clock.nowIso(),
    });
    await host.operationStore.markRejected(
      {
        tenantId: owner.tenantId,
        actorId: owner.actorId,
        operationId: 'op-bare-409-unverified',
      },
      {
        errorCode: 'DECISION_RECEIPT_UNVERIFIED',
        httpStatus: 409,
        errorMessage: '原决定回执待核。',
        retryable: true,
        resourceId: 'dec-trial-01',
        revision: 'dec-rev-1',
        updatedAt: host.clock.nowIso(),
      },
    );
    store.seedOperationBinding({
      tenantId: owner.tenantId,
      actorId: owner.actorId,
      operationId: 'op-bare-409-unverified',
      decisionId: 'dec-trial-01',
      submittedDecisionVersion: 1,
      selectedOptionIds: ['six'],
      createdAt: host.clock.nowIso(),
    });
    const bare409Res = await service.reconcileDecisionOperation(owner, {
      decisionId: 'dec-trial-01',
      operationId: 'op-bare-409-unverified',
      expectedDecisionVersion: 1,
      expectedSelectedOptionIds: ['six'],
    });
    expect(bare409Res.ok).toBe(true);
    if (bare409Res.ok) {
      expect(bare409Res.data.status).toBe('unknown');
      if (bare409Res.data.status === 'unknown') {
        expect(bare409Res.data.keepLocked).toBe(true);
      }
    }

    // 4. Explicit terminal rejected + card still answerable & same version -> canResetChallengeAndReconfirm === true!
    const terminalRejectSubmit = await service.recordDecisionSubmission(owner, {
      operationId: 'op-terminal-reject-1',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-1',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-trial-01',
      expectedDecisionVersion: 1,
      selectedOptionIds: ['six'],
      rejectWithError: {
        code: 'VALIDATION_ERROR',
        message: '二段确认挑战已过期，服务端未受理。',
        retryable: true,
      },
    });
    expect(terminalRejectSubmit.ok).toBe(false);

    const reconcileRoute = router.match(
      'GET',
      '/api/plane1/ip01/wb30/decisions/dec-trial-01/operations/op-terminal-reject-1',
    );
    expect(reconcileRoute).not.toBeNull();
    const rejectedReconcile = await reconcileRoute!.spec.handler({
      method: 'GET',
      pathname:
        '/api/plane1/ip01/wb30/decisions/dec-trial-01/operations/op-terminal-reject-1',
      params: reconcileRoute!.params,
      query: { expectedVersion: '1', selectedOptionIds: 'six' },
      body: undefined,
      actor: owner,
    });
    expect(rejectedReconcile.ok).toBe(true);
    if (rejectedReconcile.ok) {
      expect(rejectedReconcile.data).toMatchObject({
        status: 'rejected',
        operationId: 'op-terminal-reject-1',
        decisionId: 'dec-trial-01',
        decisionVersion: 1,
        currentDecisionVersion: 1,
        decisionStillAnswerable: true,
        versionChanged: false,
        canResetChallengeAndReconfirm: true,
      });
    }

    // 5. Binding mismatch (wrong selectedOptionIds or different actor) MUST NOT unlock!
    const wrongOptionReconcile = await service.reconcileDecisionOperation(owner, {
      decisionId: 'dec-trial-01',
      operationId: 'op-terminal-reject-1',
      expectedDecisionVersion: 1,
      expectedSelectedOptionIds: ['pause'],
    });
    expect(wrongOptionReconcile.ok).toBe(true);
    if (wrongOptionReconcile.ok) {
      expect(wrongOptionReconcile.data.status).toBe('unknown');
      if (wrongOptionReconcile.data.status === 'unknown') {
        expect(wrongOptionReconcile.data.keepLocked).toBe(true);
      }
    }
    const crossActorReconcile = await service.reconcileDecisionOperation(peer, {
      decisionId: 'dec-trial-01',
      operationId: 'op-terminal-reject-1',
      expectedDecisionVersion: 1,
      expectedSelectedOptionIds: ['six'],
    });
    expect(crossActorReconcile.ok).toBe(true);
    if (crossActorReconcile.ok) {
      expect(crossActorReconcile.data.status).toBe('unknown');
    }

    // 6. Terminal rejected when original card version advanced (v1 -> v2) -> versionChanged=true, canResetChallengeAndReconfirm=false!
    const currentDec = await store.getDecision(owner.tenantId, 'dec-trial-01');
    store.seedDecision({
      ...currentDec!,
      decisionVersion: 2,
      revision: 'dec-rev-2',
    });
    const versionChangedReconcile = await service.reconcileDecisionOperation(
      owner,
      {
        decisionId: 'dec-trial-01',
        operationId: 'op-terminal-reject-1',
        expectedDecisionVersion: 1,
        expectedSelectedOptionIds: ['six'],
      },
    );
    expect(versionChangedReconcile.ok).toBe(true);
    if (versionChangedReconcile.ok) {
      expect(versionChangedReconcile.data).toMatchObject({
        status: 'rejected',
        decisionVersion: 1,
        currentDecisionVersion: 2,
        decisionStillAnswerable: true,
        versionChanged: true,
        canResetChallengeAndReconfirm: false,
      });
    }

    // 7. Committed terminal + restart snapshot readback -> returns verified committed receipt!
    const committedSubmit = await service.recordDecisionSubmission(owner, {
      operationId: 'op-commit-v2',
      space: PROJECT_ORBIT,
      expectedRevision: 'dec-rev-2',
      expectedPolicyEpoch: owner.policyEpoch,
      decisionId: 'dec-trial-01',
      expectedDecisionVersion: 2,
      selectedOptionIds: ['six'],
    });
    expect(committedSubmit.ok).toBe(true);

    const restarted = createHomeTestContext({
      snapshot: host.serializeSnapshot(),
    });
    const committedReconcile =
      await restarted.service.reconcileDecisionOperation(owner, {
        decisionId: 'dec-trial-01',
        operationId: 'op-commit-v2',
        expectedDecisionVersion: 2,
        expectedSelectedOptionIds: ['six'],
      });
    expect(committedReconcile.ok).toBe(true);
    if (committedReconcile.ok && committedSubmit.ok) {
      expect(committedReconcile.data).toEqual({
        status: 'committed',
        operationId: 'op-commit-v2',
        decisionId: 'dec-trial-01',
        decisionVersion: 3,
        selectedOptionIds: ['six'],
        receipt: committedSubmit.data.receipt,
      });
    }

    // 8. Revoked actor cannot reconcile -> 403 ACTOR_REVOKED
    restarted.host.revokeActor(owner.tenantId, owner.actorId);
    const revokedReconcile =
      await restarted.service.reconcileDecisionOperation(owner, {
        decisionId: 'dec-trial-01',
        operationId: 'op-commit-v2',
        expectedDecisionVersion: 2,
        expectedSelectedOptionIds: ['six'],
      });
    expect(revokedReconcile.ok).toBe(false);
    if (!revokedReconcile.ok) {
      expect(revokedReconcile.httpStatus).toBe(403);
      expect(revokedReconcile.error.code).toBe('ACTOR_REVOKED');
    }
  });

  it('rejects prototype-polluted payloads and route collisions across all HOME endpoints', async () => {
    const { host, service, router } = createHomeTestContext();
    const owner = makeActor();
    host.grantActor(owner, { allowedProjectIds: ['proj-orbit', 'proj-buycn'] });

    const pollutedQuery = JSON.parse('{"day":"2026-12-30","__proto__":{"x":1}}');
    const badHome = await service.getHome(owner, pollutedQuery);
    expect(badHome.ok).toBe(false);
    if (!badHome.ok) {
      expect(badHome.httpStatus).toBe(400);
      expect(badHome.error.code).toBe('VALIDATION_ERROR');
    }

    const pollutedTask = JSON.parse(
      '{"operationId":"op-1","space":{"kind":"personal"},"expectedRevision":"rev-1","expectedPolicyEpoch":7,"taskId":"t1","done":true,"constructor":{"evil":1}}',
    );
    const badTask = await service.setTaskCompletion(owner, pollutedTask);
    expect(badTask.ok).toBe(false);
    if (!badTask.ok) {
      expect(badTask.httpStatus).toBe(400);
      expect(badTask.error.code).toBe('VALIDATION_ERROR');
    }

    // Duplicate registration of HOME routes collides safely
    expect(() => registerHomeRoutes(router, service)).toThrow(/collision/);
    expect(router.list()).toHaveLength(5);
  });

  it('audits home/schema.sql as strictly append-only DDL and enforces zero features/** or app/** imports', () => {
    const sqlPath = path.join(HOME_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_tasks\b/i);
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_decision_deferrals\b/i,
    );
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_decision_sources\b/i,
    );
    expect(strippedSql).toMatch(
      /CREATE TABLE IF NOT EXISTS wb30_brief_snapshots\b/i,
    );
    expect(strippedSql).toMatch(/CREATE INDEX IF NOT EXISTS\b/i);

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

    // Commercial build isolation: zero imports from features/** or app/**
    const srcFiles = fs
      .readdirSync(HOME_SRC_DIR)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'));
    expect(srcFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of srcFiles) {
      const content = fs.readFileSync(path.join(HOME_SRC_DIR, file), 'utf8');
      expect(content).not.toMatch(
        /from\s+['"][^'"]*(?:^|\/)(?:features|app)(?:\/|$)/,
      );
      expect(content).not.toMatch(/@features\//);
    }
  });
});
