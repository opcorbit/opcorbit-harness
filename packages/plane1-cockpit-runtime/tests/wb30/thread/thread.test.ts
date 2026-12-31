/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-A1 (THREAD) Comprehensive Verification Suite:
 * 1. Route registration & collision safety via Wb30RouterRegistry
 * 2. A -> isolated new B -> dropped response -> operationId readback & replay -> A unchanged / 1 run / 1 usage entry
 * 3. Rejected new conversation never enters recent list, never mutates A, starts 0 runs
 * 4. Reusable 7-check security/concurrency/isolation/revocation/restart suite plugged directly into ThreadService
 * 5. Cross-tenant, cross-project & cross-actor personal-space isolation (403/404)
 * 6. ContextManifestPort staged selections (`报名汇总!2:4`) and `noTransfer` enforcement
 * 7. GET /conversations/:cid `sourceLinks` separation (sourceMessageId !== replyMessageId) & ThreadReadPort strict no-fallback
 * 8. POST /conversations/:cid/branches explicit selection only (never leaks full history, 0 runs)
 * 9. GET /runs/:runId & POST /runs/:runId/stop observable async state machine:
 *    - running/waiting_input -> stopping (stopReceiptId === null) -> stopped (persistent stopReceiptId & 137 tokens)
 *    - polling never increases runCount or usage entries
 *    - stop_failed + retry same runId
 *    - completion winning race keeps state='completed' & stopReceiptId=null
 *    - restart snapshot preserves stopReceiptId & 137-token ledger entry
 *    - zero AbortController usage in src/wb30/thread/**
 * 10. Audit/outbox sanitization (no private chat text), append-only schema.sql, commercial build isolation, realModelCalls === 0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  WB30_BYOS_INTERNAL_SELF_USE_BANNER,
  FixedClock,
  createInMemoryWb30CoreHost,
  runWb30CoreSecurityAndConcurrencySuite,
  wb30Err,
  wb30Ok,
  type BotPolicyCheckResult,
  type BotPolicyPort,
  type ContextManifestPort,
  type ContextManifestSnapshot,
  type CreateBranchResult,
  type CreateConversationResult,
  type CreateTurnResult,
  type GetConversationResult,
  type GetRunResult,
  type InMemoryWb30CoreHost,
  type OfflineExecutorObservation,
  type OfflineExecutorPort,
  type OfflineExecutorStartInput,
  type StopRunResult,
  type Wb30ActorContext,
  type Wb30Result,
  type Wb30SecuritySuiteScenario,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';
import {
  WB30_THREAD_ROUTES,
  createThreadService,
  registerThreadRoutes,
  type Wb30ThreadService,
} from '../../../src/wb30/thread/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const THREAD_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/thread');

function makeActor(overrides?: Partial<Wb30ActorContext>): Wb30ActorContext {
  return Object.freeze({
    tenantId: 'tenant-main',
    actorId: 'actor-owner-1',
    role: 'owner',
    deploymentId: 'dep-local-1',
    bootGeneration: 1,
    policyEpoch: 1,
    controlEpoch: 1,
    ...overrides,
  });
}

function makeBotPolicyStub(
  initialOverrides?: Partial<BotPolicyCheckResult>,
): {
  port: BotPolicyPort;
  setPolicy: (patch: Partial<BotPolicyCheckResult>) => void;
  setDenyStart: (reason: string | null) => void;
} {
  let denyReason: string | null = null;
  let current: Omit<BotPolicyCheckResult, 'botId' | 'space'> = {
    botRevision: 'bot-rev-1',
    permissionRevision: 'perm-rev-1',
    modelRevision: 'model-rev-1',
    knowledgeRevision: 'know-rev-1',
    policyEpoch: 1,
    lifecycle: 'active',
    runtime: 'idle',
    capabilities: {
      canStart: true,
      canEdit: true,
      canPause: true,
      canResume: false,
      canCopy: true,
    },
    configuredModelId: 'gemini-4-neon',
    ...initialOverrides,
  };

  const buildPolicy = (botId: string, space: Wb30Space): BotPolicyCheckResult =>
    Object.freeze({
      botId,
      space,
      ...current,
    });

  const port: BotPolicyPort = {
    async getBotPolicy(_actor, input) {
      return wb30Ok(buildPolicy(input.botId, input.space), 200);
    },
    async assertCanStart(_actor, input) {
      if (denyReason !== null) {
        return wb30Err('FORBIDDEN', denyReason);
      }
      if (current.lifecycle !== 'active' || !current.capabilities.canStart) {
        return wb30Err(
          'FORBIDDEN',
          current.capabilities.unavailableReason ??
            `Bot "${input.botId}" cannot start (lifecycle=${current.lifecycle}).`,
        );
      }
      return wb30Ok(buildPolicy(input.botId, input.space), 200);
    },
  };

  return {
    port,
    setPolicy(patch) {
      current = { ...current, ...patch };
    },
    setDenyStart(reason) {
      denyReason = reason;
    },
  };
}

function makeContextManifestStub(): {
  port: ContextManifestPort;
  stage: (manifest: ContextManifestSnapshot) => void;
  setDeny: (contextRevision: string, reason: string) => void;
} {
  const store = new Map<string, ContextManifestSnapshot>();
  const denied = new Map<string, string>();

  const port: ContextManifestPort = {
    async resolveContextManifest(_actor, input) {
      const denyMsg = denied.get(input.contextRevision);
      if (denyMsg !== undefined) {
        return wb30Err('FORBIDDEN', denyMsg);
      }
      const found = store.get(input.contextRevision);
      if (!found) {
        return wb30Err(
          'NOT_FOUND',
          `Context manifest "${input.contextRevision}" was not found.`,
        );
      }
      return wb30Ok(found, 200);
    },
  };

  return {
    port,
    stage(manifest) {
      store.set(manifest.contextRevision, Object.freeze(manifest));
    },
    setDeny(contextRevision, reason) {
      denied.set(contextRevision, reason);
    },
  };
}

function createHarness(options?: {
  snapshot?: string;
  policyOverrides?: Partial<BotPolicyCheckResult>;
  executionChannel?: 'offline-stub' | 'byos_internal_self_use';
  listConversationArtifactRefs?: Parameters<typeof createThreadService>[0]['listConversationArtifactRefs'];
  customExecutor?: OfflineExecutorPort;
}): {
  host: InMemoryWb30CoreHost<FixedClock>;
  service: Wb30ThreadService;
  policyStub: ReturnType<typeof makeBotPolicyStub>;
  contextStub: ReturnType<typeof makeContextManifestStub>;
} {
  const host = createInMemoryWb30CoreHost({
    initialIso: '2026-12-31T01:00:00.000Z',
    snapshot: options?.snapshot,
  });
  const policyStub = makeBotPolicyStub(options?.policyOverrides);
  const contextStub = makeContextManifestStub();

  const service = createThreadService({
    authorize: host.authorizeActor,
    operationStore: host.operationStore,
    auditStore: host.auditStore,
    outboxStore: host.outboxStore,
    clock: host.clock,
    transactionRunner: host.transactionRunner,
    botPolicy: policyStub.port,
    contextManifest: contextStub.port,
    offlineExecutor: options?.customExecutor ?? host.executor,
    registerTransactionalSlice: (slice) => host.registerTransactionalSlice(slice),
    ...(options?.executionChannel ? { executionChannel: options.executionChannel } : {}),
    ...(options?.listConversationArtifactRefs
      ? { listConversationArtifactRefs: options.listConversationArtifactRefs }
      : {}),
  });

  registerThreadRoutes(host.router, service);
  return { host, service, policyStub, contextStub };
}

async function dispatchRoute<T>(
  host: InMemoryWb30CoreHost,
  method: 'GET' | 'POST',
  pathname: string,
  actor: Wb30ActorContext,
  body: unknown = undefined,
  query: Readonly<Record<string, string>> = {},
): Promise<Wb30Result<T>> {
  const matched = host.router.match(method, pathname);
  if (!matched) {
    throw new Error(`No route matched ${method} ${pathname}`);
  }
  return (await matched.spec.handler({
    method,
    pathname,
    params: matched.params,
    query,
    body,
    actor,
  })) as Wb30Result<T>;
}

describe('OOH-WB1230-BE-A1 THREAD Service, Routes, Stop Receipt & Security Matrix', () => {
  it('registers all 6 WB30 thread routes without collision and blocks duplicate registration', () => {
    const { host, service } = createHarness();
    expect(host.router.list()).toHaveLength(6);
    expect(host.router.has('POST', WB30_THREAD_ROUTES.createConversation)).toBe(true);
    expect(host.router.has('POST', WB30_THREAD_ROUTES.createTurn)).toBe(true);
    expect(host.router.has('GET', WB30_THREAD_ROUTES.getConversation)).toBe(true);
    expect(host.router.has('POST', WB30_THREAD_ROUTES.createBranch)).toBe(true);
    expect(host.router.has('GET', WB30_THREAD_ROUTES.getRun)).toBe(true);
    expect(host.router.has('POST', WB30_THREAD_ROUTES.stopRun)).toBe(true);

    expect(() => registerThreadRoutes(host.router, service)).toThrow(/collision/);
  });

  it('closes A -> isolated new B -> dropped response -> operationId readback & replay -> A untouched, single run/usage, realModelCalls === 0', async () => {
    const { host, service, policyStub, contextStub } = createHarness();
    const actor = makeActor();
    const space: Wb30Space = { kind: 'project', projectId: 'proj-buycn' };
    host.grantActor(actor, { allowedProjectIds: ['proj-buycn'] });

    // Seed existing conversation A
    const createA = await dispatchRoute<CreateConversationResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations',
      actor,
      {
        operationId: 'op-seed-conv-a',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-researcher',
        draftId: 'draft-a',
        modelRevision: 'model-rev-1',
        firstMessage: {
          text: '既有会话 A 的第一条消息',
          attachmentIds: [],
          quoteRefs: [],
        },
      },
    );
    expect(createA.ok).toBe(true);
    if (!createA.ok) throw new Error('Expected A creation to succeed');
    const convAId = createA.data.conversationId;

    const snapshotABefore = await dispatchRoute<GetConversationResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/conversations/${convAId}`,
      actor,
    );
    expect(snapshotABefore.ok).toBe(true);
    if (!snapshotABefore.ok) throw new Error('Expected GET A to succeed');

    // Rejected creation before acceptance: paused bot MUST NOT enter recent list, touch A, or start a run
    policyStub.setPolicy({
      lifecycle: 'paused',
      capabilities: {
        canStart: false,
        canEdit: true,
        canPause: false,
        canResume: true,
        canCopy: true,
        unavailableReason: 'Bot 已暂停',
      },
    });
    const rejectedCreate = await dispatchRoute<CreateConversationResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations',
      actor,
      {
        operationId: 'op-create-paused-bot',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-researcher',
        draftId: 'draft-rejected',
        modelRevision: 'model-rev-1',
        firstMessage: {
          text: '暂停 Bot 绝不可受理',
          attachmentIds: [],
          quoteRefs: [],
        },
      },
    );
    expect(rejectedCreate.ok).toBe(false);
    if (!rejectedCreate.ok) {
      expect(rejectedCreate.httpStatus).toBe(403);
    }

    const recentAfterReject = await service.listRecentConversations(actor, { space });
    expect(recentAfterReject.ok).toBe(true);
    if (recentAfterReject.ok) {
      expect(recentAfterReject.data.map((c) => c.conversationId)).toEqual([convAId]);
    }
    expect(service.getRunCount(actor.tenantId)).toBe(1);

    // Rejected context manifest also inserts 0 conversations & starts 0 runs
    policyStub.setPolicy({
      lifecycle: 'active',
      capabilities: {
        canStart: true,
        canEdit: true,
        canPause: true,
        canResume: false,
        canCopy: true,
      },
    });
    contextStub.setDeny('ctx-rev-denied', 'Actor cannot read staged attachment');
    const deniedCtxCreate = await dispatchRoute<CreateConversationResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations',
      actor,
      {
        operationId: 'op-create-denied-ctx',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-researcher',
        draftId: 'draft-denied-ctx',
        modelRevision: 'model-rev-1',
        firstMessage: {
          text: '未授权上下文',
          attachmentIds: ['att-1'],
          contextRevision: 'ctx-rev-denied',
          quoteRefs: [],
        },
      },
    );
    expect(deniedCtxCreate.ok).toBe(false);
    if (!deniedCtxCreate.ok) {
      expect(deniedCtxCreate.httpStatus).toBe(403);
    }
    expect(service.getRunCount(actor.tenantId)).toBe(1);

    // Now create isolated new conversation B (simulate dropped HTTP response after server commit!)
    const createBPayload = {
      operationId: 'op-create-conv-b-dropped-response',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-b',
      modelRevision: 'model-rev-1',
      firstMessage: {
        text: '全新独立会话 B 首发消息',
        attachmentIds: [],
        quoteRefs: [],
      },
    };
    const createB = await dispatchRoute<CreateConversationResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations',
      actor,
      createBPayload,
    );
    expect(createB.ok).toBe(true);
    if (!createB.ok) throw new Error('Expected B creation to succeed');

    // Client never saw `createB` (dropped response). Reconcile via operationId!
    const opLookup = await host.lookupOperation(actor, createBPayload.operationId);
    expect(opLookup.ok).toBe(true);
    if (!opLookup.ok || opLookup.data.state !== 'committed') {
      throw new Error('Expected committed operation readback');
    }
    const convBId = opLookup.data.resourceId;
    expect(convBId).not.toBe(convAId);
    expect(opLookup.data.receipt.serverVerified).toBe(true);
    expect(opLookup.data.receipt.operationId).toBe(createBPayload.operationId);

    // Honest F6 separation on backend DTO: configuredModelId vs offline-stub actualExecutionChannel
    expect(createB.data.configuredModelId).toBe('gemini-4-neon');
    expect(createB.data.actualExecutionChannel).toBe('offline-stub');
    expect(createB.data.actualModelVersion).toBe('offline-stub-v1');

    // Replay same operationId after dropped response returns exact same B without duplicating runs/usage
    const replayB = await dispatchRoute<CreateConversationResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations',
      actor,
      createBPayload,
    );
    expect(replayB.ok).toBe(true);
    if (!replayB.ok) throw new Error('Expected replay to succeed');
    expect(replayB.httpStatus).toBe(200);
    expect(replayB.replayed).toBe(true);
    expect(replayB.data.conversationId).toBe(convBId);
    expect(replayB.data.runId).toBe(createB.data.runId);
    expect(replayB.data.requestId).toBe(createB.data.requestId);
    expect(replayB.data.receipt.receiptId).toBe(createB.data.receipt.receiptId);

    // Read back B and verify A is 100% untouched
    const readB = await dispatchRoute<GetConversationResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/conversations/${convBId}`,
      actor,
    );
    expect(readB.ok).toBe(true);
    if (readB.ok) {
      expect(readB.data.conversationId).toBe(convBId);
      expect(readB.data.messages).toHaveLength(1);
      expect(readB.data.messages[0]?.text).toBe('全新独立会话 B 首发消息');
    }

    const snapshotAAfter = await dispatchRoute<GetConversationResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/conversations/${convAId}`,
      actor,
    );
    expect(snapshotAAfter.ok).toBe(true);
    if (snapshotAAfter.ok) {
      expect(snapshotAAfter.data).toEqual(snapshotABefore.data);
    }

    // Strictly 2 runs total (1 for A, 1 for B), 1 usage record per requestId, 0 real model calls
    expect(service.getRunCount(actor.tenantId)).toBe(2);
    expect(host.executor.listObservedRequests()).toHaveLength(2);
    expect(host.executor.realModelCalls).toBe(0);

    const ledger = await service.listUsageLedger(actor);
    expect(ledger.ok).toBe(true);
    if (ledger.ok) {
      expect(ledger.data).toHaveLength(2);
      expect(ledger.data.filter((e) => e.requestId === createB.data.requestId)).toHaveLength(1);
    }
  });

  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks via core reusable suite', async () => {
    const buildScenario = async (existingSnapshot?: string): Promise<Wb30SecuritySuiteScenario> => {
      const { host, service } = createHarness({ snapshot: existingSnapshot });

      const authorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-alpha',
      });
      const unauthorizedProjectSpace: Wb30Space = Object.freeze({
        kind: 'project',
        projectId: 'proj-forbidden',
      });

      const ownerActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-owner', role: 'owner' });
      const secondWriterActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-member', role: 'member' });
      const readOnlyActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-readonly', role: 'readonly' });
      const reviewerActor = makeActor({ tenantId: 'tenant-1', actorId: 'actor-reviewer', role: 'reviewer' });
      const foreignTenantActor = makeActor({ tenantId: 'tenant-2', actorId: 'actor-foreign', role: 'owner' });

      let targetConversationId = '';
      if (!existingSnapshot) {
        host.grantActor(ownerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(secondWriterActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(readOnlyActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(reviewerActor, { allowedProjectIds: ['proj-alpha'] });
        host.grantActor(foreignTenantActor, { allowedProjectIds: ['proj-alpha'] });

        const seed = await service.createConversation(ownerActor, {
          operationId: 'suite-seed-conv',
          space: authorizedProjectSpace,
          expectedRevision: null,
          expectedPolicyEpoch: ownerActor.policyEpoch,
          botId: 'bot-suite',
          draftId: 'draft-suite',
          modelRevision: 'model-rev-1',
          firstMessage: {
            text: 'initial',
            attachmentIds: [],
            quoteRefs: [],
          },
        });
        if (!seed.ok) {
          throw new Error(`Failed to seed suite conversation: ${seed.error.message}`);
        }
        targetConversationId = seed.data.conversationId;
      } else {
        const recent = await service.listRecentConversations(ownerActor, {
          space: authorizedProjectSpace,
        });
        if (!recent.ok || !recent.data[0]) {
          throw new Error('Failed to restore suite conversation from snapshot');
        }
        targetConversationId = recent.data[0].conversationId;
      }

      const baselineTurns = 1; // initial seeded user message

      return {
        ownerActor,
        secondWriterActor,
        readOnlyActor,
        reviewerActor,
        foreignTenantActor,
        unauthorizedProjectSpace,
        authorizedProjectSpace,

        async write({ actor, cmd, value }) {
          const res = await service.createTurn(
            actor,
            {
              ...cmd,
              conversationId: targetConversationId,
              botId: 'bot-suite',
              modelRevision: 'model-rev-1',
              message: {
                text: value,
                attachmentIds: [],
                quoteRefs: [],
              },
            },
            targetConversationId,
          );
          if (!res.ok) {
            return res;
          }
          return wb30Ok(
            Object.freeze({ receipt: res.data.receipt, value }),
            res.httpStatus,
            res.replayed,
          );
        },

        async readCurrentState() {
          const conv = await service.getConversation(ownerActor, targetConversationId);
          if (!conv.ok) {
            throw new Error(`Cannot read suite conversation: ${conv.error.message}`);
          }
          const lastMsg = conv.data.messages[conv.data.messages.length - 1];
          return Object.freeze({
            revision: conv.data.revision,
            value: lastMsg?.text ?? '',
          });
        },

        getMutationCount() {
          return Math.max(0, service.getRunCount(ownerActor.tenantId) - baselineTurns);
        },

        lookupOperation(actor, operationId) {
          return host.lookupOperation(actor, operationId);
        },

        revokeActor(tenantId, actorId) {
          host.revokeActor(tenantId, actorId);
        },

        async restartFromSnapshot() {
          return buildScenario(host.serializeSnapshot());
        },
      };
    };

    const report = await runWb30CoreSecurityAndConcurrencySuite(
      () => buildScenario(),
      { throwOnFailure: true },
    );

    expect(report.allPassed).toBe(true);
    expect(report.checks).toHaveLength(7);
    for (const check of report.checks) {
      expect(check.passed, `${check.name}: ${check.detail}`).toBe(true);
    }
  });

  it('enforces tenant, personal-space, and project-space isolation across GET/POST thread endpoints and ThreadReadPort', async () => {
    const { host, service } = createHarness();
    const ownerA = makeActor({ tenantId: 'tenant-a', actorId: 'owner-a', role: 'owner' });
    const memberA = makeActor({ tenantId: 'tenant-a', actorId: 'member-a', role: 'member' });
    const foreignTenant = makeActor({ tenantId: 'tenant-b', actorId: 'owner-a', role: 'owner' });

    host.grantActor(ownerA, { allowedProjectIds: ['proj-secret'] });
    host.grantActor(memberA, { allowedProjectIds: ['proj-other'] });
    host.grantActor(foreignTenant, { allowedProjectIds: ['proj-secret'] });

    // Owner creates a personal conversation and a project conversation
    const personalConv = await service.createConversation(ownerA, {
      operationId: 'op-personal-1',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'draft-p',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '私人草稿', attachmentIds: [], quoteRefs: [] },
    });
    const projectConv = await service.createConversation(ownerA, {
      operationId: 'op-project-1',
      space: { kind: 'project', projectId: 'proj-secret' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'draft-s',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '项目机密消息', attachmentIds: [], quoteRefs: [] },
    });
    expect(personalConv.ok && projectConv.ok).toBe(true);
    if (!personalConv.ok || !projectConv.ok) return;

    // Another actor in same tenant CANNOT read ownerA's personal conversation or run
    const memberReadPersonal = await service.getConversation(memberA, personalConv.data.conversationId);
    expect(memberReadPersonal.ok).toBe(false);
    if (!memberReadPersonal.ok) expect([403, 404]).toContain(memberReadPersonal.httpStatus);

    const memberReadPersonalRun = await service.getRun(memberA, personalConv.data.runId);
    expect(memberReadPersonalRun.ok).toBe(false);
    if (!memberReadPersonalRun.ok) expect([403, 404]).toContain(memberReadPersonalRun.httpStatus);

    // Another actor without proj-secret CANNOT read or write proj-secret conversation
    const memberReadProj = await service.getConversation(memberA, projectConv.data.conversationId);
    expect(memberReadProj.ok).toBe(false);
    if (!memberReadProj.ok) expect([403, 404]).toContain(memberReadProj.httpStatus);

    const memberTurnProj = await service.createTurn(
      memberA,
      {
        operationId: 'op-unauth-turn',
        space: { kind: 'project', projectId: 'proj-secret' },
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        conversationId: projectConv.data.conversationId,
        botId: 'bot-1',
        modelRevision: 'model-rev-1',
        message: { text: '越权追问', attachmentIds: [], quoteRefs: [] },
      },
      projectConv.data.conversationId,
    );
    expect(memberTurnProj.ok).toBe(false);
    if (!memberTurnProj.ok) expect([403, 404]).toContain(memberTurnProj.httpStatus);

    // Foreign tenant with identical actorId and projectId CANNOT read conversation, run, or message ref
    const foreignReadConv = await service.getConversation(foreignTenant, projectConv.data.conversationId);
    expect(foreignReadConv.ok).toBe(false);
    if (!foreignReadConv.ok) expect([403, 404]).toContain(foreignReadConv.httpStatus);

    const foreignReadRef = await service.readPort.getMessageByRef(foreignTenant, {
      space: { kind: 'project', projectId: 'proj-secret' },
      botId: 'bot-1',
      conversationId: projectConv.data.conversationId,
      messageId: projectConv.data.messageId,
      revision: 'rev-1',
    });
    expect(foreignReadRef.ok).toBe(false);
    if (!foreignReadRef.ok) expect([403, 404]).toContain(foreignReadRef.httpStatus);

    // Mismatched botId or mismatched space in createTurn is rejected
    const wrongBotTurn = await service.createTurn(
      ownerA,
      {
        operationId: 'op-wrong-bot',
        space: { kind: 'project', projectId: 'proj-secret' },
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        conversationId: projectConv.data.conversationId,
        botId: 'bot-different',
        modelRevision: 'model-rev-1',
        message: { text: '跨 Bot 串线测试', attachmentIds: [], quoteRefs: [] },
      },
      projectConv.data.conversationId,
    );
    expect(wrongBotTurn.ok).toBe(false);
    if (!wrongBotTurn.ok) expect(wrongBotTurn.httpStatus).toBe(403);

    // Authorized actor sending null expectedRevision to createTurn or non-null to createConversation -> 400 VALIDATION_ERROR
    const nullRevTurn = await service.createTurn(
      ownerA,
      {
        operationId: 'op-null-rev-turn',
        space: { kind: 'project', projectId: 'proj-secret' },
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        conversationId: projectConv.data.conversationId,
        botId: 'bot-1',
        modelRevision: 'model-rev-1',
        message: { text: '缺少预期版本', attachmentIds: [], quoteRefs: [] },
      },
      projectConv.data.conversationId,
    );
    expect(nullRevTurn.ok).toBe(false);
    if (!nullRevTurn.ok) {
      expect(nullRevTurn.httpStatus).toBe(400);
      expect(nullRevTurn.error.code).toBe('VALIDATION_ERROR');
    }

    const nonNullRevCreate = await service.createConversation(ownerA, {
      operationId: 'op-non-null-rev-create',
      space: { kind: 'personal' },
      expectedRevision: 'rev-1',
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'draft-bad-rev',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '新建不应传旧版本', attachmentIds: [], quoteRefs: [] },
    });
    expect(nonNullRevCreate.ok).toBe(false);
    if (!nonNullRevCreate.ok) {
      expect(nonNullRevCreate.httpStatus).toBe(400);
      expect(nonNullRevCreate.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('passes staged ContextManifestPort selections (`报名汇总!2:4`) and honors noTransfer without leaking attachments', async () => {
    const { host, service, contextStub } = createHarness();
    const actor = makeActor();
    const space: Wb30Space = { kind: 'project', projectId: 'proj-buycn' };
    host.grantActor(actor, { allowedProjectIds: ['proj-buycn'] });

    const created = await service.createConversation(actor, {
      operationId: 'op-ctx-conv-1',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-ctx-1',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '首轮消息', attachmentIds: [], quoteRefs: [] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    contextStub.stage({
      contextRevision: 'ctx-rev-rows-2-4',
      space,
      botId: 'bot-researcher',
      conversationId: created.data.conversationId,
      messageIds: [created.data.messageId],
      selections: [
        {
          attachmentId: 'att-signup',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 4 },
        },
      ],
      knowledgeRefs: [{ knowledgeId: 'kn-1', revision: 'krev-1', scope: space }],
      noTransfer: false,
      createdAt: host.clock.nowIso(),
    });

    const turn1 = await service.createTurn(
      actor,
      {
        operationId: 'op-ctx-turn-1',
        space,
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        conversationId: created.data.conversationId,
        botId: 'bot-researcher',
        modelRevision: 'model-rev-1',
        message: {
          text: '只看 2 到 4 行',
          attachmentIds: ['att-signup'],
          contextRevision: 'ctx-rev-rows-2-4',
          quoteRefs: [],
        },
      },
      created.data.conversationId,
    );
    expect(turn1.ok).toBe(true);

    const observed1 = host.executor.listObservedRequests()[1];
    expect(observed1?.contextSelections).toEqual([
      {
        attachmentId: 'att-signup',
        fileRevision: 'frev-1',
        sheet: '报名汇总',
        range: { kind: 'rows', from: 2, to: 4 },
      },
    ]);
    expect(observed1?.contextMessageIds).toEqual([created.data.messageId]);
    expect(observed1?.noTransfer).toBe(false);

    // Now test noTransfer=true: selections & attachmentIds stripped on executor input
    contextStub.stage({
      contextRevision: 'ctx-rev-notransfer',
      space,
      botId: 'bot-researcher',
      conversationId: created.data.conversationId,
      messageIds: [created.data.messageId],
      selections: [
        {
          attachmentId: 'att-signup',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 4 },
        },
      ],
      knowledgeRefs: [],
      noTransfer: true,
      createdAt: host.clock.nowIso(),
    });

    const turn2 = await service.createTurn(
      actor,
      {
        operationId: 'op-ctx-turn-2',
        space,
        expectedRevision: 'rev-2',
        expectedPolicyEpoch: 1,
        conversationId: created.data.conversationId,
        botId: 'bot-researcher',
        modelRevision: 'model-rev-1',
        message: {
          text: '纯文本追问，不传附件',
          attachmentIds: ['att-signup'],
          contextRevision: 'ctx-rev-notransfer',
          quoteRefs: [],
        },
      },
      created.data.conversationId,
    );
    expect(turn2.ok).toBe(true);
    const observed2 = host.executor.listObservedRequests()[2];
    expect(observed2?.noTransfer).toBe(true);
    expect(observed2?.contextSelections).toEqual([]);
    expect(host.executor.realModelCalls).toBe(0);
  });

  it('separates sourceMessageId vs replyMessageId in sourceLinks, enforces ThreadReadPort strict miss, and builds explicit-selection branches without leaking full history', async () => {
    const { host, service } = createHarness({
      listConversationArtifactRefs: async (_actor, input) => [
        {
          artifactId: 'art-onepager-1',
          revision: 'art-rev-1',
          title: '首批试用建议',
          sourceMessageId: 'msg-reply-1',
          targetProjectId:
            input.space.kind === 'project' ? input.space.projectId : 'proj-buycn',
          visibility: 'project_members',
        },
      ],
    });
    const actor = makeActor();
    const space: Wb30Space = { kind: 'project', projectId: 'proj-buycn' };
    host.grantActor(actor, { allowedProjectIds: ['proj-buycn'] });

    // Turn 1 (m1 user -> msg-reply-1 assistant)
    const conv = await service.createConversation(actor, {
      operationId: 'op-branch-parent-1',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-p1',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '第 1 轮问题', attachmentIds: [], quoteRefs: [] },
    });
    expect(conv.ok).toBe(true);
    if (!conv.ok) return;

    const reply1 = await service.recordAssistantReply(actor, {
      conversationId: conv.data.conversationId,
      sourceMessageId: conv.data.messageId,
      runId: conv.data.runId,
      requestId: conv.data.requestId,
      messageId: 'msg-reply-1',
      text: '第 1 轮回复',
    });
    expect(reply1.ok).toBe(true);
    if (!reply1.ok) return;

    // Turn 2 (m3 user -> msg-reply-2 assistant)
    const turn2 = await service.createTurn(
      actor,
      {
        operationId: 'op-branch-parent-2',
        space,
        expectedRevision: 'rev-2',
        expectedPolicyEpoch: 1,
        conversationId: conv.data.conversationId,
        botId: 'bot-researcher',
        modelRevision: 'model-rev-1',
        message: { text: '第 2 轮私密追问（不可泄漏到分支）', attachmentIds: [], quoteRefs: [] },
      },
      conv.data.conversationId,
    );
    expect(turn2.ok).toBe(true);
    if (!turn2.ok) return;

    const reply2 = await service.recordAssistantReply(actor, {
      conversationId: conv.data.conversationId,
      sourceMessageId: turn2.data.messageId,
      runId: turn2.data.runId,
      requestId: turn2.data.requestId,
      messageId: 'msg-reply-2',
      text: '第 2 轮回复（不可泄漏到分支）',
    });
    expect(reply2.ok).toBe(true);

    // GET conversation verifies distinct sourceMessageId vs replyMessageId and artifactRefs
    const parentView = await dispatchRoute<GetConversationResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/conversations/${conv.data.conversationId}`,
      actor,
    );
    expect(parentView.ok).toBe(true);
    if (!parentView.ok) return;
    expect(parentView.data.messages).toHaveLength(4);
    expect(parentView.data.sourceLinks).toHaveLength(2);
    expect(parentView.data.sourceLinks[0]?.sourceMessageId).toBe(conv.data.messageId);
    expect(parentView.data.sourceLinks[0]?.replyMessageId).toBe('msg-reply-1');
    expect(parentView.data.sourceLinks[0]?.sourceMessageId).not.toBe(
      parentView.data.sourceLinks[0]?.replyMessageId,
    );
    expect(parentView.data.artifactRefs).toHaveLength(1);
    expect(parentView.data.artifactRefs[0]?.artifactId).toBe('art-onepager-1');

    // ThreadReadPort: exact hit returns snapshot; missing messageId returns 404 (NEVER falls back to latest!)
    const hitMsg = await service.readPort.getMessageByRef(actor, reply1.data.ref);
    expect(hitMsg.ok).toBe(true);
    if (hitMsg.ok) {
      expect(hitMsg.data.ref.messageId).toBe('msg-reply-1');
      expect(hitMsg.data.sourceLinkKey).toBe(`link_${conv.data.messageId}_to_msg-reply-1`);
    }

    const missMsg = await service.readPort.getMessageByRef(actor, {
      ...reply1.data.ref,
      messageId: 'msg-nonexistent-999',
    });
    expect(missMsg.ok).toBe(false);
    if (!missMsg.ok) {
      expect(missMsg.httpStatus).toBe(404);
    }

    const missList = await service.readPort.getMessagesByIds(actor, {
      space,
      botId: 'bot-researcher',
      conversationId: conv.data.conversationId,
      messageIds: [conv.data.messageId, 'msg-does-not-exist'],
    });
    expect(missList.ok).toBe(false);
    if (!missList.ok) {
      expect(missList.httpStatus).toBe(404);
    }

    // Create branch selecting ONLY turn 1 messages [m1, msg-reply-1] — must NEVER include turn 2 history!
    const runsBeforeBranch = service.getRunCount(actor.tenantId);
    const branchRes = await dispatchRoute<CreateBranchResult>(
      host,
      'POST',
      `/api/plane1/ip01/wb30/conversations/${conv.data.conversationId}/branches`,
      actor,
      {
        operationId: 'op-create-branch-1',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        parentConversationId: conv.data.conversationId,
        sourceRef: reply1.data.ref,
        sourceVersion: parentView.data.revision,
        selectedMessageIds: [conv.data.messageId, 'msg-reply-1'],
        label: '仅首轮结论分支',
      },
    );
    expect(branchRes.ok).toBe(true);
    if (!branchRes.ok) return;
    expect(branchRes.httpStatus).toBe(201);
    expect(branchRes.data.conversationId).not.toBe(conv.data.conversationId);
    expect(branchRes.data.includedMessageIds).toEqual([conv.data.messageId, 'msg-reply-1']);
    expect(service.getRunCount(actor.tenantId)).toBe(runsBeforeBranch); // 0 runs started

    // Read branch conversation: strictly 2 messages, 0 leaked turn-2 messages
    const branchConv = await dispatchRoute<GetConversationResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/conversations/${branchRes.data.conversationId}`,
      actor,
    );
    expect(branchConv.ok).toBe(true);
    if (branchConv.ok) {
      expect(branchConv.data.messages.map((m) => m.ref.messageId)).toEqual([
        conv.data.messageId,
        'msg-reply-1',
      ]);
      expect(JSON.stringify(branchConv.data)).not.toContain('不可泄漏到分支');
      expect(branchConv.data.sourceLinks).toHaveLength(1);
    }

    // Empty selection or stale sourceVersion is rejected
    const emptyBranch = await dispatchRoute<CreateBranchResult>(
      host,
      'POST',
      `/api/plane1/ip01/wb30/conversations/${conv.data.conversationId}/branches`,
      actor,
      {
        operationId: 'op-create-branch-empty',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        parentConversationId: conv.data.conversationId,
        sourceRef: reply1.data.ref,
        sourceVersion: parentView.data.revision,
        selectedMessageIds: [],
      },
    );
    expect(emptyBranch.ok).toBe(false);
    if (!emptyBranch.ok) expect(emptyBranch.httpStatus).toBe(400);

    const staleBranch = await dispatchRoute<CreateBranchResult>(
      host,
      'POST',
      `/api/plane1/ip01/wb30/conversations/${conv.data.conversationId}/branches`,
      actor,
      {
        operationId: 'op-create-branch-stale',
        space,
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        parentConversationId: conv.data.conversationId,
        sourceRef: reply1.data.ref,
        sourceVersion: 'rev-1',
        selectedMessageIds: ['msg-reply-1'],
      },
    );
    expect(staleBranch.ok).toBe(false);
    if (!staleBranch.ok) {
      expect(staleBranch.httpStatus).toBe(409);
      expect(staleBranch.error.code).toBe('REVISION_CONFLICT');
    }
  });

  it('drives observable async stop receipt (stopping -> null receipt -> persistent stopReceiptId & 137 tokens), stop_failed retry, completion-wins race, and restart persistence', async () => {
    const { host, service } = createHarness();
    const actor = makeActor();
    const space: Wb30Space = { kind: 'project', projectId: 'proj-buycn' };
    host.grantActor(actor, { allowedProjectIds: ['proj-buycn'] });

    // 1. Path A: running -> waiting_input -> stopping (stopReceiptId === null) -> stopped (persistent stopReceiptId & 137 tokens)
    const convA = await service.createConversation(actor, {
      operationId: 'op-run-stop-a',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-stop-a',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '开始长任务 A', attachmentIds: [], quoteRefs: [] },
    });
    expect(convA.ok).toBe(true);
    if (!convA.ok) return;
    const runAId = convA.data.runId;
    const reqAId = convA.data.requestId;

    host.executor.setWaitingInput(runAId);
    const waitingView = await dispatchRoute<GetRunResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/runs/${runAId}`,
      actor,
    );
    expect(waitingView.ok).toBe(true);
    if (waitingView.ok) {
      expect(waitingView.data.state).toBe('waiting_input');
      expect(waitingView.data.stopReceiptId).toBeNull();
    }

    const stopIntentA = await dispatchRoute<StopRunResult>(
      host,
      'POST',
      `/api/plane1/ip01/wb30/runs/${runAId}/stop`,
      actor,
      {
        operationId: 'op-stop-intent-a',
        space,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        runId: runAId,
        reason: 'user_requested_stop',
      },
    );
    expect(stopIntentA.ok).toBe(true);
    if (!stopIntentA.ok) return;
    expect(stopIntentA.httpStatus).toBe(202);
    expect(stopIntentA.data.state).toBe('stopping');
    expect(stopIntentA.data.stopReceiptId).toBeNull();
    expect(stopIntentA.data.alreadyTerminal).toBe(false);

    // Poll repeatedly during stop window: stopReceiptId stays null, runCount does NOT increment
    for (let i = 0; i < 4; i += 1) {
      const poll = await dispatchRoute<GetRunResult>(
        host,
        'GET',
        `/api/plane1/ip01/wb30/runs/${runAId}`,
        actor,
      );
      expect(poll.ok).toBe(true);
      if (poll.ok) {
        expect(poll.data.state).toBe('stopping');
        expect(poll.data.stopReceiptId).toBeNull();
      }
    }
    expect(service.getRunCount(actor.tenantId)).toBe(1);

    // Async executor completes stop with persistent stopReceiptId & synthetic 137 tokens
    host.clock.advanceMs(1_500);
    const stoppedObs = host.executor.completeStop(runAId);
    expect(stoppedObs.stopReceiptId).toMatch(/^stop_[a-f0-9]{24}$/);

    const stoppedView = await dispatchRoute<GetRunResult>(
      host,
      'GET',
      `/api/plane1/ip01/wb30/runs/${runAId}`,
      actor,
    );
    expect(stoppedView.ok).toBe(true);
    if (!stoppedView.ok) return;
    expect(stoppedView.data.state).toBe('stopped');
    expect(stoppedView.data.stopReceiptId).toBe(stoppedObs.stopReceiptId);
    expect(stoppedView.data.usage.state).toBe('confirmed');
    if (stoppedView.data.usage.state === 'confirmed') {
      expect(stoppedView.data.usage.totalTokens).toBe(137);
      expect(stoppedView.data.usage.requestId).toBe(reqAId);
    }

    // Usage ledger has strictly 1 entry for reqAId with 137 tokens
    const usageA = await service.getUsageByRequestId(actor, reqAId);
    expect(usageA.ok).toBe(true);
    if (usageA.ok) {
      expect(usageA.data.requestId).toBe(reqAId);
      expect(usageA.data.totalTokens).toBe(137);
      expect(usageA.data.actualExecutionChannel).toBe('offline-stub');
      expect(usageA.data.configuredModelId).toBe('gemini-4-neon');
    }

    // 2. Path B: completion wins the race before stop finishes -> stays completed with stopReceiptId=null
    const convB = await service.createConversation(actor, {
      operationId: 'op-run-race-b',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-race-b',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '快速完成任务 B', attachmentIds: [], quoteRefs: [] },
    });
    expect(convB.ok).toBe(true);
    if (!convB.ok) return;

    host.executor.completeRun(convB.data.runId);
    const lateStopB = await dispatchRoute<StopRunResult>(
      host,
      'POST',
      `/api/plane1/ip01/wb30/runs/${convB.data.runId}/stop`,
      actor,
      {
        operationId: 'op-stop-late-b',
        space,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        runId: convB.data.runId,
        reason: 'too_late',
      },
    );
    expect(lateStopB.ok).toBe(true);
    if (lateStopB.ok) {
      expect(lateStopB.httpStatus).toBe(200);
      expect(lateStopB.data.state).toBe('completed');
      expect(lateStopB.data.stopReceiptId).toBeNull();
      expect(lateStopB.data.alreadyTerminal).toBe(true);
    }

    // 3. Path C: stop_failed persists no stopReceiptId and records failureReason
    const convC = await service.createConversation(actor, {
      operationId: 'op-run-failstop-c',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-researcher',
      draftId: 'draft-failstop-c',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '停止失败任务 C', attachmentIds: [], quoteRefs: [] },
    });
    expect(convC.ok).toBe(true);
    if (!convC.ok) return;

    await service.stopRun(
      actor,
      {
        operationId: 'op-stop-c-1',
        space,
        expectedRevision: 'run-rev-1',
        expectedPolicyEpoch: 1,
        runId: convC.data.runId,
        reason: 'cancel_c',
      },
      convC.data.runId,
    );
    host.executor.failStop(convC.data.runId, 'executor_channel_disconnected');
    const failedView = await service.getRun(actor, convC.data.runId);
    expect(failedView.ok).toBe(true);
    if (failedView.ok) {
      expect(failedView.data.state).toBe('stop_failed');
      expect(failedView.data.stopReceiptId).toBeNull();
      expect(failedView.data.failureReason).toBe('executor_channel_disconnected');
    }

    // Restart from serialized snapshot: stopReceiptId, 137 tokens, completed, stop_failed all persist!
    const restarted = createHarness({ snapshot: host.serializeSnapshot() });
    const persistedA = await restarted.service.getRun(actor, runAId);
    expect(persistedA.ok).toBe(true);
    if (persistedA.ok) {
      expect(persistedA.data.state).toBe('stopped');
      expect(persistedA.data.stopReceiptId).toBe(stoppedObs.stopReceiptId);
      expect(persistedA.data.usage.state).toBe('confirmed');
      if (persistedA.data.usage.state === 'confirmed') {
        expect(persistedA.data.usage.totalTokens).toBe(137);
      }
    }
    expect(restarted.service.getRunCount(actor.tenantId)).toBe(3);
    expect(restarted.host.executor.realModelCalls).toBe(0);
  });

  it('retries stop_failed against the same runId without creating a new run when executor accepts stop retry', async () => {
    const runsMap = new Map<string, OfflineExecutorObservation>();
    const observed: OfflineExecutorStartInput[] = [];
    let stopAttempt = 0;

    const retryableExecutor: OfflineExecutorPort = {
      get realModelCalls() {
        return 0;
      },
      async startRun(input) {
        observed.push(input);
        const obs: OfflineExecutorObservation = Object.freeze({
          runId: input.runId,
          requestId: input.requestId,
          ref: input.ref,
          configuredModelId: input.configuredModelId,
          actualExecutionChannel: 'offline-stub',
          actualModelVersion: 'offline-stub-v1',
          state: 'running',
          steps: [],
          startedAt: '2026-12-31T01:00:00.000Z',
          endedAt: null,
          stopReceiptId: null,
          usage: Object.freeze({ state: 'pending' as const, reason: 'run_in_progress' }),
          failureReason: null,
          receivedInput: input,
        });
        runsMap.set(input.runId, obs);
        return obs;
      },
      async requestStop(runId) {
        const cur = runsMap.get(runId);
        if (!cur) return wb30Err('NOT_FOUND', 'missing');
        stopAttempt += 1;
        if (stopAttempt === 1) {
          const failed: OfflineExecutorObservation = Object.freeze({
            ...cur,
            state: 'stop_failed',
            stopReceiptId: null,
            failureReason: 'transient_stop_channel_error',
          });
          runsMap.set(runId, failed);
          return wb30Ok(failed, 200);
        }
        const stopping: OfflineExecutorObservation = Object.freeze({
          ...cur,
          state: 'stopping',
          stopReceiptId: null,
          failureReason: null,
        });
        runsMap.set(runId, stopping);
        return wb30Ok(stopping, 202);
      },
      async getRun(runId) {
        return runsMap.get(runId) ?? null;
      },
      listObservedRequests() {
        return observed;
      },
    };

    const { host, service } = createHarness({ customExecutor: retryableExecutor });
    const actor = makeActor();
    const space: Wb30Space = { kind: 'personal' };
    host.grantActor(actor);

    const created = await service.createConversation(actor, {
      operationId: 'op-retry-same-run',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'draft-r',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '重试停止同一运行', attachmentIds: [], quoteRefs: [] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const firstStop = await service.stopRun(actor, {
      operationId: 'op-stop-try-1',
      space,
      expectedRevision: 'run-rev-1',
      expectedPolicyEpoch: 1,
      runId: created.data.runId,
      reason: 'first_try',
    });
    expect(firstStop.ok).toBe(true);
    if (firstStop.ok) {
      expect(firstStop.data.state).toBe('stop_failed');
      expect(firstStop.data.stopReceiptId).toBeNull();
    }

    // Retry stop against SAME runId with new operationId -> transitions to stopping (202), runCount remains 1
    const secondStop = await service.stopRun(actor, {
      operationId: 'op-stop-try-2',
      space,
      expectedRevision: 'run-rev-2',
      expectedPolicyEpoch: 1,
      runId: created.data.runId,
      reason: 'retry_after_failure',
    });
    expect(secondStop.ok).toBe(true);
    if (secondStop.ok) {
      expect(secondStop.httpStatus).toBe(202);
      expect(secondStop.data.runId).toBe(created.data.runId);
      expect(secondStop.data.state).toBe('stopping');
      expect(secondStop.data.alreadyTerminal).toBe(false);
    }
    expect(service.getRunCount(actor.tenantId)).toBe(1);
    expect(retryableExecutor.listObservedRequests()).toHaveLength(1);
    expect(retryableExecutor.realModelCalls).toBe(0);
  });

  it('includes mandatory BYOS internal self-use banner when configured in byos_internal_self_use mode and keeps audit/outbox free of private chat text', async () => {
    const { host, service } = createHarness({
      executionChannel: 'byos_internal_self_use',
    });
    const actor = makeActor();
    host.grantActor(actor);

    const secretPrivateMessage = 'TOP_SECRET_PRIVATE_CHAT_BODY_DO_NOT_LOG_sk-secret12345678';
    const created = await service.createConversation(actor, {
      operationId: 'op-byos-banner-check',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'draft-byos',
      modelRevision: 'model-rev-1',
      firstMessage: {
        text: secretPrivateMessage,
        attachmentIds: [],
        quoteRefs: [],
      },
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.data.actualExecutionChannel).toBe('byos_internal_self_use');
      expect(created.data.executionModeBanner).toBe(WB30_BYOS_INTERNAL_SELF_USE_BANNER);
    }

    const audits = await host.auditStore.listByTenant(actor.tenantId, {
      operationId: 'op-byos-banner-check',
    });
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('TOP_SECRET_PRIVATE_CHAT_BODY');
    expect(JSON.stringify(audits)).not.toContain('sk-secret12345678');

    const outbox = await host.outboxStore.listByOperation(
      actor.tenantId,
      'op-byos-banner-check',
    );
    expect(outbox).toHaveLength(2);
    expect(JSON.stringify(outbox)).not.toContain('TOP_SECRET_PRIVATE_CHAT_BODY');
  });

  it('rejects prototype-pollution keys, cross-space quoteRefs, route param mismatches, and rolls back atomically on executor crash', async () => {
    const { host, service } = createHarness();
    const owner = makeActor({ actorId: 'owner-guard' });
    const other = makeActor({ actorId: 'other-guard' });
    host.grantActor(owner, { allowedProjectIds: ['proj-1'] });
    host.grantActor(other, { allowedProjectIds: ['proj-2'] });

    // Prototype-polluted payload rejected with 400 VALIDATION_ERROR
    const pollutedBody = JSON.parse(
      '{"operationId":"op-proto-1","space":{"kind":"personal"},"expectedRevision":null,"expectedPolicyEpoch":1,"botId":"bot-1","draftId":"d1","modelRevision":"model-rev-1","firstMessage":{"text":"hi","attachmentIds":[],"quoteRefs":[],"__proto__":{"polluted":true}}}',
    ) as unknown;
    const pollutedRes = await service.createConversation(owner, pollutedBody);
    expect(pollutedRes.ok).toBe(false);
    if (!pollutedRes.ok) {
      expect(pollutedRes.httpStatus).toBe(400);
      expect(pollutedRes.error.code).toBe('VALIDATION_ERROR');
    }

    // Seed private conversation owned by `other`, then verify `owner` cannot quote it
    const otherPersonal = await service.createConversation(other, {
      operationId: 'op-other-personal',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'd-other',
      modelRevision: 'model-rev-1',
      firstMessage: { text: '他人的私有消息', attachmentIds: [], quoteRefs: [] },
    });
    expect(otherPersonal.ok).toBe(true);
    if (!otherPersonal.ok) return;

    const badQuoteRes = await service.createConversation(owner, {
      operationId: 'op-bad-quote',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
      botId: 'bot-1',
      draftId: 'd-owner',
      modelRevision: 'model-rev-1',
      firstMessage: {
        text: '尝试引用他人私聊',
        attachmentIds: [],
        quoteRefs: [
          {
            ref: {
              space: { kind: 'personal' },
              botId: 'bot-1',
              conversationId: otherPersonal.data.conversationId,
              messageId: otherPersonal.data.messageId,
              revision: 'rev-1',
            },
            excerpt: '窃取引用',
          },
        ],
      },
    });
    expect(badQuoteRes.ok).toBe(false);
    if (!badQuoteRes.ok) {
      expect([403, 404]).toContain(badQuoteRes.httpStatus);
    }

    // Mismatched route param :cid vs body conversationId rejected with 400
    const mismatchCid = await dispatchRoute<CreateTurnResult>(
      host,
      'POST',
      '/api/plane1/ip01/wb30/conversations/conv-path-a/turns',
      owner,
      {
        operationId: 'op-mismatch-cid',
        space: { kind: 'personal' },
        expectedRevision: 'rev-1',
        expectedPolicyEpoch: 1,
        conversationId: 'conv-body-b',
        botId: 'bot-1',
        modelRevision: 'model-rev-1',
        message: { text: '参数不匹配', attachmentIds: [], quoteRefs: [] },
      },
    );
    expect(mismatchCid.ok).toBe(false);
    if (!mismatchCid.ok) {
      expect(mismatchCid.httpStatus).toBe(400);
      expect(mismatchCid.error.code).toBe('VALIDATION_ERROR');
    }

    // Executor crash rolls back conversations, runs, operations, audit, and outbox atomically
    const crashingExecutor: OfflineExecutorPort = {
      get realModelCalls() {
        return 0;
      },
      async startRun() {
        throw new Error('simulated_executor_crash');
      },
      async requestStop() {
        return wb30Err('NOT_FOUND', 'none');
      },
      async getRun() {
        return null;
      },
      listObservedRequests() {
        return [];
      },
    };
    const crashHarness = createHarness({ customExecutor: crashingExecutor });
    crashHarness.host.grantActor(owner);
    await expect(
      crashHarness.service.createConversation(owner, {
        operationId: 'op-exec-crash',
        space: { kind: 'personal' },
        expectedRevision: null,
        expectedPolicyEpoch: 1,
        botId: 'bot-1',
        draftId: 'd-crash',
        modelRevision: 'model-rev-1',
        firstMessage: { text: '崩溃回滚测试', attachmentIds: [], quoteRefs: [] },
      }),
    ).rejects.toThrow('simulated_executor_crash');

    const recentAfterCrash = await crashHarness.service.listRecentConversations(owner);
    expect(recentAfterCrash.ok).toBe(true);
    if (recentAfterCrash.ok) {
      expect(recentAfterCrash.data).toHaveLength(0);
    }
    const opAfterCrash = await crashHarness.host.lookupOperation(owner, 'op-exec-crash');
    expect(opAfterCrash.ok).toBe(true);
    if (opAfterCrash.ok) {
      expect(opAfterCrash.data.state).toBe('unknown');
    }
    expect(crashHarness.service.getRunCount(owner.tenantId)).toBe(0);
  });

  it('enforces append-only thread/schema.sql, zero AbortController forgery, and strict commercial build isolation', () => {
    const sqlPath = path.join(THREAD_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_conversations\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_messages\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_runs\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_branches\b/i);
    expect(strippedSql).toMatch(/UNIQUE\s*\(\s*tenant_id\s*,\s*request_id\s*\)/i);

    const destructivePatterns = [
      /\bDROP\b/i,
      /\bTRUNCATE\b/i,
      /\bALTER\s+TABLE\b/i,
      /\bDELETE\s+FROM\b/i,
      /\bUPDATE\s+\w+\s+SET\b/i,
    ];
    for (const pattern of destructivePatterns) {
      expect(rawSql).not.toMatch(pattern);
      expect(strippedSql).not.toMatch(pattern);
    }

    const tsFiles = fs
      .readdirSync(THREAD_SRC_DIR)
      .filter((name) => name.endsWith('.ts'));
    expect(tsFiles.sort()).toEqual([
      'index.ts',
      'routes.ts',
      'service.ts',
      'validation.ts',
    ]);

    for (const file of tsFiles) {
      const src = fs.readFileSync(path.join(THREAD_SRC_DIR, file), 'utf8');
      expect(src, `${file} must not import features/`).not.toMatch(
        /from\s+['"][^'"]*(?:@features\/|\/features\/|\.\.\/features\/)/,
      );
      expect(src, `${file} must not import app/`).not.toMatch(
        /from\s+['"][^'"]*(?:\/app\/|\.\.\/app\/)/,
      );
      expect(src, `${file} must not fabricate stop receipts with AbortController`).not.toMatch(
        /\bAbortController\b/,
      );
    }
  });
});
