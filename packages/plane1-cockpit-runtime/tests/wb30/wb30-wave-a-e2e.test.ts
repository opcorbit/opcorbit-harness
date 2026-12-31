/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-IA End-to-End HTTP Integration Suite (Wave A1-A4).
 *
 * Verifies real loopback HTTP server route mounting + typed HttpCockpitAdapter:
 * 1. Codex golden acceptance scenario:
 *    Existing conversation A -> create isolated conversation B -> simulate dropped HTTP response
 *    -> reconcile via GET /operations/:id -> read back B -> A messages & revision untouched,
 *    strictly 1 run created, realModelCalls === 0.
 * 2. F1 / F5 / F6 + C04 observable stopping state machine (`stopping -> stopped` with persistent
 *    `stopReceiptId` and confirmed 137 tokens usage; GET polling never increments runCount).
 * 3. F2 / A2 Home projection (independent 6/2/2 counts, real brief updatedAt), task OCC completion/undo,
 *    verified vs summary-unavailable decision source, personal deferral, and 409 terminal reconciliation
 *    preserving distinct 409 error codes (REVISION_CONFLICT vs IDEMPOTENCY_PAYLOAD_MISMATCH).
 * 4. F3 / A3 Evidence explicit target enforcement (no fallback to latest message), attachment selection,
 *    C13 context trimming (2:21 -> 2:4 delivered to OfflineExecutor), private bookmarks, artifacts,
 *    and C05 partial-retry plan batch (`attemptCount: [1, 2]`, stable workItemId, 0 execution starts).
 * 5. F4 / A4 Directory lifecycle/runtime/capabilities separation, preview/create/copy (0 copied secrets),
 *    and atomic pause -> blocks new runs -> resume re-authorization.
 * 6. Security boundaries: server-derived Wb30ActorContext (ignores body spoofing), cross-tenant 403/404,
 *    read-only role 403 READ_ONLY_ROLE, revoked actor 403 ACTOR_REVOKED, 401 unauthenticated,
 *    append-only migrations.sql audit, and #14/#16 legacy route compatibility.
 */

import fs from 'node:fs';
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
  type WorkItemCreatorPort,
} from '../../src/wb30/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_SQL_PATH = path.resolve(__dirname, '../../src/wb30/migrations.sql');

const PROJECT_ID = 'proj_buycn';
const PROJECT_SPACE = Object.freeze({ kind: 'project' as const, projectId: PROJECT_ID });
const PERSONAL_SPACE = Object.freeze({ kind: 'personal' as const });

const TENANT_ID = 'tenant_wb30_e2e';
const OWNER_ACTOR_ID = 'actor_owner';
const READONLY_ACTOR_ID = 'actor_readonly';
const OTHER_TENANT_ACTOR_ID = 'actor_foreign';
const OTHER_PROJECT_ACTOR_ID = 'actor_outsider';

const OWNER_SESSION_CRED = 'session-owner-1';
const READONLY_SESSION_CRED = 'session-readonly-2';
const FOREIGN_SESSION_CRED = 'session-foreign-3';
const OUTSIDER_SESSION_CRED = 'session-outsider-4';

const READONLY_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: READONLY_ACTOR_ID,
  role: 'readonly',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const FOREIGN_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: 'tenant_other_999',
  actorId: OTHER_TENANT_ACTOR_ID,
  role: 'owner',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const OUTSIDER_ACTOR: Wb30ActorContext = Object.freeze({
  tenantId: TENANT_ID,
  actorId: OTHER_PROJECT_ACTOR_ID,
  role: 'owner',
  deploymentId: 'plane1-local',
  bootGeneration: 1,
  policyEpoch: 1,
  controlEpoch: 1,
});

const serversToClose: Plane1RuntimeServer[] = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop();
    if (srv) {
      await srv.stop();
    }
  }
});

async function startWb30TestServer(options?: {
  workItemCreator?: WorkItemCreatorPort;
}) {
  const runtime: Wb30Runtime = createWb30Runtime({
    initialIso: '2026-12-31T02:00:00.000Z',
    timezone: 'Asia/Shanghai',
    workItemCreator: options?.workItemCreator,
  });

  const ownerActor: Wb30ActorContext = {
    tenantId: TENANT_ID,
    actorId: OWNER_ACTOR_ID,
    role: 'owner',
    deploymentId: 'plane1-local',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
  };

  runtime.host.grantActor(ownerActor, { allowedProjectIds: [PROJECT_ID] });
  runtime.directoryStore.seedBot({
    botId: 'bot_cos',
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    space: PROJECT_SPACE,
    allowedSpaces: [PROJECT_SPACE, PERSONAL_SPACE],
    name: '幕僚长',
    responsibility: '统筹进度与决定',
    systemPrompt: '你是幕僚长。',
    outputFormat: '结构化摘要',
    lifecycle: 'active',
    runtime: 'idle',
    policyEpoch: 1,
    defaultModelId: 'gemini-4-neon',
    sourceMode: 'seeded',
    credentials: ['secret_should_never_copy'],
    activeDelegations: ['del_active_001'],
    grantIds: ['grant_001'],
    createdByActorId: OWNER_ACTOR_ID,
  });
  runtime.directoryStore.seedBot({
    botId: 'bot_offline',
    tenantId: TENANT_ID,
    ownerActorId: OWNER_ACTOR_ID,
    space: PROJECT_SPACE,
    allowedSpaces: [PROJECT_SPACE],
    name: '离线研究助手',
    responsibility: '已启用但运行离线',
    lifecycle: 'active',
    runtime: 'offline',
    policyEpoch: 1,
    defaultModelId: 'gemini-4-neon',
    sourceMode: 'seeded',
    createdByActorId: OWNER_ACTOR_ID,
  });

  const server = new Plane1RuntimeServer({
    host: '127.0.0.1',
    port: 0,
    tenantId: TENANT_ID,
    defaultActorId: OWNER_ACTOR_ID,
    sessionToken: OWNER_SESSION_CRED,
    enableWb30: true,
    wb30: runtime,
    wb30ProjectId: PROJECT_ID,
    wb30ActorTokens: {
      [READONLY_SESSION_CRED]: { actor: READONLY_ACTOR, allowedProjectIds: [PROJECT_ID] },
      [FOREIGN_SESSION_CRED]: { actor: FOREIGN_ACTOR, allowedProjectIds: ['proj_foreign'] },
      [OUTSIDER_SESSION_CRED]: { actor: OUTSIDER_ACTOR, allowedProjectIds: ['proj_other'] },
    },
  });
  serversToClose.push(server);
  const addr = await server.start();

  const makeAdapter = (token: string, fetchImpl?: typeof fetch) =>
    new HttpCockpitAdapter({
      baseUrl: addr.url,
      sessionToken: token,
      fetchImpl,
    });

  return {
    server,
    addr,
    runtime,
    ownerActor,
    ownerAdapter: makeAdapter(OWNER_SESSION_CRED),
    readonlyAdapter: makeAdapter(READONLY_SESSION_CRED),
    foreignAdapter: makeAdapter(FOREIGN_SESSION_CRED),
    outsiderAdapter: makeAdapter(OUTSIDER_SESSION_CRED),
    makeAdapter,
  };
}

describe('OOH-WB1230-BE-IA · Wave A1-A4 End-to-End HTTP Integration', () => {
  it('verifies acyclic assembly order A4->A1->A3->A2->B1->B2->B3->B4, 47 collision-free routes, append-only migrations.sql, and legacy #14/#16 compatibility', async () => {
    const { addr, runtime } = await startWb30TestServer();

    expect(runtime.assemblyOrder).toEqual([
      'directory',
      'thread',
      'evidence',
      'home',
      'role',
      'access',
      'model',
      'knowledge',
    ]);
    expect(WB30_ASSEMBLY_ORDER).toEqual([
      'directory',
      'thread',
      'evidence',
      'home',
      'role',
      'access',
      'model',
      'knowledge',
    ]);
    const routes = runtime.listRoutes();
    // 1 core + 8 directory + 6 thread + 12 evidence + 5 home + 3 role + 3 access + 3 model + 6 knowledge = 47 routes
    expect(routes).toHaveLength(47);
    expect(routes.some((r) => r.method === 'GET' && r.pattern === '/api/plane1/ip01/wb30/operations/:id')).toBe(true);

    // Static DDL audit on combined migrations.sql
    const sqlText = fs.readFileSync(MIGRATIONS_SQL_PATH, 'utf8');
    const sqlNoComments = sqlText.replace(/--[^\n]*/g, '');
    expect(sqlNoComments).not.toMatch(/\b(DROP|ALTER|TRUNCATE|DELETE)\b/i);
    const createdTables = [...sqlNoComments.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi)].map(
      (m) => m[1],
    );
    expect(createdTables).toHaveLength(33);
    expect(new Set(createdTables).size).toBe(33);

    // Legacy /api/plane1/health and /api/plane1/bots stay 100% intact
    const healthRes = await fetch(`${addr.url}/api/plane1/health`, {
      headers: { 'x-opcorbit-session-token': OWNER_SESSION_CRED },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; plane: string; packagesWired: string[] };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.plane).toBe('plane1');
    expect(healthJson.packagesWired.length).toBeGreaterThan(0);

    const botsRes = await fetch(`${addr.url}/api/plane1/bots`, {
      headers: { 'x-opcorbit-session-token': OWNER_SESSION_CRED },
    });
    expect(botsRes.status).toBe(200);
    const botsJson = (await botsRes.json()) as { ok: boolean; bots: unknown[] };
    expect(botsJson.ok).toBe(true);
    expect(botsJson.bots.length).toBeGreaterThanOrEqual(5);
  });

  it('CODEX GOLDEN SCENARIO: existing A -> create isolated B -> dropped response -> GET /operations/:id recovers B -> A unchanged, 1 run, 0 real LLM calls', async () => {
    const { addr, runtime, ownerAdapter, makeAdapter } = await startWb30TestServer();

    // 1. Create existing conversation A
    const createA = await ownerAdapter.wb30.createConversation({
      operationId: 'op_create_conv_a',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_a',
      firstMessage: {
        text: '会话 A 的既有消息，绝不能被新会话草稿污染。',
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(createA.ok).toBe(true);
    if (!createA.ok) throw new Error('expected A created');
    const convAId = createA.data.conversationId;
    const convABefore = await ownerAdapter.wb30.getConversation(convAId, {
      spaceKind: 'project',
      projectId: PROJECT_ID,
      botId: 'bot_cos',
    });
    expect(convABefore.ok).toBe(true);
    if (!convABefore.ok) throw new Error('expected convA read');
    const runCountBeforeB = runtime.thread.getRunCount(TENANT_ID);

    // 2. Simulate dropped HTTP response AFTER server commits isolated conversation B
    let droppedOnce = false;
    const dropAfterServerCommitFetch: typeof fetch = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!droppedOnce && init?.method === 'POST' && url.endsWith('/api/plane1/ip01/wb30/conversations')) {
        droppedOnce = true;
        // Consume body so server finishes cleanly, then simulate client-side TCP drop before caller receives receipt
        await response.text();
        throw new TypeError('Simulated socket hang up after server commit');
      }
      return response;
    };

    const flakyAdapter = makeAdapter(OWNER_SESSION_CRED, dropAfterServerCommitFetch);
    const opB = 'op_create_conv_b_dropped';
    const payloadB = {
      operationId: opB,
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_b',
      firstMessage: {
        text: '这是全新独立会话 B 的首条消息。',
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    } as const;

    const failedClientCall = await flakyAdapter.wb30.createConversation(payloadB);
    expect(droppedOnce).toBe(true);
    expect(failedClientCall.ok).toBe(false);
    if (!failedClientCall.ok) {
      expect(failedClientCall.code).toBe('NETWORK_ERROR');
      expect(failedClientCall.status).toBe(0);
    }

    // 3. Reconcile via GET /api/plane1/ip01/wb30/operations/:id using original operationId
    const opLookup = await ownerAdapter.wb30.getOperation(opB);
    expect(opLookup.ok).toBe(true);
    if (!opLookup.ok) throw new Error('expected operation lookup');
    expect(opLookup.data.state).toBe('committed');
    if (opLookup.data.state !== 'committed') throw new Error('expected committed');
    expect(opLookup.data.receipt.serverVerified).toBe(true);
    const convBId = opLookup.data.resourceId;
    expect(convBId).not.toBe(convAId);

    // 4. Read back B and verify its content and honest F6 execution channel
    const convBRead = await ownerAdapter.wb30.getConversation(convBId, {
      spaceKind: 'project',
      projectId: PROJECT_ID,
      botId: 'bot_cos',
    });
    expect(convBRead.ok).toBe(true);
    if (!convBRead.ok) throw new Error('expected convB read');
    expect(convBRead.data.messages).toHaveLength(1);
    expect(convBRead.data.messages[0]?.text).toBe('这是全新独立会话 B 的首条消息。');
    const runBId = convBRead.data.messages[0]?.runId;
    expect(runBId).toBeTruthy();

    // 5. Same-key replay returns exact same B (HTTP 200 replayed) without creating a second run
    const replayB = await ownerAdapter.wb30.createConversation(payloadB);
    expect(replayB.ok).toBe(true);
    if (!replayB.ok) throw new Error('expected replay ok');
    expect(replayB.status).toBe(200);
    expect(replayB.replayed).toBe(true);
    expect(replayB.data.conversationId).toBe(convBId);
    expect(replayB.data.runId).toBe(runBId);
    expect(replayB.data.configuredModelId).toBe('gemini-4-neon');
    expect(replayB.data.actualExecutionChannel).toBe('offline-stub');
    expect(replayB.data.actualModelVersion).toBe('offline-stub-v1');

    // 6. Same-key altered payload returns distinct 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchB = await ownerAdapter.wb30.createConversation({
      ...payloadB,
      firstMessage: {
        ...payloadB.firstMessage,
        text: '被篡改的载荷内容',
      },
    });
    expect(mismatchB.ok).toBe(false);
    if (!mismatchB.ok) {
      expect(mismatchB.status).toBe(409);
      expect(mismatchB.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // 7. Verify conversation A is 100% unchanged and strictly 1 run was created for B
    const convAAfter = await ownerAdapter.wb30.getConversation(convAId, {
      spaceKind: 'project',
      projectId: PROJECT_ID,
      botId: 'bot_cos',
    });
    expect(convAAfter.ok).toBe(true);
    if (!convAAfter.ok) throw new Error('expected convA after');
    expect(convAAfter.data.revision).toBe(convABefore.data.revision);
    expect(convAAfter.data.messages).toEqual(convABefore.data.messages);
    expect(runtime.thread.getRunCount(TENANT_ID) - runCountBeforeB).toBe(1);
    expect(runtime.host.executor.realModelCalls).toBe(0);

    // 8. C04 stop persistence: polling GET /runs/:id does not increment runCount; stop yields stopping(null) -> stopped(stopReceiptId + 137 tokens)
    const runPoll1 = await ownerAdapter.wb30.getRun(runBId!);
    expect(runPoll1.ok).toBe(true);
    if (!runPoll1.ok) throw new Error('expected run poll');
    expect(runPoll1.data.state).toBe('running');
    expect(runPoll1.data.stopReceiptId).toBeNull();
    expect(runtime.thread.getRunCount(TENANT_ID) - runCountBeforeB).toBe(1);

    const stopIntent = await ownerAdapter.wb30.stopRun(runBId!, {
      operationId: 'op_stop_run_b',
      space: PROJECT_SPACE,
      expectedRevision: runPoll1.data.revision,
      expectedPolicyEpoch: 1,
      runId: runBId!,
      reason: 'user_cancelled_e2e',
    });
    expect(stopIntent.ok).toBe(true);
    if (!stopIntent.ok) throw new Error('expected stop intent');
    expect(stopIntent.data.state).toBe('stopping');
    expect(stopIntent.data.stopReceiptId).toBeNull();

    runtime.host.executor.completeStop(runBId!, { inputTokens: 89, outputTokens: 48 });
    const runAfterStop = await ownerAdapter.wb30.getRun(runBId!);
    expect(runAfterStop.ok).toBe(true);
    if (!runAfterStop.ok) throw new Error('expected stopped run');
    expect(runAfterStop.data.state).toBe('stopped');
    expect(runAfterStop.data.stopReceiptId).toBeTruthy();
    expect(runAfterStop.data.usage.state).toBe('confirmed');
    if (runAfterStop.data.usage.state === 'confirmed') {
      expect(runAfterStop.data.usage.totalTokens).toBe(137);
    }

    // Also verify unknown operation lookup returns state: 'unknown'
    const unknownOp = await ownerAdapter.wb30.getOperation('op_never_submitted_999');
    expect(unknownOp.ok).toBe(true);
    if (unknownOp.ok) {
      expect(unknownOp.data.state).toBe('unknown');
    }
    expect(addr.url).toContain('127.0.0.1');
  });

  it('closes F2 & A2 over HTTP: independent 6/2/2 home counts, task OCC undo, verified vs summary decision source, personal deferral, and 409 terminal reconciliation', async () => {
    const { runtime, ownerActor, ownerAdapter, outsiderAdapter } = await startWb30TestServer();

    // Create a real conversation message to serve as verified original source
    const conv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_home_src_conv',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_home_src',
      firstMessage: {
        text: '请确认供应商合同附件第 3 条付款节点。',
        attachmentIds: [],
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) throw new Error('expected conv');

    const convRead = await ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: PROJECT_ID,
      botId: 'bot_cos',
    });
    expect(convRead.ok).toBe(true);
    if (!convRead.ok) throw new Error('expected convRead');
    const verifiedRef = convRead.data.messages[0]!.ref;

    // Seed Home brief, tasks (2 due today), decisions (2 pending), and unread updates (6 total unread)
    runtime.homeStore.seedBrief({
      tenantId: TENANT_ID,
      reportId: 'brief_2026_12_31',
      revision: 'brev-1',
      space: PROJECT_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      day: '2026-12-31',
      tz: 'Asia/Shanghai',
      title: '12 月 31 日晨报',
      authorId: 'bot_cos',
      updatedAt: '2026-12-31T01:30:00.000Z',
      createdAt: '2026-12-31T01:30:00.000Z',
    });
    runtime.homeStore.seedTask({
      tenantId: TENANT_ID,
      taskId: 'task_supplier_1',
      space: PROJECT_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      title: '复核供应商合同',
      dueDay: '2026-12-31',
      dueTime: '15:00',
      done: false,
      version: 1,
      revision: 'rev-1',
      createdAt: '2026-12-31T01:00:00.000Z',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });
    runtime.homeStore.seedTask({
      tenantId: TENANT_ID,
      taskId: 'task_supplier_2',
      space: PROJECT_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      title: '核对预算清单',
      dueDay: '2026-12-31',
      done: false,
      version: 1,
      revision: 'rev-1',
      createdAt: '2026-12-31T01:00:00.000Z',
      updatedAt: '2026-12-31T01:00:00.000Z',
    });
    runtime.homeStore.seedDecision({
      tenantId: TENANT_ID,
      decisionId: 'dec_verified_01',
      botId: 'bot_cos',
      space: PROJECT_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      decisionVersion: 1,
      revision: 'drev-1',
      policyEpoch: 1,
      title: '确认供应商付款节点',
      summary: '摘要：建议按里程碑付款。',
      serverState: 'pending',
      unreadByActorIds: [OWNER_ACTOR_ID],
      dueDay: '2026-12-31',
      updatedAt: '2026-12-31T01:10:00.000Z',
    });
    runtime.homeStore.seedDecisionSource({
      tenantId: TENANT_ID,
      decisionId: 'dec_verified_01',
      decisionVersion: 1,
      verified: true,
      verifiedAt: '2026-12-31T01:10:00.000Z',
      originalSource: verifiedRef,
      authorId: OWNER_ACTOR_ID,
      createdAt: convRead.data.messages[0]!.createdAt,
      text: '请确认供应商合同附件第 3 条付款节点。',
    });
    runtime.homeStore.seedDecision({
      tenantId: TENANT_ID,
      decisionId: 'dec_summary_only_02',
      botId: 'bot_cos',
      space: PROJECT_SPACE,
      ownerActorId: OWNER_ACTOR_ID,
      decisionVersion: 1,
      revision: 'drev-1',
      policyEpoch: 1,
      title: '缺少原话的摘要决定',
      summary: '这是一条摘要，不是原始请求。',
      serverState: 'pending',
      unreadByActorIds: [OWNER_ACTOR_ID],
      updatedAt: '2026-12-31T01:12:00.000Z',
    });
    runtime.homeStore.seedDecisionSource({
      tenantId: TENANT_ID,
      decisionId: 'dec_summary_only_02',
      decisionVersion: 1,
      verified: false,
      verifiedAt: null,
      isSummaryFallback: true,
      originalSource: null,
      authorId: 'bot_cos',
      createdAt: '2026-12-31T01:12:00.000Z',
      text: '这是一条摘要，不是原始请求。',
    });
    for (let i = 1; i <= 4; i += 1) {
      runtime.homeStore.seedUnreadUpdate({
        tenantId: TENANT_ID,
        updateId: `upd_${i}`,
        space: PROJECT_SPACE,
        ownerActorId: OWNER_ACTOR_ID,
        title: `动态 ${i}`,
        unreadByActorIds: [OWNER_ACTOR_ID],
        updatedAt: '2026-12-31T01:20:00.000Z',
      });
    }

    // 1. GET /home independent counts (6 unread, 2 pendingDecisions, 2 todayDue) + real brief updatedAt
    const homeRes = await ownerAdapter.wb30.getHome({ day: '2026-12-31', tz: 'Asia/Shanghai' });
    expect(homeRes.ok).toBe(true);
    if (!homeRes.ok) throw new Error('expected home');
    expect(homeRes.data.unreadCount).toBe(6);
    expect(homeRes.data.pendingDecisions).toBe(2);
    expect(homeRes.data.todayDue).toBe(2);
    expect(homeRes.data.brief?.updatedAt).toBe('2026-12-31T01:30:00.000Z');

    // 2. Task completion + undo advances revision; stale revision returns distinct 409 REVISION_CONFLICT
    const completeRes = await ownerAdapter.wb30.setTaskCompletion('task_supplier_1', {
      operationId: 'op_task_done_1',
      space: PROJECT_SPACE,
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: 1,
      taskId: 'task_supplier_1',
      done: true,
    });
    expect(completeRes.ok).toBe(true);
    if (!completeRes.ok) throw new Error('expected task done');
    expect(completeRes.data.revision).toBe('rev-2');

    const staleTaskRes = await ownerAdapter.wb30.setTaskCompletion('task_supplier_1', {
      operationId: 'op_task_stale_1',
      space: PROJECT_SPACE,
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: 1,
      taskId: 'task_supplier_1',
      done: false,
    });
    expect(staleTaskRes.ok).toBe(false);
    if (!staleTaskRes.ok) {
      expect(staleTaskRes.status).toBe(409);
      expect(staleTaskRes.code).toBe('REVISION_CONFLICT');
    }

    const undoRes = await ownerAdapter.wb30.setTaskCompletion('task_supplier_1', {
      operationId: 'op_task_undo_1',
      space: PROJECT_SPACE,
      expectedRevision: 'rev-2',
      expectedPolicyEpoch: 1,
      taskId: 'task_supplier_1',
      done: false,
    });
    expect(undoRes.ok).toBe(true);
    if (undoRes.ok) {
      expect(undoRes.data.revision).toBe('rev-3');
      expect(undoRes.data.done).toBe(false);
    }

    // 3. F2: Verified decision source vs summary-only unavailable
    const verifiedSource = await ownerAdapter.wb30.getDecisionSource('dec_verified_01');
    expect(verifiedSource.ok).toBe(true);
    if (verifiedSource.ok) {
      expect(verifiedSource.data.status).toBe('verified');
      if (verifiedSource.data.status === 'verified') {
        expect(verifiedSource.data.originalSource.messageId).toBe(verifiedRef.messageId);
      }
    }

    const summarySource = await ownerAdapter.wb30.getDecisionSource('dec_summary_only_02');
    expect(summarySource.ok).toBe(true);
    if (summarySource.ok) {
      expect(summarySource.data.status).toBe('unavailable');
    }

    // 4. Personal deferral preserves original decision state and isolates from other actor
    const deferRes = await ownerAdapter.wb30.setDecisionDeferral('dec_verified_01', {
      operationId: 'op_defer_dec_01',
      space: PROJECT_SPACE,
      expectedRevision: 'drev-1',
      expectedPolicyEpoch: 1,
      decisionId: 'dec_verified_01',
      deferred: true,
    });
    expect(deferRes.ok).toBe(true);
    if (deferRes.ok) {
      expect(deferRes.data.decisionStatePreserved).toBe(true);
      expect(deferRes.data.deferred).toBe(true);
    }
    const outsiderHome = await outsiderAdapter.wb30.getHome({ day: '2026-12-31', tz: 'Asia/Shanghai' });
    expect(outsiderHome.ok).toBe(true);
    if (outsiderHome.ok) {
      expect(outsiderHome.data.decisions).toHaveLength(0);
    }

    // 5. 409 terminal reconciliation: unknown stays locked, rejected unlocks, committed verifies & clears deferral
    const unknownReconcile = await ownerAdapter.wb30.reconcileDecisionOperation(
      'dec_verified_01',
      'op_dec_unknown_999',
      { expectedVersion: 1, selectedOptionIds: ['approve'] },
    );
    expect(unknownReconcile.ok).toBe(true);
    if (unknownReconcile.ok) {
      expect(unknownReconcile.data.status).toBe('unknown');
      if (unknownReconcile.data.status === 'unknown') {
        expect(unknownReconcile.data.keepLocked).toBe(true);
      }
    }

    const rejectedSub = await runtime.home.recordDecisionSubmission(ownerActor, {
      operationId: 'op_dec_rejected_01',
      space: PROJECT_SPACE,
      expectedRevision: 'drev-1',
      expectedPolicyEpoch: 1,
      decisionId: 'dec_verified_01',
      expectedDecisionVersion: 1,
      selectedOptionIds: ['approve'],
      rejectWithError: {
        code: 'VALIDATION_ERROR',
        message: 'Challenge expired before commit',
        retryable: true,
      },
    });
    expect(rejectedSub.ok).toBe(false);

    const rejectedReconcile = await ownerAdapter.wb30.reconcileDecisionOperation(
      'dec_verified_01',
      'op_dec_rejected_01',
      { expectedVersion: 1, selectedOptionIds: ['approve'] },
    );
    expect(rejectedReconcile.ok).toBe(true);
    if (rejectedReconcile.ok) {
      expect(rejectedReconcile.data.status).toBe('rejected');
      if (rejectedReconcile.data.status === 'rejected') {
        expect(rejectedReconcile.data.canResetChallengeAndReconfirm).toBe(true);
      }
    }

    const committedSub = await runtime.home.recordDecisionSubmission(ownerActor, {
      operationId: 'op_dec_committed_01',
      space: PROJECT_SPACE,
      expectedRevision: 'drev-1',
      expectedPolicyEpoch: 1,
      decisionId: 'dec_verified_01',
      expectedDecisionVersion: 1,
      selectedOptionIds: ['approve'],
    });
    expect(committedSub.ok).toBe(true);
    if (committedSub.ok) {
      expect(committedSub.data.clearedDeferralCount).toBe(1);
    }

    const committedReconcile = await ownerAdapter.wb30.reconcileDecisionOperation(
      'dec_verified_01',
      'op_dec_committed_01',
      { expectedVersion: 1, selectedOptionIds: ['approve'] },
    );
    expect(committedReconcile.ok).toBe(true);
    if (committedReconcile.ok) {
      expect(committedReconcile.data.status).toBe('committed');
      if (committedReconcile.data.status === 'committed') {
        expect(committedReconcile.data.receipt.serverVerified).toBe(true);
      }
    }
  });

  it('closes F3 & A3 over HTTP: explicit target miss (no latest fallback), C13 2:21->2:4 context trimming, private bookmarks, and C05 partial retry [1,2]', async () => {
    const failOnceTask2Attempts = new Map<string, number>();
    const workItemCreator: WorkItemCreatorPort = {
      async createWorkItem(input) {
        const count = (failOnceTask2Attempts.get(input.task.taskId) ?? 0) + 1;
        failOnceTask2Attempts.set(input.task.taskId, count);
        if (input.task.taskId === 't2' && count === 1) {
          return { ok: false, reason: 'transient_downstream_error', retryable: true };
        }
        return {
          ok: true,
          workItemId: `wi_${input.task.taskId}_stable`,
          receiptId: `rcpt_wi_${input.task.taskId}`,
          executionStarted: false,
        };
      },
    };

    const { runtime, ownerActor, ownerAdapter, outsiderAdapter } = await startWb30TestServer({
      workItemCreator,
    });

    const conv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_ev_conv_1',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_ev',
      firstMessage: { text: '分析报名汇总表。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) throw new Error('expected conv');

    const reply = await runtime.thread.recordAssistantReply(ownerActor, {
      conversationId: conv.data.conversationId,
      sourceMessageId: conv.data.messageId,
      runId: conv.data.runId,
      requestId: conv.data.requestId,
      text: '依据报名汇总第 2 至 21 行，共有 20 条记录。',
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error('expected reply');

    // Seed attachment with rows 2..21 and evidence bound strictly to reply message
    runtime.evidence.seedAttachment({
      tenantId: TENANT_ID,
      attachmentId: 'att_signup_sheet',
      space: PROJECT_SPACE,
      conversationId: conv.data.conversationId,
      name: '报名汇总.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 2048,
      contentSha256: 'a'.repeat(64),
      fileRevision: 'frev-1',
      status: 'ready',
      sheets: [{ sheet: '报名汇总', totalRows: 21 }],
      rowsBySheet: {
        报名汇总: Array.from({ length: 20 }, (_, idx) => ({
          rowNumber: idx + 2,
          values: [`ROW_${idx + 2}`, `候选人_${idx + 2}`],
        })),
      },
      createdBy: OWNER_ACTOR_ID,
    });
    runtime.evidence.seedEvidence({
      tenantId: TENANT_ID,
      ref: reply.data.ref,
      targetMessageId: reply.data.ref.messageId,
      sourceLinkKey: `${conv.data.messageId}->${reply.data.ref.messageId}`,
      sourceMessageId: conv.data.messageId,
      replyMessageId: reply.data.ref.messageId,
      facts: ['第 2-21 行包含 20 条有效报名记录'],
      judgments: ['可优先跟进前 3 条重点线索'],
      gaps: [],
      citations: [
        {
          id: 'cit_1',
          ordinal: 1,
          linkKey: `${conv.data.messageId}->${reply.data.ref.messageId}`,
          targetMessageId: reply.data.ref.messageId,
          attachmentId: 'att_signup_sheet',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 21 },
          available: true,
          locationLabel: '报名汇总!2:21',
          fact: '共 20 条记录',
        },
      ],
      answerComplete: true,
    });

    // 1. F3: Exact target message hits evidence; missing target returns 404 (never falls back to latest)
    const hitEv = await ownerAdapter.wb30.getMessageEvidence(reply.data.ref.messageId, {
      space: PROJECT_SPACE,
      botId: 'bot_cos',
      conversationId: conv.data.conversationId,
      revision: reply.data.ref.revision,
    });
    expect(hitEv.ok).toBe(true);
    if (hitEv.ok) {
      expect(hitEv.data.targetMessageId).toBe(reply.data.ref.messageId);
      expect(hitEv.data.citations[0]?.range).toEqual({ kind: 'rows', from: 2, to: 21 });
    }

    const missEv = await ownerAdapter.wb30.getMessageEvidence('msg_nonexistent_999', {
      space: PROJECT_SPACE,
      botId: 'bot_cos',
      conversationId: conv.data.conversationId,
    });
    expect(missEv.ok).toBe(false);
    if (!missEv.ok) {
      expect(missEv.status).toBe(404);
      expect(missEv.code).toBe('NOT_FOUND');
    }

    // 2. C13: Stage trimmed selection 2:4 and send next turn -> OfflineExecutor receives ONLY 2:4
    const stageCtx = await ownerAdapter.wb30.stageContext({
      operationId: 'op_stage_ctx_2_4',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_cos',
      messageIds: [conv.data.messageId, reply.data.ref.messageId],
      selections: [
        {
          attachmentId: 'att_signup_sheet',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 4 },
        },
      ],
      knowledgeRefs: [],
    });
    expect(stageCtx.ok).toBe(true);
    if (!stageCtx.ok) throw new Error('expected staged context');

    const convLatest = await ownerAdapter.wb30.getConversation(conv.data.conversationId, {
      spaceKind: 'project',
      projectId: PROJECT_ID,
      botId: 'bot_cos',
    });
    expect(convLatest.ok).toBe(true);
    if (!convLatest.ok) throw new Error('expected convLatest');

    const turn2 = await ownerAdapter.wb30.createTurn(conv.data.conversationId, {
      operationId: 'op_turn_with_trimmed_ctx',
      space: PROJECT_SPACE,
      expectedRevision: convLatest.data.revision,
      expectedPolicyEpoch: 1,
      conversationId: conv.data.conversationId,
      botId: 'bot_cos',
      message: {
        text: '仅基于 2 到 4 行出对比结论。',
        attachmentIds: [],
        contextRevision: stageCtx.data.contextRevision,
        quoteRefs: [],
      },
      modelRevision: 'modelrev-1',
    });
    expect(turn2.ok).toBe(true);
    const observed = runtime.host.executor.listObservedRequests();
    const lastObserved = observed.at(-1);
    expect(lastObserved?.contextSelections).toHaveLength(1);
    expect(lastObserved?.contextSelections[0]?.range).toEqual({ kind: 'rows', from: 2, to: 4 });
    expect(lastObserved?.contextMessageIds).toEqual([conv.data.messageId, reply.data.ref.messageId]);

    // 3. Private personal bookmark is invisible to other actors
    const bmk = await ownerAdapter.wb30.createBookmark({
      operationId: 'op_bmk_private_1',
      space: PERSONAL_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      source: reply.data.ref,
      targetMessageId: reply.data.ref.messageId,
      note: '个人私有重点',
    });
    expect(bmk.ok).toBe(true);
    const outsiderBmks = await outsiderAdapter.wb30.listBookmarks();
    expect(outsiderBmks.ok).toBe(true);
    if (outsiderBmks.ok) {
      expect(outsiderBmks.data.items).toHaveLength(0);
    }

    // 4. Artifact + C05 partial failure retry [1, 2] with 3rd draft retained & 0 execution starts
    const art = await ownerAdapter.wb30.createArtifact({
      operationId: 'op_art_create_1',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      source: reply.data.ref,
      sourceVersion: reply.data.ref.revision,
      targetProjectId: PROJECT_ID,
      visibility: 'project_members',
      title: '报名筛选成果',
      selectedExcerpt: '重点线索前 3 条。',
    });
    expect(art.ok).toBe(true);
    if (!art.ok) throw new Error('expected artifact');

    runtime.evidence.seedArtifactPlan({
      tenantId: TENANT_ID,
      planId: 'plan_signup_1',
      planRevision: 'prev-1',
      artifactId: art.data.artifactId,
      artifactRevision: art.data.revision,
      sourceRef: reply.data.ref,
      initialProjectId: PROJECT_ID,
      tasks: [
        { taskId: 't1', title: '联系候选人 1', ownerId: OWNER_ACTOR_ID, dueDate: '2026-12-31', scope: PROJECT_ID },
        { taskId: 't2', title: '联系候选人 2', ownerId: OWNER_ACTOR_ID, dueDate: '2026-12-31', scope: PROJECT_ID },
        { taskId: 't3', title: '留作草稿项 3', ownerId: null, dueDate: null, scope: PROJECT_ID },
      ],
      initiallySelectedIds: ['t1', 't2'],
      carryIds: [],
      createdBy: OWNER_ACTOR_ID,
    });

    const batch1 = await ownerAdapter.wb30.createPlanTasks('plan_signup_1', {
      operationId: 'op_plan_batch_1',
      space: PROJECT_SPACE,
      expectedRevision: 'prev-1',
      expectedPolicyEpoch: 1,
      planId: 'plan_signup_1',
      planRevision: 'prev-1',
      sourceRef: reply.data.ref,
      targetProjectId: PROJECT_ID,
      tasks: [
        { taskId: 't1', title: '联系候选人 1', ownerId: OWNER_ACTOR_ID, dueDate: '2026-12-31', scope: PROJECT_ID, idempotencyKey: 'ik_t1' },
        { taskId: 't2', title: '联系候选人 2', ownerId: OWNER_ACTOR_ID, dueDate: '2026-12-31', scope: PROJECT_ID, idempotencyKey: 'ik_t2' },
      ],
      carryIds: [],
    });
    expect(batch1.ok).toBe(true);
    if (!batch1.ok) throw new Error('expected batch1');
    const b1t1 = batch1.data.items.find((i) => i.taskId === 't1');
    const b1t2 = batch1.data.items.find((i) => i.taskId === 't2');
    expect(b1t1?.status).toBe('created');
    expect(b1t2?.status).toBe('failed');
    expect(batch1.data.retainedDraftTaskIds).toEqual(['t3']);

    // Retry only failed row t2; t1 workItemId remains stable and attemptCount becomes [1, 2]
    const batch2 = await ownerAdapter.wb30.createPlanTasks('plan_signup_1', {
      operationId: 'op_plan_batch_2',
      space: PROJECT_SPACE,
      expectedRevision: batch1.data.planRevision,
      expectedPolicyEpoch: 1,
      planId: 'plan_signup_1',
      planRevision: batch1.data.planRevision,
      sourceRef: reply.data.ref,
      targetProjectId: PROJECT_ID,
      tasks: [
        { taskId: 't2', title: '联系候选人 2', ownerId: OWNER_ACTOR_ID, dueDate: '2026-12-31', scope: PROJECT_ID, idempotencyKey: 'ik_t2' },
      ],
      carryIds: [],
    });
    expect(batch2.ok).toBe(true);
    const planAfter = await ownerAdapter.wb30.getPlan('plan_signup_1');
    expect(planAfter.ok).toBe(true);
    if (planAfter.ok) {
      const t1 = planAfter.data.items.find((i) => i.taskId === 't1');
      const t2 = planAfter.data.items.find((i) => i.taskId === 't2');
      expect(t1?.workItemId).toBe(b1t1?.workItemId);
      expect(t1?.attemptCount).toBe(1);
      expect(t2?.status).toBe('created');
      expect(t2?.attemptCount).toBe(2);
      expect(planAfter.data.retainedDrafts.map((d) => d.taskId)).toEqual(['t3']);
    }
    expect(runtime.evidence.getTelemetry().executionStarts).toBe(0);
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });

  it('closes F4 & A4 over HTTP and enforces cross-tenant/readonly/revoked 401/403 security gates', async () => {
    const { addr, runtime, ownerAdapter, readonlyAdapter, foreignAdapter } = await startWb30TestServer();

    // 1. F4: active + offline stays lifecycle='active' with canStart=false and excluded from startable count
    const listRes = await ownerAdapter.wb30.listBots({ space: PROJECT_SPACE });
    expect(listRes.ok).toBe(true);
    if (!listRes.ok) throw new Error('expected listBots');
    const offlineBot = listRes.data.items.find((b) => b.botId === 'bot_offline');
    expect(offlineBot?.lifecycle).toBe('active');
    expect(offlineBot?.runtime).toBe('offline');
    expect(offlineBot?.capabilities.canStart).toBe(false);
    expect(listRes.data.counts.active).toBe(2);
    expect(listRes.data.counts.startable).toBe(1);

    // 2. Preview -> Create -> Copy (0 sensitive copied counts)
    const previewRes = await ownerAdapter.wb30.createBotPreview({
      operationId: 'op_prev_1',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      mode: 'description',
      description: '帮我核对每周交付风险',
      requestOfflineConfigGeneration: true,
    });
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) throw new Error('expected preview');

    const createBotRes = await ownerAdapter.wb30.createBot({
      operationId: 'op_create_bot_1',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      mode: 'description',
      previewId: previewRes.data.previewId,
      config: {
        name: '交付风险核查助手',
        responsibility: '每周交付风险核查',
        systemPrompt: '列出所有高风险缺口。',
        outputFormat: '风险列表',
      },
    });
    expect(createBotRes.ok).toBe(true);
    if (!createBotRes.ok) throw new Error('expected createBot');

    const cosBot = listRes.data.items.find((b) => b.botId === 'bot_cos')!;
    const copyRes = await ownerAdapter.wb30.copyBot('bot_cos', {
      operationId: 'op_copy_cos_1',
      space: PROJECT_SPACE,
      expectedRevision: cosBot.botRevision,
      expectedPolicyEpoch: 1,
      sourceBotId: 'bot_cos',
      targetSpace: PROJECT_SPACE,
      name: '幕僚长结构副本',
      inheritance: 'structure_only',
    });
    expect(copyRes.ok).toBe(true);
    if (copyRes.ok) {
      expect(copyRes.data.bot.lifecycle).toBe('draft');
      expect(copyRes.data.copiedCredentialsCount).toBe(0);
      expect(copyRes.data.copiedDelegationsCount).toBe(0);
      expect(copyRes.data.copiedHistoryCount).toBe(0);
      expect(copyRes.data.copiedGrantsCount).toBe(0);
    }

    // 3. Pause bot_cos -> immediately blocks new conversations via BotPolicyPort -> Resume re-enables
    const pauseRes = await ownerAdapter.wb30.pauseBot('bot_cos', {
      operationId: 'op_pause_cos_1',
      space: PROJECT_SPACE,
      expectedRevision: cosBot.botRevision,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      reason: 'maintenance_pause',
    });
    expect(pauseRes.ok).toBe(true);
    if (!pauseRes.ok) throw new Error('expected pause');
    expect(pauseRes.data.revokedDelegations).toBe(1);

    const blockedConv = await ownerAdapter.wb30.createConversation({
      operationId: 'op_blocked_after_pause',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_paused',
      firstMessage: { text: '停用期间绝不应受理。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(blockedConv.ok).toBe(false);
    if (!blockedConv.ok) {
      expect(blockedConv.status).toBe(403);
      expect(blockedConv.code).toBe('FORBIDDEN');
    }

    // Active + offline bot stays lifecycle='active' but returns 422 CAPABILITY_UNSUPPORTED on start
    const offlineBlocked = await ownerAdapter.wb30.createConversation({
      operationId: 'op_blocked_offline_bot',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_offline',
      draftId: 'draft_offline',
      firstMessage: { text: '离线运行态不可发起。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(offlineBlocked.ok).toBe(false);
    if (!offlineBlocked.ok) {
      expect(offlineBlocked.status).toBe(422);
      expect(offlineBlocked.code).toBe('CAPABILITY_UNSUPPORTED');
    }

    const resumeRes = await ownerAdapter.wb30.resumeBot('bot_cos', {
      operationId: 'op_resume_cos_1',
      space: PROJECT_SPACE,
      expectedRevision: pauseRes.data.bot.botRevision,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      authorizationConfirmed: true,
    });
    expect(resumeRes.ok).toBe(true);
    if (resumeRes.ok) {
      expect(resumeRes.data.bot.lifecycle).toBe('active');
      expect(resumeRes.data.bot.capabilities.canStart).toBe(true);
    }

    // 4. Security boundaries: 401 unauthenticated, 403 READ_ONLY_ROLE, cross-tenant 403, server-derived actor, 403 ACTOR_REVOKED
    const unauthRes = await fetch(`${addr.url}/api/plane1/ip01/wb30/bots?space=project&projectId=${PROJECT_ID}`);
    expect(unauthRes.status).toBe(401);

    // Attempt to spoof role='owner' & tenantId inside request body while using readonly token:
    // strict schema rejects unknown identity spoofing fields fail-closed (400 VALIDATION_ERROR) with 0 side effects.
    const spoofReadonly = await fetch(`${addr.url}/api/plane1/ip01/wb30/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-opcorbit-session-token': READONLY_SESSION_CRED,
      },
      body: JSON.stringify({
        tenantId: TENANT_ID,
        actorId: OWNER_ACTOR_ID,
        role: 'owner',
        operationId: 'op_readonly_spoof',
        space: PROJECT_SPACE,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot_cos',
        draftId: 'draft_ro',
        firstMessage: { text: '只读试图越权写。', attachmentIds: [], quoteRefs: [] },
        modelRevision: 'modelrev-1',
      }),
    });
    expect([400, 403]).toContain(spoofReadonly.status);
    const spoofJson = (await spoofReadonly.json()) as { code: string };
    expect(['VALIDATION_ERROR', 'READ_ONLY_ROLE']).toContain(spoofJson.code);

    const readonlyWrite = await readonlyAdapter.wb30.createConversation({
      operationId: 'op_readonly_write',
      space: PROJECT_SPACE,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot_cos',
      draftId: 'draft_ro_2',
      firstMessage: { text: '只读角色不可写。', attachmentIds: [], quoteRefs: [] },
      modelRevision: 'modelrev-1',
    });
    expect(readonlyWrite.ok).toBe(false);
    if (!readonlyWrite.ok) {
      expect(readonlyWrite.status).toBe(403);
      expect(readonlyWrite.code).toBe('READ_ONLY_ROLE');
    }

    // Cross-tenant cannot read owner's project bots
    const foreignBots = await foreignAdapter.wb30.listBots({ space: PROJECT_SPACE });
    expect(foreignBots.ok).toBe(false);
    if (!foreignBots.ok) {
      expect(foreignBots.status).toBe(403);
      expect(foreignBots.code).toBe('FORBIDDEN');
    }

    // Revoking owner immediately fails closed with 403 ACTOR_REVOKED on reads & operations lookup
    runtime.host.revokeActor(TENANT_ID, OWNER_ACTOR_ID, 'revoked_by_security_test');
    const afterRevoke = await ownerAdapter.wb30.getOperation('op_resume_cos_1');
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) {
      expect(afterRevoke.status).toBe(403);
      expect(afterRevoke.code).toBe('ACTOR_REVOKED');
    }
    expect(runtime.host.executor.realModelCalls).toBe(0);
  });
});
