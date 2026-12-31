/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-I0 Core Verification Suite:
 * 1. Reusable 7-check security/concurrency/restart suite (runWb30CoreSecurityAndConcurrencySuite)
 * 2. Idempotency edge cases (concurrent same-key, payload mismatch, pending 409, tx rollback atomicity, outbox dedupe)
 * 3. Error taxonomy separation (400/401/403/404/409x4/422/423)
 * 4. Prototype-pollution rejection, strict Object.hasOwn parsers, canonical JSON & SHA-256
 * 5. Wb30RouterRegistry prefix enforcement, collision blocking & :param extraction
 * 6. schema.sql static DDL audit (append-only IF NOT EXISTS, unique constraints, zero destructive DDL)
 * 7. OfflineExecutor async stopping state machine (stopping -> stopped / stop_failed / completed) & realModelCalls === 0
 * 8. Audit sanitization (zero credentials or private chat bodies persisted in wb30_audit)
 * 9. Commercial build isolation (zero features/** or app/** imports in wb30/core)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FixedClock,
  WB30_BASE_MAIN_SHA,
  WB30_CONTRACT_VERSION,
  WB30_ERROR_HTTP_STATUS,
  WB30_JSON_SCHEMAS,
  WB30_OFFLINE_EXECUTION_CHANNEL,
  WB30_ROUTE_PREFIX,
  Wb30RouterRegistry,
  assertNoForbiddenKeys,
  canonicalizeJson,
  createCoreReferenceSuiteScenario,
  createInMemoryWb30CoreHost,
  executeIdempotentCommand,
  hashCanonicalPayload,
  lookupOperation,
  parseCmd,
  parsePositiveIsoDate,
  parseRef,
  parseSpace,
  parseWb30JsonSafe,
  runWb30CoreSecurityAndConcurrencySuite,
  sanitizeWb30AuditMetadata,
  sha256Hex,
  wb30Ok,
  type Wb30ActorContext,
  type Wb30Cmd,
  type Wb30ErrorCode,
  type Wb30Space,
} from '../../../src/wb30/core/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_SRC_DIR = path.resolve(__dirname, '../../../src/wb30/core');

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

describe('OOH-WB1230-BE-I0 Core Contracts, Security, Concurrency & Harness', () => {
  it('freezes contract metadata and separates all HTTP error codes including four distinct 409 codes', () => {
    expect(WB30_CONTRACT_VERSION).toBe('wb30-be-v1');
    expect(WB30_ROUTE_PREFIX).toBe('/api/plane1/ip01/wb30');
    expect(WB30_BASE_MAIN_SHA).toMatch(/^[a-f0-9]{40}$/);
    expect(WB30_OFFLINE_EXECUTION_CHANNEL).toBe('offline-stub');

    expect(WB30_ERROR_HTTP_STATUS.VALIDATION_ERROR).toBe(400);
    expect(WB30_ERROR_HTTP_STATUS.CAPABILITY_UNSUPPORTED).toBe(422);
    expect(WB30_ERROR_HTTP_STATUS.UNAUTHENTICATED).toBe(401);
    expect(WB30_ERROR_HTTP_STATUS.FORBIDDEN).toBe(403);
    expect(WB30_ERROR_HTTP_STATUS.READ_ONLY_ROLE).toBe(403);
    expect(WB30_ERROR_HTTP_STATUS.ACTOR_REVOKED).toBe(403);
    expect(WB30_ERROR_HTTP_STATUS.NOT_FOUND).toBe(404);
    expect(WB30_ERROR_HTTP_STATUS.REVISION_CONFLICT).toBe(409);
    expect(WB30_ERROR_HTTP_STATUS.IDEMPOTENCY_PAYLOAD_MISMATCH).toBe(409);
    expect(WB30_ERROR_HTTP_STATUS.DECISION_RECEIPT_UNVERIFIED).toBe(409);
    expect(WB30_ERROR_HTTP_STATUS.OPERATION_PENDING).toBe(409);
    expect(WB30_ERROR_HTTP_STATUS.LOCKED_PENDING_REVIEW).toBe(423);

    const conflictCodes: Wb30ErrorCode[] = [
      'REVISION_CONFLICT',
      'IDEMPOTENCY_PAYLOAD_MISMATCH',
      'DECISION_RECEIPT_UNVERIFIED',
      'OPERATION_PENDING',
    ];
    expect(new Set(conflictCodes).size).toBe(4);
    expect(Object.isFrozen(WB30_JSON_SCHEMAS)).toBe(true);
    expect(WB30_JSON_SCHEMAS.contractVersion).toBe('wb30-be-v1');
    expect(Object.keys(WB30_JSON_SCHEMAS.waveA).length).toBeGreaterThanOrEqual(14);
    expect(Object.keys(WB30_JSON_SCHEMAS.waveB).length).toBeGreaterThanOrEqual(8);
  });

  it('passes all 7 mandatory security, concurrency, isolation, revocation & restart checks via reusable suite', async () => {
    const report = await runWb30CoreSecurityAndConcurrencySuite(
      createCoreReferenceSuiteScenario,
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

  it('executes concurrent same-key writes strictly once, deduplicates outbox, and returns 409 on payload mismatch or pending', async () => {
    const host = createInMemoryWb30CoreHost();
    const actor = makeActor();
    const space: Wb30Space = { kind: 'project', projectId: 'proj-buycn' };
    host.grantActor(actor, { allowedProjectIds: ['proj-buycn'] });

    let executions = 0;
    const cmd: Wb30Cmd = {
      operationId: 'op-concurrent-atomic-1',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: actor.policyEpoch,
    };

    const run = () =>
      host.executeCommand({
        actor,
        action: 'wb30.thread.create',
        cmd,
        payload: { botId: 'bot-1', draftId: 'draft-1', b: 2, a: 1 },
        execute: async () => {
          executions += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          return {
            ok: true,
            resourceId: 'conv-new-1',
            revision: 'rev-1',
            httpStatus: 201,
            buildData: (receipt) => ({ receipt, conversationId: 'conv-new-1' }),
            outboxEvents: [
              { eventType: 'wb30.conversation.created', payload: { conversationId: 'conv-new-1' } },
              { eventType: 'wb30.run.queued', payload: { conversationId: 'conv-new-1' } },
            ],
          };
        },
      });

    const [resA, resB] = await Promise.all([run(), run()]);
    expect(executions).toBe(1);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    if (resA.ok && resB.ok) {
      expect(resA.data.receipt).toEqual(resB.data.receipt);
      expect(resA.replayed || resB.replayed).toBe(true);
      expect(resA.replayed && resB.replayed).toBe(false);
    }

    // Replaying with different key order in payload matches canonical SHA-256 and replays cleanly.
    const reorderedReplay = await host.executeCommand({
      actor,
      action: 'wb30.thread.create',
      cmd,
      payload: { a: 1, b: 2, draftId: 'draft-1', botId: 'bot-1' },
      execute: async () => {
        executions += 1;
        return {
          ok: true,
          resourceId: 'conv-should-not-run',
          revision: 'rev-99',
          buildData: (receipt) => ({ receipt, conversationId: 'conv-should-not-run' }),
        };
      },
    });
    expect(executions).toBe(1);
    expect(reorderedReplay.ok).toBe(true);
    if (reorderedReplay.ok) {
      expect(reorderedReplay.replayed).toBe(true);
    }

    // Outbox contains exactly 2 events with unique (operationId, seq) and duplicate insert is ignored.
    const outboxBefore = await host.outboxStore.listByOperation(
      actor.tenantId,
      cmd.operationId,
    );
    expect(outboxBefore).toHaveLength(2);
    expect(outboxBefore[0]?.dedupeKey).toBe(`${cmd.operationId}:1`);
    expect(outboxBefore[1]?.dedupeKey).toBe(`${cmd.operationId}:2`);
    const dupAppend = await host.outboxStore.append(outboxBefore[0]!);
    expect(dupAppend.inserted).toBe(false);

    // Same operationId with modified payload -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH, zero side effects.
    const mismatch = await host.executeCommand({
      actor,
      action: 'wb30.thread.create',
      cmd,
      payload: { botId: 'bot-2', draftId: 'draft-1', a: 1, b: 2 },
      execute: async () => {
        executions += 1;
        return {
          ok: true,
          resourceId: 'conv-tampered',
          revision: 'rev-2',
          buildData: (receipt) => ({ receipt }),
        };
      },
    });
    expect(executions).toBe(1);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.httpStatus).toBe(409);
      expect(mismatch.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    }

    // Pre-existing pending operation in store -> 409 OPERATION_PENDING.
    const pendingCmd: Wb30Cmd = {
      operationId: 'op-already-pending',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: actor.policyEpoch,
    };
    const pendingPayload = { botId: 'bot-1' };
    const pendingHash = hashCanonicalPayload({
      action: 'wb30.thread.create',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: actor.policyEpoch,
      payload: pendingPayload,
    });
    await host.operationStore.tryBegin({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      operationId: pendingCmd.operationId,
      action: 'wb30.thread.create',
      space,
      payloadSha256: pendingHash,
      createdAt: host.clock.nowIso(),
      updatedAt: host.clock.nowIso(),
    });
    const pendingRes = await host.executeCommand({
      actor,
      action: 'wb30.thread.create',
      cmd: pendingCmd,
      payload: pendingPayload,
      execute: async () => {
        executions += 1;
        return {
          ok: true,
          resourceId: 'never',
          revision: 'rev-0',
          buildData: (receipt) => ({ receipt }),
        };
      },
    });
    expect(executions).toBe(1);
    expect(pendingRes.ok).toBe(false);
    if (!pendingRes.ok) {
      expect(pendingRes.httpStatus).toBe(409);
      expect(pendingRes.error.code).toBe('OPERATION_PENDING');
      expect(pendingRes.error.retryable).toBe(true);
    }

    const pendingLookup = await host.lookupOperation(actor, pendingCmd.operationId);
    expect(pendingLookup.ok).toBe(true);
    if (pendingLookup.ok) {
      expect(pendingLookup.data.state).toBe('pending');
    }
  });

  it('rolls back domain state, operations, audit, and outbox atomically when execute throws', async () => {
    const host = createInMemoryWb30CoreHost();
    const actor = makeActor();
    const space: Wb30Space = { kind: 'personal' };
    host.grantActor(actor);

    let counter = 0;
    host.registerTransactionalSlice({
      name: 'counter-slice',
      captureSnapshot: () => counter,
      restoreSnapshot: (val) => {
        counter = Number(val);
      },
    });

    await expect(
      host.executeCommand({
        actor,
        action: 'wb30.test.crash',
        cmd: {
          operationId: 'op-crash-1',
          space,
          expectedRevision: null,
          expectedPolicyEpoch: actor.policyEpoch,
        },
        payload: { delta: 1 },
        execute: async () => {
          counter += 1;
          throw new Error('simulated_db_crash');
        },
      }),
    ).rejects.toThrow('simulated_db_crash');

    expect(counter).toBe(0);
    const lookup = await host.lookupOperation(actor, 'op-crash-1');
    expect(lookup.ok).toBe(true);
    if (lookup.ok) {
      expect(lookup.data.state).toBe('unknown');
    }
    const audits = await host.auditStore.listByTenant(actor.tenantId, {
      operationId: 'op-crash-1',
    });
    expect(audits).toHaveLength(0);
    const outbox = await host.outboxStore.listByOperation(actor.tenantId, 'op-crash-1');
    expect(outbox).toHaveLength(0);
  });

  it('blocks revoked actor on replay and GET /operations/:id, and denies cross-project/read-only actors', async () => {
    const host = createInMemoryWb30CoreHost();
    const owner = makeActor({ actorId: 'owner-1', role: 'owner' });
    const readOnly = makeActor({ actorId: 'ro-1', role: 'readonly' });
    const reviewer = makeActor({ actorId: 'rev-1', role: 'reviewer' });
    const otherTenant = makeActor({ tenantId: 'tenant-other', actorId: 'owner-1' });

    host.grantActor(owner, { allowedProjectIds: ['proj-1'] });
    host.grantActor(readOnly, { allowedProjectIds: ['proj-1'] });
    host.grantActor(reviewer, { allowedProjectIds: ['proj-1'] });
    host.grantActor(otherTenant, { allowedProjectIds: ['proj-1'] });

    const space: Wb30Space = { kind: 'project', projectId: 'proj-1' };
    const cmd: Wb30Cmd = {
      operationId: 'op-auth-check-1',
      space,
      expectedRevision: null,
      expectedPolicyEpoch: owner.policyEpoch,
    };

    const roRes = await host.executeCommand({
      actor: readOnly,
      action: 'wb30.home.task.complete',
      cmd,
      payload: { done: true },
      execute: async () => ({
        ok: true,
        resourceId: 'task-1',
        revision: 'rev-1',
        buildData: (receipt) => ({ receipt }),
      }),
    });
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) {
      expect(roRes.httpStatus).toBe(403);
      expect(roRes.error.code).toBe('READ_ONLY_ROLE');
    }

    const revRes = await host.executeCommand({
      actor: reviewer,
      action: 'wb30.home.task.complete',
      cmd: { ...cmd, operationId: 'op-auth-check-rev' },
      payload: { done: true },
      execute: async () => ({
        ok: true,
        resourceId: 'task-1',
        revision: 'rev-1',
        buildData: (receipt) => ({ receipt }),
      }),
    });
    expect(revRes.ok).toBe(false);
    if (!revRes.ok) {
      expect(revRes.httpStatus).toBe(403);
      expect(revRes.error.code).toBe('READ_ONLY_ROLE');
    }

    const okRes = await host.executeCommand({
      actor: owner,
      action: 'wb30.home.task.complete',
      cmd,
      payload: { done: true },
      execute: async () => ({
        ok: true,
        resourceId: 'task-1',
        revision: 'rev-1',
        buildData: (receipt) => ({ receipt }),
      }),
    });
    expect(okRes.ok).toBe(true);

    // Other tenant cannot see owner's operation even with identical actorId & operationId.
    const crossTenantLookup = await host.lookupOperation(otherTenant, cmd.operationId);
    expect(crossTenantLookup.ok).toBe(true);
    if (crossTenantLookup.ok) {
      expect(crossTenantLookup.data.state).toBe('unknown');
    }

    // Revoking owner blocks BOTH same-key replay AND GET /operations/:id.
    host.revokeActor(owner.tenantId, owner.actorId, 'session_revoked');
    const replayRes = await host.executeCommand({
      actor: owner,
      action: 'wb30.home.task.complete',
      cmd,
      payload: { done: true },
      execute: async () => ({
        ok: true,
        resourceId: 'task-1',
        revision: 'rev-2',
        buildData: (receipt) => ({ receipt }),
      }),
    });
    expect(replayRes.ok).toBe(false);
    if (!replayRes.ok) {
      expect(replayRes.httpStatus).toBe(403);
      expect(replayRes.error.code).toBe('ACTOR_REVOKED');
    }

    const lookupAfterRevoke = await host.lookupOperation(owner, cmd.operationId);
    expect(lookupAfterRevoke.ok).toBe(false);
    if (!lookupAfterRevoke.ok) {
      expect(lookupAfterRevoke.httpStatus).toBe(403);
      expect(lookupAfterRevoke.error.code).toBe('ACTOR_REVOKED');
    }

    // Direct lookupOperation also rejects invalid operationId cleanly.
    const activeActor = makeActor({ actorId: 'active-lookup-user' });
    host.grantActor(activeActor);
    const invalidLookup = await lookupOperation({
      actor: activeActor,
      operationId: '__proto__',
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      clock: host.clock,
    });
    expect(invalidLookup.ok).toBe(false);
    if (!invalidLookup.ok) {
      expect(invalidLookup.httpStatus).toBe(400);
      expect(invalidLookup.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects prototype-pollution own keys (__proto__, constructor, prototype) and enforces strict parsers', async () => {
    const protoPayload = JSON.parse(
      '{"kind":"personal","__proto__":{"polluted":true}}',
    ) as unknown;
    const ctorPayload = JSON.parse(
      '{"kind":"project","projectId":"p1","constructor":{"x":1}}',
    ) as unknown;
    const nestedPrototype = JSON.parse(
      '{"nested":[{"prototype":{"x":1}}]}',
    ) as unknown;

    expect(parseWb30JsonSafe('{"__proto__":{"admin":true}}').ok).toBe(false);
    expect(parseWb30JsonSafe('{"a":{"constructor":{}}}').ok).toBe(false);
    expect(parseWb30JsonSafe('{"a":[{"prototype":{}}]}').ok).toBe(false);
    expect(assertNoForbiddenKeys(nestedPrototype).ok).toBe(false);

    expect(parseSpace(protoPayload).ok).toBe(false);
    expect(parseSpace(ctorPayload).ok).toBe(false);
    // Personal space must NOT carry empty projectId; project space must carry valid projectId.
    expect(parseSpace({ kind: 'personal', projectId: '' }).ok).toBe(false);
    expect(parseSpace({ kind: 'project', projectId: '' }).ok).toBe(false);
    expect(parseSpace({ kind: 'project', projectId: '   ' }).ok).toBe(false);
    expect(parseSpace({ kind: 'personal' }).ok).toBe(true);
    expect(parseSpace({ kind: 'project', projectId: 'buycn-01' }).ok).toBe(true);

    // Ref & Cmd parsers
    const validRef = parseRef({
      space: { kind: 'project', projectId: 'buycn-01' },
      botId: 'bot-chief',
      conversationId: 'conv-1',
      messageId: 'msg-1',
      revision: 'rev-1',
    });
    expect(validRef.ok).toBe(true);
    expect(
      parseRef({
        space: { kind: 'personal' },
        botId: 'bot-1',
        conversationId: 'conv-1',
        messageId: 'msg-1',
        revision: 'rev-1',
        extra: 'nope',
      }).ok,
    ).toBe(false);

    const validCmd = parseCmd({
      operationId: 'op-123',
      space: { kind: 'personal' },
      expectedRevision: null,
      expectedPolicyEpoch: 1,
    });
    expect(validCmd.ok).toBe(true);
    expect(
      parseCmd(
        JSON.parse(
          '{"operationId":"op-1","space":{"kind":"personal"},"expectedRevision":null,"expectedPolicyEpoch":1,"__proto__":{"evil":1}}',
        ),
      ).ok,
    ).toBe(false);

    // ISO date validation
    expect(parsePositiveIsoDate('2026-12-31').ok).toBe(true);
    expect(parsePositiveIsoDate('2026-02-30').ok).toBe(false);
    expect(parsePositiveIsoDate('2026-13-01').ok).toBe(false);
    expect(parsePositiveIsoDate('0000-01-01').ok).toBe(false);
    expect(parsePositiveIsoDate('-2026-12-31').ok).toBe(false);

    // Canonical JSON & SHA-256 determinism + forbidden key throw
    const h1 = sha256Hex(canonicalizeJson({ z: [1, { b: 2, a: 3 }], a: true }));
    const h2 = sha256Hex(canonicalizeJson({ a: true, z: [1, { a: 3, b: 2 }] }));
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(() => canonicalizeJson(protoPayload)).toThrow(/Forbidden key/);
    expect(() => canonicalizeJson({ bad: Number.NaN })).toThrow(/Non-finite/);

    // executeIdempotentCommand rejects prototype-polluted payload with 400 VALIDATION_ERROR
    const host = createInMemoryWb30CoreHost();
    const actor = makeActor();
    host.grantActor(actor);
    const pollutedCmdRes = await executeIdempotentCommand({
      actor,
      action: 'wb30.test.pollute',
      cmd: {
        operationId: 'op-pollute-1',
        space: { kind: 'personal' },
        expectedRevision: null,
        expectedPolicyEpoch: actor.policyEpoch,
      },
      payload: nestedPrototype,
      authorize: host.authorizeActor,
      operationStore: host.operationStore,
      auditStore: host.auditStore,
      outboxStore: host.outboxStore,
      clock: host.clock,
      transactionRunner: host.transactionRunner,
      execute: async () => ({
        ok: true,
        resourceId: 'never',
        revision: 'rev-1',
        buildData: (receipt) => ({ receipt }),
      }),
    });
    expect(pollutedCmdRes.ok).toBe(false);
    if (!pollutedCmdRes.ok) {
      expect(pollutedCmdRes.httpStatus).toBe(400);
      expect(pollutedCmdRes.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces WB30 route prefix, rejects duplicate/colliding patterns, and parses :param segments cleanly', () => {
    const router = new Wb30RouterRegistry();
    const noop = async () => wb30Ok({ ok: true });

    // Reject outside prefix
    expect(() =>
      router.register({
        slice: 'thread',
        method: 'GET',
        pattern: '/api/v1/conversations',
        requiresWriteAccess: false,
        summary: 'invalid prefix',
        handler: noop,
      }),
    ).toThrow(/must start with/);

    // Reject forbidden param name
    expect(() =>
      router.register({
        slice: 'thread',
        method: 'GET',
        pattern: '/api/plane1/ip01/wb30/items/:__proto__',
        requiresWriteAccess: false,
        summary: 'forbidden param',
        handler: noop,
      }),
    ).toThrow(/Invalid parameter name/);

    // Register valid routes (static + parameterized)
    router.register({
      slice: 'thread',
      method: 'POST',
      pattern: '/api/plane1/ip01/wb30/conversations/:cid/turns',
      requiresWriteAccess: true,
      summary: 'Create turn',
      handler: noop,
    });
    router.register({
      slice: 'evidence',
      method: 'GET',
      pattern: '/api/plane1/ip01/wb30/messages/:mid/evidence',
      requiresWriteAccess: false,
      summary: 'Get evidence',
      handler: noop,
    });
    router.register({
      slice: 'directory',
      method: 'GET',
      pattern: '/api/plane1/ip01/wb30/bots/templates',
      requiresWriteAccess: false,
      summary: 'Static templates route',
      handler: noop,
    });
    router.register({
      slice: 'directory',
      method: 'GET',
      pattern: '/api/plane1/ip01/wb30/bots/:id',
      requiresWriteAccess: false,
      summary: 'Get bot by id',
      handler: noop,
    });

    // Duplicate exact pattern blocked
    expect(() =>
      router.register({
        slice: 'thread',
        method: 'POST',
        pattern: '/api/plane1/ip01/wb30/conversations/:cid/turns',
        requiresWriteAccess: true,
        summary: 'Duplicate',
        handler: noop,
      }),
    ).toThrow(/collision/);

    // Structurally colliding param name blocked (:botId vs :id)
    expect(() =>
      router.register({
        slice: 'directory',
        method: 'GET',
        pattern: '/api/plane1/ip01/wb30/bots/:botId',
        requiresWriteAccess: false,
        summary: 'Structural collision',
        handler: noop,
      }),
    ).toThrow(/collision/);

    const turnMatch = router.match(
      'POST',
      '/api/plane1/ip01/wb30/conversations/conv-42/turns',
    );
    expect(turnMatch).not.toBeNull();
    expect(turnMatch?.params).toEqual({ cid: 'conv-42' });
    expect(turnMatch?.spec.slice).toBe('thread');

    const evMatch = router.match(
      'GET',
      '/api/plane1/ip01/wb30/messages/msg%3A001/evidence',
    );
    expect(evMatch?.params).toEqual({ mid: 'msg:001' });

    // Static segment wins over :id
    const staticMatch = router.match('GET', '/api/plane1/ip01/wb30/bots/templates');
    expect(staticMatch?.spec.pattern).toBe('/api/plane1/ip01/wb30/bots/templates');

    const paramMatch = router.match('GET', '/api/plane1/ip01/wb30/bots/bot-chief');
    expect(paramMatch?.spec.pattern).toBe('/api/plane1/ip01/wb30/bots/:id');
    expect(paramMatch?.params).toEqual({ id: 'bot-chief' });

    // Path traversal segment rejected
    expect(router.match('GET', '/api/plane1/ip01/wb30/bots/..')).toBeNull();
    expect(router.list()).toHaveLength(4);
  });

  it('validates schema.sql is strictly append-only DDL with zero destructive statements', () => {
    const sqlPath = path.join(CORE_SRC_DIR, 'schema.sql');
    const rawSql = fs.readFileSync(sqlPath, 'utf8');
    const strippedSql = rawSql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_operations\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_audit\b/i);
    expect(strippedSql).toMatch(/CREATE TABLE IF NOT EXISTS wb30_outbox\b/i);
    expect(strippedSql).toMatch(/CREATE INDEX IF NOT EXISTS\b/i);
    expect(strippedSql).toMatch(
      /UNIQUE\s*\(\s*tenant_id\s*,\s*actor_id\s*,\s*operation_id\s*\)/i,
    );
    expect(strippedSql).toMatch(/UNIQUE\s*\(\s*operation_id\s*,\s*seq\s*\)/i);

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
  });

  it('drives OfflineExecutor stopping state machine (stopping -> stopped / stop_failed / completed) with realModelCalls === 0', async () => {
    const host = createInMemoryWb30CoreHost({
      initialIso: '2026-12-31T01:30:00.000Z',
    });
    expect(host.clock.timezone).toBe('Asia/Shanghai');
    expect(host.clock.todayDateString()).toBe('2026-12-31');
    expect(host.executor.realModelCalls).toBe(0);

    const baseRef = {
      space: { kind: 'project', projectId: 'proj-buycn' } as const,
      botId: 'bot-chief',
      conversationId: 'conv-1',
      messageId: 'msg-1',
      revision: 'rev-1',
    };

    // Path A: running -> stopping (stopReceiptId === null) -> stopped (persistent stopReceiptId & 137 tokens)
    const runA = await host.executor.startRun({
      runId: 'run-stop-ok',
      requestId: 'req-stop-ok',
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      ref: baseRef,
      configuredModelId: 'gemini-4-neon',
      promptText: 'Summarize rows 2:4',
      contextMessageIds: ['msg-1'],
      contextSelections: [
        {
          attachmentId: 'att-1',
          fileRevision: 'frev-1',
          sheet: '报名汇总',
          range: { kind: 'rows', from: 2, to: 4 },
        },
      ],
      knowledgeRefs: [],
      noTransfer: false,
    });
    expect(runA.state).toBe('running');
    expect(runA.actualExecutionChannel).toBe('offline-stub');
    expect(runA.stopReceiptId).toBeNull();

    const stoppingA = await host.executor.requestStop('run-stop-ok', {
      operationId: 'op-stop-a',
      reason: 'user_cancelled',
    });
    expect(stoppingA.ok).toBe(true);
    if (stoppingA.ok) {
      expect(stoppingA.data.state).toBe('stopping');
      expect(stoppingA.data.stopReceiptId).toBeNull();
    }

    host.clock.advanceMs(500);
    const stoppedA = host.executor.completeStop('run-stop-ok');
    expect(stoppedA.state).toBe('stopped');
    expect(stoppedA.stopReceiptId).toMatch(/^stop_[a-f0-9]{24}$/);
    expect(stoppedA.usage.state).toBe('confirmed');
    if (stoppedA.usage.state === 'confirmed') {
      expect(stoppedA.usage.totalTokens).toBe(137);
    }

    // Path B: running -> stopping -> stop_failed
    await host.executor.startRun({
      runId: 'run-stop-fail',
      requestId: 'req-stop-fail',
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      ref: baseRef,
      configuredModelId: 'gemini-4-neon',
      promptText: 'Check quotes',
      contextMessageIds: [],
      contextSelections: [],
      knowledgeRefs: [],
      noTransfer: true,
    });
    await host.executor.requestStop('run-stop-fail', {
      operationId: 'op-stop-b',
      reason: 'timeout',
    });
    const stopFailedB = host.executor.failStop('run-stop-fail', 'worker_unreachable');
    expect(stopFailedB.state).toBe('stop_failed');
    expect(stopFailedB.stopReceiptId).toBeNull();
    expect(stopFailedB.failureReason).toBe('worker_unreachable');

    // Path C: completion wins race while stopping -> stays completed
    await host.executor.startRun({
      runId: 'run-race-complete',
      requestId: 'req-race-complete',
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      ref: baseRef,
      configuredModelId: 'gemini-4-neon',
      promptText: 'Fast run',
      contextMessageIds: [],
      contextSelections: [],
      knowledgeRefs: [],
      noTransfer: false,
    });
    await host.executor.requestStop('run-race-complete', {
      operationId: 'op-stop-c',
      reason: 'late_cancel',
    });
    const completedC = host.executor.completeRun('run-race-complete');
    expect(completedC.state).toBe('completed');
    expect(completedC.stopReceiptId).toBeNull();

    // Restart preserves stopReceiptId and observed request inputs
    const restarted = createInMemoryWb30CoreHost({
      snapshot: host.serializeSnapshot(),
    });
    const persistedA = await restarted.executor.getRun('run-stop-ok');
    expect(persistedA?.state).toBe('stopped');
    expect(persistedA?.stopReceiptId).toBe(stoppedA.stopReceiptId);
    expect(restarted.executor.listObservedRequests()).toHaveLength(3);
    expect(host.executor.realModelCalls).toBe(0);
    expect(restarted.executor.realModelCalls).toBe(0);

    const clock = new FixedClock('2026-12-31T16:30:00.000Z');
    // 16:30 UTC on Dec 31 is 00:30 CST on Jan 1 in Asia/Shanghai.
    expect(clock.todayDateString()).toBe('2027-01-01');
  });

  it('sanitizes wb30_audit metadata to strip credentials and private chat bodies while preserving safe metadata', async () => {
    const host = createInMemoryWb30CoreHost();
    const actor = makeActor();
    host.grantActor(actor, { allowedProjectIds: ['proj-1'] });

    const secretApiKey = 'sk-super-secret-value-999999';
    const secretBearer = 'Bearer eyJ_TOP_SECRET_JWT_TOKEN';
    const privateChatText = 'PRIVATE_SALARY_DISCUSSION_DO_NOT_LOG';
    const privateExcerpt = 'PRIVATE_EXCERPT_DO_NOT_LOG';

    const sanitizedStandalone = sanitizeWb30AuditMetadata({
      botId: 'bot-1',
      totalTokens: 137,
      apiKey: secretApiKey,
      authorization: secretBearer,
      text: privateChatText,
      selectedExcerpt: privateExcerpt,
      note: `Header leaked ${secretBearer}`,
    });
    expect(sanitizedStandalone.botId).toBe('bot-1');
    expect(sanitizedStandalone.totalTokens).toBe(137);
    expect(sanitizedStandalone).not.toHaveProperty('apiKey');
    expect(sanitizedStandalone).not.toHaveProperty('authorization');
    expect(sanitizedStandalone).not.toHaveProperty('text');
    expect(sanitizedStandalone).not.toHaveProperty('selectedExcerpt');
    expect(String(sanitizedStandalone.note)).not.toContain('eyJ_TOP_SECRET_JWT_TOKEN');

    const res = await host.executeCommand({
      actor,
      action: 'wb30.thread.message',
      cmd: {
        operationId: 'op-audit-sanitize-1',
        space: { kind: 'project', projectId: 'proj-1' },
        expectedRevision: null,
        expectedPolicyEpoch: actor.policyEpoch,
      },
      payload: {
        text: privateChatText,
        apiKey: secretApiKey,
      },
      auditMetadata: {
        botId: 'bot-1',
        text: privateChatText,
        password: 'super-password-123',
        sessionToken: 'sess_token_12345',
        nested: {
          systemPrompt: 'SECRET_PROMPT_BODY',
          selectedExcerpt: privateExcerpt,
          safeTag: 'meta-ok',
        },
      },
      execute: async () => ({
        ok: true,
        resourceId: 'msg-1',
        revision: 'rev-1',
        buildData: (receipt) => ({ receipt }),
        auditMetadata: {
          totalTokens: 137,
          firstMessage: { text: privateChatText },
        },
      }),
    });
    expect(res.ok).toBe(true);

    const audits = await host.auditStore.listByTenant(actor.tenantId, {
      operationId: 'op-audit-sanitize-1',
    });
    expect(audits).toHaveLength(1);
    const serializedAudit = JSON.stringify(audits[0]);
    expect(serializedAudit).not.toContain(secretApiKey);
    expect(serializedAudit).not.toContain('super-password-123');
    expect(serializedAudit).not.toContain('sess_token_12345');
    expect(serializedAudit).not.toContain(privateChatText);
    expect(serializedAudit).not.toContain(privateExcerpt);
    expect(serializedAudit).not.toContain('SECRET_PROMPT_BODY');
    expect(audits[0]?.metadata.botId).toBe('bot-1');
    expect(audits[0]?.metadata.totalTokens).toBe(137);
  });

  it('maintains strict commercial build isolation with zero imports from features/** or app/**', () => {
    const tsFiles = fs
      .readdirSync(CORE_SRC_DIR)
      .filter((name) => name.endsWith('.ts'));
    expect(tsFiles.sort()).toEqual([
      'contracts.ts',
      'idempotency.ts',
      'index.ts',
      'ports.ts',
      'schema.ts',
      'system-clock.ts',
      'test-harness.ts',
    ]);

    for (const file of tsFiles) {
      const src = fs.readFileSync(path.join(CORE_SRC_DIR, file), 'utf8');
      expect(src, `${file} must not import features/`).not.toMatch(
        /from\s+['"][^'"]*(?:@features\/|\/features\/|\.\.\/features\/)/,
      );
      expect(src, `${file} must not import app/`).not.toMatch(
        /from\s+['"][^'"]*(?:\/app\/|\.\.\/app\/)/,
      );
    }
  });
});
