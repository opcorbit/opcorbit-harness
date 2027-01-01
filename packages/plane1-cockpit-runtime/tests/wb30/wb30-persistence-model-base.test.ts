/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLANE1_SESSION_TOKEN_HEADER } from '../../src/client-types.ts';
import { Plane1RuntimeServer } from '../../src/server.ts';
import { sha256Hex } from '../../src/wb30/core/schema.ts';
import {
  WB30_ROUTE_PREFIX,
  createInMemoryWb30CoreHost,
  createWb30Runtime,
  type Wb30ActorContext,
  type Wb30Result,
  type Wb30Runtime,
  type Wb30RuntimeOptions,
} from '../../src/wb30/index.ts';

const tenantId = 'tenant-base';
const botId = 'bot-base';
const actor: Wb30ActorContext = {
  tenantId, actorId: 'owner-base', role: 'owner', deploymentId: 'local-base',
  bootGeneration: 1, policyEpoch: 1, controlEpoch: 1,
};
const space = { kind: 'project', projectId: 'project-base' } as const;
const personal = { kind: 'personal' } as const;
const connection = {
  tenantId, connectionId: 'conn-byos-grok', label: 'Grok',
  executionChannel: 'byos_internal_self_use', supportedModelIds: ['grok-4.7'],
  allowedSpaces: [space], allowedBillingOwners: ['team'], supportedCurrencies: ['CNY'],
} as const;
const offline = { ...connection, connectionId: 'conn-offline', executionChannel: 'offline-stub' } as const;
const base = { space, expectedRevision: null, expectedPolicyEpoch: 1 };
const reservation = {
  ...base, botId, operationId: 'op-reserve', runId: 'run-base', requestId: 'request-base',
  expectedRevision: 'modelrev-1', estimatedCostCents: 7, currency: 'CNY',
  actualExecutionChannel: connection.executionChannel, actualModelVersion: 'grok-4.7',
};
let stateFile: string;

beforeEach(() => {
  stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wb30-base-')), 'state.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(path.dirname(stateFile), { recursive: true, force: true });
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

function boot(options: Wb30RuntimeOptions = {}, binding: typeof connection | typeof offline = offline) {
  const runtime = createWb30Runtime({
    initialIso: new Date().toISOString(), stateFile, estimateRunCostCents: () => 7, ...options,
  });
  runtime.host.grantActor(actor, { allowedProjectIds: [space.projectId] });
  const bot = {
    tenantId, botId, ownerActorId: actor.actorId, space, allowedSpaces: [space, personal],
    name: 'Base bot', defaultModelId: 'grok-4.7', policyEpoch: 1,
  };
  runtime.directoryStore.seedBot({ ...bot, lifecycle: 'active', runtime: 'idle', responsibility: 'Verify', systemPrompt: 'Check.' });
  runtime.roleStore.seedRole({
    ...bot, roleLabel: 'Verifier', description: 'Verify', instruction: 'Check.', createdByActorId: actor.actorId,
  });
  runtime.modelStore.seedConnection(connection);
  runtime.modelStore.seedConnection(binding);
  runtime.modelStore.seedBotModel({
    ...bot, connectionId: binding.connectionId, billingOwner: 'team', currency: 'CNY', budgetCents: 100,
  });
  runtime.modelStore.seedOwnerBudget({ tenantId, billingOwner: 'team', currency: 'CNY', limitCents: 100 });
  runtime.flushSnapshot();
  return runtime;
}

function success<T>(result: Wb30Result<T>) {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

function command(method: string, route: string, operationId: string, fields: object) {
  return { method, pathname: WB30_ROUTE_PREFIX + route, actor, body: { ...base, operationId, ...fields } };
}

function create(operationId: string) {
  return command('POST', '/bots', operationId, {
    mode: 'blank', config: { name: 'New ' + operationId, responsibility: 'Verify', systemPrompt: 'Check.', outputFormat: 'List' },
  });
}

function patchRole(operationId: string, id = botId, revision = 'botrev-1') {
  return command('PATCH', `/bots/${id}/role`, operationId, {
    expectedRevision: revision, expectedBotRevision: revision,
    draft: { name: 'Updated bot', description: 'Review', instruction: 'Review.', roleLabel: 'Reviewer' },
    changeLabel: 'Update instructions',
  });
}

function conversation(operationId: string) {
  return command('POST', '/conversations', operationId, {
    botId, draftId: `draft-${operationId}`, modelRevision: 'modelrev-1',
    firstMessage: { text: 'Check persistence.', attachmentIds: [], quoteRefs: [] },
  });
}

// Keep actual fsync and disk reads. Only the selected publication fails.
function publications(failAt?: number, onFirstPublish?: () => void) {
  const rename = fs.renameSync;
  let count = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === stateFile && ++count === failAt) {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    rename(from, to);
    if (to === stateFile && count === 1) onFirstPublish?.();
  });
  return () => count;
}

function partitions(runtime: Wb30Runtime, id: string) {
  return Promise.all([
    runtime.roleStore.getRole(tenantId, id), runtime.accessStore.getBotAccess(tenantId, id),
    runtime.modelStore.getBotModel(tenantId, id), runtime.knowledgeStore.getBot(tenantId, id),
  ]);
}

describe('WB30 transaction lifetime and partition replay', () => {
  it.each(['model-rsv', 'role-rsv', 'role-usg'])('finishes three competing writes with the derived %s key', async (route) => {
    const host = createInMemoryWb30CoreHost();
    const operationId = 'conversation-owner';
    const id = (prefix: string, seed: string) => prefix + '_' + sha256Hex(seed).slice(0, 20);
    const conversationId = id('conv', [tenantId, actor.actorId, operationId, 'conv'].join(':'));
    const messageId = id('msg', [conversationId, 1, operationId].join(':'));
    const runId = id('run', [conversationId, messageId, operationId].join(':'));
    const requestId = id('req', [tenantId, runId, operationId].join(':'));
    const derived = 'op_' + route.slice(-3) + '_' + sha256Hex(operationId + ':' + requestId).slice(0, 24);
    const entered = barrier();
    const resume = barrier();
    const contender = barrier();
    let paused = false;
    const runtime = boot({ host, authorize: async (who, scope) => {
      // Hold the real conversation transaction at the bot policy check, before reserve.
      if (paused) contender.resolve();
      else if ((await host.operationStore.get({ tenantId, actorId: actor.actorId, operationId }))?.state === 'pending') {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      return host.authorizeActor(who, scope);
    } });
    const sessionToken = crypto.randomUUID();
    const server = new Plane1RuntimeServer({
      host: '127.0.0.1', port: 0, tenantId, defaultActorId: actor.actorId, sessionToken,
      enableWb30: true, wb30: runtime, wb30ProjectId: space.projectId,
      wb30ActorTokens: { [sessionToken]: { actor, allowedProjectIds: [space.projectId] } },
    });
    const { url } = await server.start();
    const signal = AbortSignal.timeout(3000);
    const send = async ({ method, pathname, body }: ReturnType<typeof command>) => {
      const response = await fetch(new URL(pathname, url), {
        method, signal, headers: { [PLANE1_SESSION_TOKEN_HEADER]: sessionToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      expect(result).toMatchObject({ ok: true });
      return response.status;
    };
    try {
      const first = send(conversation(operationId));
      await Promise.race([entered.promise, first]);
      const direct = route === 'model-rsv';
      const second = direct
        ? runtime.model.reserveBudget(actor, { ...reservation, operationId: derived, actualExecutionChannel: 'offline-stub' })
          .then((result) => result.httpStatus)
        : send(patchRole(derived));
      await Promise.race([contender.promise, second]);
      await setImmediate(); // let the competing operation acquire its key and queue behind the conversation
      resume.resolve();
      const third = send(patchRole('independent', botId, direct ? 'botrev-1' : 'botrev-2'));
      expect(await Promise.all([first, second, third])).toEqual([201, direct ? 201 : 200, 200]);
      const restart = createWb30Runtime({ stateFile });
      expect(restart.thread.captureSnapshot().runs).toMatchObject([{ requestId, runId }]);
      const state = restart.modelStore.captureSnapshot();
      expect(state.budgetReservations).toHaveLength(direct ? 2 : 1);
      expect(state.usageLedger).toMatchObject([{ requestId, runId }]);
      const events = await restart.host.outboxStore.listByOperation(tenantId, operationId);
      expect(events.map((e) => e.eventType)).toEqual([
        'wb30.thread.conversation.created', 'wb30.thread.run.started', 'wb30.budget.reserved', 'wb30.usage.ledger.recorded',
      ]);
      expect(await restart.host.outboxStore.listByOperation(tenantId, derived)).toMatchObject([
        { eventType: direct ? 'wb30.budget.reserved' : 'wb30.role.revision.updated' },
      ]);
      expect(await restart.dispatch(conversation(operationId))).toMatchObject({ ok: true, replayed: true });
      expect(restart.modelStore.captureSnapshot()).toEqual(state);
      expect(await restart.host.outboxStore.listByOperation(tenantId, operationId)).toEqual(events);
      expect(await restart.host.auditStore.listByTenant(tenantId, { operationId })).toMatchObject([
        { action: 'wb30.model.budget.reserve' }, { action: 'wb30.model.ledger.record' },
        { action: 'wb30.thread.conversation.create' },
      ]);
    } finally {
      resume.resolve();
      await server.stop();
    }
  }, 6000);

  it.each(['create', 'model'])('takes the operation lock before txQueue for %s and independent writes', async (route) => {
    const runtime = boot();
    expect(runtime.listRoutes()).toHaveLength(47);
    const first = route === 'create' ? create('shared') : command('PATCH', `/bots/${botId}/model`, 'shared', {
      expectedRevision: 'modelrev-1', expectedModelRevision: 'modelrev-1', defaultModelId: 'grok-4.7',
      connectionId: connection.connectionId, billingOwner: 'team', currency: 'CNY', budgetCents: 90, unavailablePolicyId: 'ask',
    });
    const a = runtime.dispatch(first);
    const b = runtime.dispatch(patchRole('shared'));
    await setImmediate();
    const c = runtime.dispatch(patchRole('independent'));
    const results = await Promise.all([a, b, c]);
    expect(results[0]).toMatchObject({ ok: true, httpStatus: route === 'create' ? 201 : 200 });
    expect(results[1]).toMatchObject({ httpStatus: 409, error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } });
    expect(results[2]).toMatchObject({ ok: true, httpStatus: 200 });
  }, 2000);

  it.each(['create', 'copy'])('repairs missing %s partitions on replay after the second rename fails', async (route) => {
    const runtime = boot();
    const source = success(await runtime.dispatch(create('source'))) as { bot: { botId: string; botRevision: string } };
    const request = route === 'create' ? create('target') :
      command('POST', `/bots/${source.bot.botId}/copy`, 'target', {
        expectedRevision: source.bot.botRevision, targetSpace: { ...space }, name: 'Copied bot', inheritance: 'structure_only',
      });
    const writes = publications(2);
    await expect(runtime.dispatch(request)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(writes()).toBe(2);
    const restart = createWb30Runtime({ stateFile });
    const committed = success(await restart.lookupOperation(actor, 'target'));
    expect(committed.state).toBe('committed');
    if (committed.state !== 'committed') throw new Error('Missing committed operation');
    const id = committed.receipt.resourceId;
    expect(await partitions(runtime, id)).toEqual([null, null, null, null]);
    expect(await partitions(restart, id)).toEqual([null, null, null, null]);
    expect(await restart.dispatch(request)).toMatchObject({ ok: true, replayed: true });
    const restored = await partitions(createWb30Runtime({ stateFile }), id);
    for (const part of restored) expect(part).toMatchObject({ botId: id });
    if (route === 'copy') {
      expect(restored[1]).toMatchObject({ baseGrantIds: [], locations: [], copiedFromBotId: source.bot.botId });
      expect(restored[1]?.tools.length).toBeGreaterThan(0);
      expect(restored[1]?.tools.every((tool) => tool.mode === 'deny')).toBe(true);
    }
    // Replay may happen long after the bot was edited. A fresh copy here would drop this change.
    const access = restored[1]!;
    await restart.accessStore.saveBotAccess({ ...access, permissionRevision: 'perm-v2', permissionVersion: 2 });
    restart.flushSnapshot();
    const before = await partitions(restart, id);
    const published = writes();
    expect(await restart.dispatch(request)).toMatchObject({ ok: true, replayed: true });
    expect(writes()).toBe(published);
    expect(await partitions(restart, id)).toEqual(before);
    expect(await partitions(createWb30Runtime({ stateFile }), id)).toEqual(before);
  });

  it('persists all four zero-grant copy partitions when the actor is revoked after the directory commit', async () => {
    const runtime = boot();
    const { bot } = success(await runtime.dispatch(create('before-revoke'))) as { bot: { botId: string; botRevision: string } };
    const source = (await runtime.accessStore.getBotAccess(tenantId, bot.botId))!;
    expect(source.baseGrantIds.length).toBeGreaterThan(0);
    expect(source.skills.some((s) => s.enabled)).toBe(true);
    const request = command('POST', `/bots/${bot.botId}/copy`, 'copy-revoke', {
      expectedRevision: bot.botRevision, targetSpace: { ...space }, name: 'Revoked copy', inheritance: 'structure_only',
    });
    const writes = publications(undefined, () => runtime.host.revokeActor(tenantId, actor.actorId));
    const result = await runtime.dispatch(request);
    expect(result).toMatchObject({ ok: true, httpStatus: 201 });
    expect(writes()).toBe(2);
    const id = (success(result) as { bot: { botId: string } }).bot.botId;
    const restart = createWb30Runtime({ stateFile });
    expect(restart.host.isActorRevoked(tenantId, actor.actorId)).toBe(true);
    const restored = await partitions(restart, id);
    for (const part of restored) expect(part).toMatchObject({ botId: id });
    expect(restored[1]).toEqual({
      botId: id, tenantId, ownerActorId: actor.actorId, permissionVersion: 1, permissionRevision: 'perm-v1',
      policyEpoch: actor.policyEpoch, copiedFromBotId: bot.botId, updatedByActorId: actor.actorId,
      skills: source.skills.map((s) => ({ ...s, enabled: false })),
      tools: source.tools.map((t) => ({ ...t, mode: 'deny', ceilingMode: 'deny' })),
      locations: [], baseGrantIds: [], createdAt: expect.any(String), updatedAt: expect.any(String),
    });
    expect(await restart.dispatch(request)).toMatchObject({ httpStatus: 403, error: { code: 'ACTOR_REVOKED' } });
  });

  it('creates a zero-grant B2 partition even for a legacy directory-only source', async () => {
    const runtime = boot();
    expect(await runtime.accessStore.getBotAccess(tenantId, botId)).toBeNull();
    const request = command('POST', `/bots/${botId}/copy`, 'legacy-copy', {
      expectedRevision: 'botrev-1', targetSpace: { ...space }, name: 'Legacy copy', inheritance: 'structure_only',
    });
    const { bot } = success(await runtime.dispatch(request)) as { bot: { botId: string } };
    const restored = await partitions(createWb30Runtime({ stateFile }), bot.botId);
    for (const part of restored) expect(part).toMatchObject({ botId: bot.botId });
    expect(restored[1]).toMatchObject({ tools: [], skills: [], baseGrantIds: [], locations: [], copiedFromBotId: botId });
  });

  it.each(['access', 'knowledge'])('repairs %s after ENOSPC and never reverts a newer revision', async (route) => {
    const runtime = boot();
    const { bot } = success(await runtime.dispatch(create('source'))) as { bot: { botId: string } };
    const access = route === 'access';
    runtime.accessStore.setProjectPolicy({ tenantId, space, toolModes: {}, allowedBotIds: [bot.botId] });
    const revision = (n: number) => access ? (n === 1 ? 'permrev-1' : `perm-v${n}`) : `kbrev-${n}`;
    const field = access ? 'permissionRevision' : 'knowledgeRevision';
    const patch = (n: number) => command('PATCH', `/bots/${bot.botId}/${route}`, `patch-${n}`, {
      expectedRevision: revision(n),
      ...(access ? {
        expectedPermissionRevision: revision(n), skillChanges: [{ skillId: 'compare', enabled: n === 1 }],
        toolChanges: [], locationSpaces: [{ ...space }],
      } : { expectedKnowledgeRevision: revision(n), libraryRefs: [] }),
    });
    const directoryRevision = async () => (await runtime.directoryStore.getBot(tenantId, bot.botId))?.[field];
    const writes = publications(2);
    await expect(runtime.dispatch(patch(1))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await directoryRevision()).toBe(revision(1));
    expect(await runtime.dispatch(patch(1))).toMatchObject({ ok: true, replayed: true });
    expect(await directoryRevision()).toBe(revision(2));
    success(await runtime.dispatch(patch(2)));
    const published = writes();
    expect(await runtime.dispatch(patch(1))).toMatchObject({ ok: true, replayed: true });
    expect(writes()).toBe(published);
    expect(await directoryRevision()).toBe(revision(3));
    expect((await createWb30Runtime({ stateFile }).directoryStore.getBot(tenantId, bot.botId))?.[field]).toBe(revision(3));
  });

  it('rolls back the operation, nested budget, usage, executor, audit and slices on first ENOSPC', async () => {
    const runtime = boot();
    const before = runtime.serializeSnapshot();
    const writes = publications(1);
    const request = conversation('atomic');
    await expect(runtime.dispatch(request)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(runtime.serializeSnapshot()).toBe(before);
    expect(fs.readFileSync(stateFile, 'utf8')).toBe(before);
    expect(fs.readdirSync(path.dirname(stateFile))).toEqual(['state.json']);
    expect(success(await runtime.lookupOperation(actor, 'atomic')).state).toBe('unknown');
    expect(await runtime.dispatch(request)).toMatchObject({ ok: true, httpStatus: 201, replayed: false });
    expect(writes()).toBe(2);
    expect(success(await createWb30Runtime({ stateFile }).lookupOperation(actor, 'atomic')).state).toBe('committed');
  });

  it('never publishes a pending transaction on an unrelated validation error', async () => {
    const entered = barrier();
    const resume = barrier();
    const runtime = boot({ beforeBudgetReserveCommit: () => { entered.resolve(); return resume.promise; } });
    const writes = publications();
    const pending = runtime.dispatch(conversation('in-flight'));
    await Promise.race([entered.promise, pending.then(success)]);
    expect(success(await runtime.lookupOperation(actor, 'in-flight')).state).toBe('pending');
    const invalid = await runtime.dispatch(command('POST', '/bots', 'invalid', { mode: 'invalid' }));
    expect(invalid.ok).toBe(false);
    expect(writes()).toBe(0);
    expect(success(await createWb30Runtime({ stateFile }).lookupOperation(actor, 'in-flight')).state).toBe('unknown');
    resume.resolve();
    success(await pending);
    expect(writes()).toBe(1);
  });

  it('queues an inherited .then after expiry behind a rollback and persists its independent write', async () => {
    const host = createInMemoryWb30CoreHost();
    const original = host.transactionRunner;
    const run = original.runInTransaction;
    const gate = barrier();
    let later!: Promise<Wb30Result<unknown>>;
    let finished = false;
    const runtime = boot({ host, beforeBudgetReserveCommit: async () => {
      later = gate.promise.then(() => runtime.dispatch(patchRole('delayed'))).finally(() => { finished = true; });
    } });
    expect(runtime.host).toBe(host);
    expect(runtime.host.transactionRunner).toBe(original);
    expect(runtime.host.transactionRunner.runInTransaction).toBe(run);
    success(await runtime.model.reserveBudget(actor, reservation));
    const writes = publications();
    const entered = barrier();
    const rollback = barrier();
    const held = host.transactionRunner.runInTransaction(async () => {
      entered.resolve();
      await rollback.promise;
      throw new Error('rollback');
    });
    await entered.promise;
    gate.resolve();
    await setImmediate();
    expect(finished).toBe(false);
    expect(writes()).toBe(0);
    rollback.resolve();
    await expect(held).rejects.toThrow('rollback');
    success(await later);
    expect(writes()).toBe(1);
    const restart = createWb30Runtime({ stateFile });
    expect(success(await restart.lookupOperation(actor, 'delayed')).state).toBe('committed');
    expect((await restart.roleStore.getRole(tenantId, botId))?.botRevision).toBe('botrev-2');
  });

  it('queues an out-of-transaction denied audit behind a rollback', async () => {
    const runtime = boot();
    const reader = { ...actor, actorId: 'reader', role: 'readonly' } as const;
    runtime.host.grantActor(reader, { allowedProjectIds: [space.projectId] });
    const gate = barrier();
    const held = runtime.host.transactionRunner.runInTransaction(async () => {
      await gate.promise;
      throw new Error('rollback');
    });
    const writes = publications();
    const denial = runtime.dispatch({ ...patchRole('read-only'), actor: reader });
    await setImmediate();
    expect(writes()).toBe(0);
    gate.resolve();
    await expect(held).rejects.toThrow('rollback');
    expect(await denial).toMatchObject({ httpStatus: 403, error: { code: 'READ_ONLY_ROLE' } });
    expect(writes()).toBe(1);
    const restart = createWb30Runtime({ stateFile });
    expect(await restart.host.auditStore.listByTenant(tenantId, { operationId: 'read-only' })).toMatchObject([
      { outcome: 'denied', errorCode: 'READ_ONLY_ROLE' },
    ]);
  });
});

describe('WB30 model execution eligibility', () => {
  it.each([
    ['connection_space_forbidden', {}, personal, 403],
    ['connection_unavailable', { status: 'degraded' }, space, 422],
    ['connection_unavailable', { status: 'unavailable' }, space, 422],
    ['model_not_supported_by_connection', { supportedModelIds: ['other'] }, space, 422],
    ['billing_owner_not_supported_by_connection', { allowedBillingOwners: ['other'] }, space, 422],
    ['currency_not_supported_by_connection', { supportedCurrencies: ['USD'] }, space, 422],
  ] as const)('rejects %s consistently in peek and reserve (%j)', async (reason, changes, target, status) => {
    const runtime = boot({}, connection);
    runtime.modelStore.seedConnection({ ...connection, ...changes });
    const before = runtime.serializeSnapshot();
    expect(await runtime.model.peekExecutionBinding(tenantId, botId, target)).toEqual({
      connectionId: connection.connectionId, configuredModelId: 'grok-4.7', modelRevision: 'modelrev-1',
      executionChannel: connection.executionChannel, connectionAvailable: false, ineligibleReason: reason,
    });
    expect(runtime.serializeSnapshot()).toBe(before);
    expect(await runtime.model.reserveBudget(actor, { ...reservation, space: target })).toMatchObject({
      ok: false, httpStatus: status, error: { details: { reason } },
    });
    expect(runtime.modelStore.getBudgetReservationCount()).toBe(0);
    expect(await runtime.modelStore.getRunSnapshot(tenantId, reservation.runId)).toBeNull();
  });

  it('rejects a degraded BYOS connection on model PATCH without changing the revision', async () => {
    const runtime = boot({}, connection);
    runtime.modelStore.setConnectionStatus(tenantId, connection.connectionId, 'degraded');
    const result = await runtime.dispatch(command('PATCH', `/bots/${botId}/model`, 'patch-degraded', {
      expectedRevision: 'modelrev-1', expectedModelRevision: 'modelrev-1', defaultModelId: 'grok-4.7',
      connectionId: connection.connectionId, billingOwner: 'team', currency: 'CNY', budgetCents: 90, unavailablePolicyId: 'ask',
    }));
    expect(result).toMatchObject({ httpStatus: 422, error: { details: { reason: 'connection_unavailable' } } });
    expect(await runtime.modelStore.getBotModel(tenantId, botId)).toMatchObject({ modelRevision: 'modelrev-1' });
  });

  it('preserves degraded offline execution and rejects a missing connection', async () => {
    const runtime = boot({}, connection);
    runtime.modelStore.seedConnection({ ...connection, executionChannel: 'offline-stub', status: 'degraded' });
    expect(await runtime.model.peekExecutionBinding(tenantId, botId, space)).toMatchObject({ connectionAvailable: true });
    success(await runtime.model.reserveBudget(actor, { ...reservation, actualExecutionChannel: 'offline-stub' }));
    runtime.modelStore.seedBotModel({
      tenantId, botId, space, ownerActorId: actor.actorId, connectionId: 'missing', defaultModelId: 'grok-4.7',
      billingOwner: 'team', currency: 'CNY', budgetCents: 100,
    });
    expect(await runtime.model.peekExecutionBinding(tenantId, botId, space)).toMatchObject({
      executionChannel: null, connectionAvailable: false, ineligibleReason: 'connection_unavailable',
    });
    expect(await runtime.model.reserveBudget(actor, {
      ...reservation, requestId: 'req-new', runId: 'run-new', operationId: 'op-new',
    })).toMatchObject({ httpStatus: 422, error: { details: { reason: 'connection_unavailable' } } });
    expect(runtime.modelStore.getBudgetReservationCount()).toBe(1);
  });

  it.each(['status', 'space'])('rechecks %s after the reserve hook yields', async (change) => {
    const entered = barrier();
    const resume = barrier();
    const runtime = boot({ beforeBudgetReserveCommit: () => { entered.resolve(); return resume.promise; } }, connection);
    expect(await runtime.model.peekExecutionBinding(tenantId, botId, space)).toMatchObject({ connectionAvailable: true });
    const pending = runtime.model.reserveBudget(actor, reservation);
    await Promise.race([entered.promise, pending.then(success)]);
    if (change === 'status') runtime.modelStore.setConnectionStatus(tenantId, connection.connectionId, 'unavailable');
    else runtime.modelStore.seedConnection({ ...connection, allowedSpaces: [personal] });
    resume.resolve();
    const reason = change === 'status' ? 'connection_unavailable' : 'connection_space_forbidden';
    expect(await pending).toMatchObject({ ok: false, httpStatus: change === 'status' ? 422 : 403, error: { details: { reason } } });
    expect(await runtime.model.peekExecutionBinding(tenantId, botId, space)).toMatchObject({ ineligibleReason: reason });
    expect(runtime.modelStore.getBudgetReservationCount()).toBe(0);
    expect(createWb30Runtime({ stateFile }).modelStore.captureSnapshot().runSnapshots).toEqual([]);
  });
});

const release = {
  tenantId, botId, requestId: reservation.requestId, runId: reservation.runId,
  targetRunState: 'failed', reason: 'untrusted-diagnostic',
} as const;

function releaseAudits(runtime: Wb30Runtime) {
  return runtime.host.auditStore.listByTenant(tenantId, { action: 'wb30.model.budget.release' });
}

describe('WB30 system-scoped release and cold-start recovery', () => {
  it.each([1, 2])('serializes duplicate releases without redundant writes when rename %i would fail', async (failAt) => {
    const runtime = boot({}, connection);
    success(await runtime.model.reserveBudget(actor, reservation));
    const writes = publications(failAt);
    const attempt = () => runtime.model.systemReleaseReservationForRun(release);
    const [first, second] = await Promise.allSettled([attempt(), attempt()]);
    expect(first).toMatchObject(failAt === 1
      ? { status: 'rejected', reason: { code: 'ENOSPC' } } : { status: 'fulfilled', value: { ok: true } });
    expect(second).toMatchObject({ status: 'fulfilled', value: { ok: true } });
    expect(writes()).toBe(failAt === 1 ? 2 : 1);
    const restart = createWb30Runtime({ stateFile });
    expect(await releaseAudits(restart)).toHaveLength(1);
    expect(restart.modelStore.captureSnapshot().budgetReservations).toMatchObject([{ state: 'released' }]);
  });

  it('settles confirmed usage under the stop operation and leaves completed runs untouched', async () => {
    const runtime = boot();
    success(await runtime.dispatch(conversation('finish')));
    const { runId, requestId } = runtime.thread.captureSnapshot().runs[0]!;
    runtime.host.executor.completeRun(runId, { costCents: 4, currency: 'CNY' });
    const request = command('POST', `/runs/${runId}/stop`, 'terminal', { reason: 'User requested stop' });
    success(await runtime.dispatch(request));
    const completed = runtime.modelStore.captureSnapshot();
    expect(completed.budgetReservations).toMatchObject([{ state: 'settled', settledCents: 4 }]);
    expect(completed.runSnapshots).toMatchObject([{ runState: 'completed' }]);
    expect(completed.usageLedger).toMatchObject([{ requestId, costCents: 4 }]);
    expect(await runtime.host.outboxStore.listByOperation(tenantId, 'terminal')).toMatchObject([
      { eventType: 'wb30.thread.run.stop_already_terminal' }, { eventType: 'wb30.budget.reconciled' },
    ]);
    const writes = publications(1);
    expect(await runtime.dispatch(request)).toMatchObject({ ok: true, replayed: true });
    await runtime.model.systemReleaseReservationForRun({ ...release, runId, requestId });
    expect(runtime.modelStore.captureSnapshot()).toEqual(completed);
    expect(writes()).toBe(0);
  });

  it('returns already committed or missing results without publishing on a full disk', async () => {
    const runtime = boot({}, connection);
    const request = create('no-op');
    success(await runtime.dispatch(request));
    success(await runtime.model.reserveBudget(actor, reservation));
    success(await runtime.model.systemReleaseReservationForRun(release));
    const writes = publications(1);
    expect(await runtime.dispatch(request)).toMatchObject({ ok: true, replayed: true });
    expect(await runtime.model.systemReleaseReservationForRun({ ...release, botId: 'wrong' }))
      .toMatchObject({ httpStatus: 404, error: { code: 'NOT_FOUND' } });
    success(await runtime.model.systemReleaseReservationForRun(release));
    expect(writes()).toBe(0);
    await expect(runtime.dispatch(create('real-write'))).rejects.toMatchObject({ code: 'ENOSPC' });
  });

  it('never releases a completed run and preserves an existing terminal state when filling finalizedAt', async () => {
    const runtime = boot({}, connection);
    success(await runtime.model.reserveBudget(actor, reservation));
    const snapshot = (await runtime.modelStore.getRunSnapshot(tenantId, release.runId))!;
    runtime.modelStore.seedRunSnapshot({ ...snapshot, runState: 'completed', finalizedAt: null });
    const before = runtime.modelStore.captureSnapshot();
    const writes = publications();
    await runtime.model.systemReleaseReservationForRun(release);
    expect(runtime.model.convergeStrandedRunReservationsSync([release])).toBe(0);
    expect(runtime.modelStore.captureSnapshot()).toEqual(before);
    expect(await releaseAudits(runtime)).toHaveLength(0);
    expect(writes()).toBe(0);
    runtime.modelStore.seedRunSnapshot({ ...snapshot, runState: 'stopped', finalizedAt: null });
    success(await runtime.model.systemReleaseReservationForRun(release));
    expect(await runtime.modelStore.getRunSnapshot(tenantId, release.runId)).toMatchObject({
      runState: 'stopped', finalizedAt: expect.any(String),
    });
    expect(writes()).toBe(1);
  });

  it('reconciles a pre-restored host even without a state file or an explicit runtime snapshot', async () => {
    const runtime = boot();
    success(await runtime.dispatch(conversation('pre-restored')));
    const history = JSON.parse(runtime.serializeSnapshot());
    history.slices['wb30-thread'].runs[0].state = 'failed';
    const host = createInMemoryWb30CoreHost({ snapshot: JSON.stringify(history) });
    const restart = createWb30Runtime({ host });
    const repaired = restart.modelStore.captureSnapshot();
    expect(repaired.budgetReservations).toMatchObject([{ state: 'released', reservedCents: 7 }]);
    expect(repaired.runSnapshots).toMatchObject([{ runState: 'failed', finalizedAt: expect.any(String) }]);
    expect(await releaseAudits(restart)).toHaveLength(1);
  });

  it('requires both pinned identities after revocation and releases seven cents exactly once', async () => {
    const runtime = boot({}, connection);
    const { model, modelStore, host } = runtime;
    const observer = { ...actor, actorId: 'observer' };
    host.grantActor(observer, { allowedProjectIds: [space.projectId] });
    const budget = async () => success(await model.getBillingOwnerBudgetSummary(observer, {
      space, billingOwner: 'team', currency: 'CNY',
    }));
    success(await model.reserveBudget(actor, reservation));
    expect(await budget()).toMatchObject({ remainingCents: 93, reservedCents: 7 });
    host.revokeActor(tenantId, actor.actorId);
    expect(await model.releaseBudget(actor, {
      ...base, botId, operationId: 'interactive', requestId: release.requestId, runId: release.runId, reason: 'failed',
    })).toMatchObject({ httpStatus: 403, error: { code: 'ACTOR_REVOKED' } });
    const before = modelStore.captureSnapshot();
    for (const key of ['tenantId', 'requestId', 'runId', 'botId']) {
      for (const value of ['wrong', undefined]) {
        expect(await model.systemReleaseReservationForRun({ ...release, [key]: value })).toMatchObject({ ok: false });
        expect(modelStore.captureSnapshot()).toEqual(before);
      }
    }
    const snapshot = before.runSnapshots[0]!;
    modelStore.seedRunSnapshot({ ...snapshot, requestId: 'mismatched-snapshot' });
    expect(await model.systemReleaseReservationForRun(release)).toMatchObject({ ok: false });
    expect(await modelStore.getBudgetReservationByRequest(tenantId, release.requestId)).toEqual(before.budgetReservations[0]);
    modelStore.seedRunSnapshot(snapshot);
    expect(await releaseAudits(runtime)).toHaveLength(1); // interactive denial only
    success(await model.systemReleaseReservationForRun(release));
    expect(await budget()).toMatchObject({ remainingCents: 100, reservedCents: 0, activeReservationCount: 0 });
    const after = modelStore.captureSnapshot();
    expect(after.budgetReservations).toMatchObject([{ state: 'released', settledCents: 0, settlementRevision: 1 }]);
    expect(after.runSnapshots).toMatchObject([{ runState: 'failed', finalizedAt: expect.any(String) }]);
    success(await model.systemReleaseReservationForRun(release));
    expect(modelStore.captureSnapshot()).toEqual(after);
    expect(host.isActorRevoked(tenantId, actor.actorId)).toBe(true);
    const restart = createWb30Runtime({ stateFile });
    expect(restart.modelStore.captureSnapshot()).toEqual(after);
    expect(await releaseAudits(restart)).toMatchObject([
      { outcome: 'denied', errorCode: 'ACTOR_REVOKED' },
      { outcome: 'committed', metadata: { systemScoped: true, reason: 'live_execution_failed' } },
    ]);
    expect(restart.serializeSnapshot()).not.toContain(release.reason);
  });

  it('rolls back release, finalization and system audit together on ENOSPC', async () => {
    const runtime = boot({}, connection);
    success(await runtime.model.reserveBudget(actor, reservation));
    const before = runtime.serializeSnapshot();
    publications(1);
    await expect(runtime.model.systemReleaseReservationForRun(release)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(runtime.serializeSnapshot()).toBe(before);
    expect(fs.readFileSync(stateFile, 'utf8')).toBe(before);
    success(await runtime.model.systemReleaseReservationForRun({ ...release, targetRunState: 'stopped', reason: 'live_stopped' }));
    expect(await releaseAudits(runtime)).toMatchObject([{ metadata: { reason: 'live_stopped' } }]);
    expect(await runtime.modelStore.getRunSnapshot(tenantId, release.runId)).toMatchObject({ runState: 'stopped' });
  });

  it('repairs failed, stopped and stop_failed together on boot only and leaves unrelated runs intact', async () => {
    const runtime = boot();
    const states = ['failed', 'stopped', 'stop_failed', 'completed', 'running', 'stopping'] as const;
    for (const state of states) success(await runtime.dispatch(conversation(`op-${state}`)));
    const thread = runtime.thread.captureSnapshot();
    expect(thread.runs).toHaveLength(states.length);
    const before = runtime.modelStore.captureSnapshot();
    expect(before.budgetReservations.map((r) => [r.reservedCents, r.state])).toEqual(states.map(() => [7, 'reserved']));
    expect(before.runSnapshots.map((s) => s.runState)).toEqual(states.map(() => 'active'));
    const history = JSON.parse(runtime.serializeSnapshot());
    history.slices['wb30-thread'].runs = thread.runs.map((run, i) => ({
      ...run, state: states[i], actualExecutionChannel: offline.executionChannel,
      stopReceiptId: states[i] === 'stopped' ? 'stop-confirmed' : null,
    }));
    fs.writeFileSync(stateFile, JSON.stringify(history));
    const writes = publications();
    const restart = createWb30Runtime({ stateFile });
    expect(writes()).toBe(1);
    const repaired = restart.modelStore.captureSnapshot();
    expect(repaired.budgetReservations.map((r) => r.state)).toEqual([
      'released', 'released', 'released', 'reserved', 'reserved', 'reserved',
    ]);
    expect(repaired.runSnapshots.map((s) => s.runState)).toEqual([
      'failed', 'stopped', 'failed', 'active', 'active', 'active',
    ]);
    for (const s of repaired.runSnapshots.slice(0, 3)) expect(s.finalizedAt).toEqual(expect.any(String));
    expect(repaired.runSnapshots.slice(3)).toEqual(before.runSnapshots.slice(3));
    expect(repaired.usageLedger).toEqual(before.usageLedger);
    expect(restart.thread.captureSnapshot().runs).toEqual(history.slices['wb30-thread'].runs);
    expect(await releaseAudits(restart)).toHaveLength(3);
    const again = createWb30Runtime({ stateFile });
    expect(writes()).toBe(1);
    expect(again.modelStore.captureSnapshot()).toEqual(repaired);
    expect(await releaseAudits(again)).toEqual(await releaseAudits(restart));
    expect(again.model.convergeStrandedRunReservationsSync([{ ...release, ...thread.runs[4]!, botId: 'wrong' }])).toBe(0);
    await expect(again.host.transactionRunner.runInTransaction(async () => {
      again.modelStore.restoreSnapshot(before);
      throw new Error('unrelated');
    })).rejects.toThrow('unrelated');
    expect(again.modelStore.captureSnapshot()).toEqual(repaired);
    expect(again.thread.captureSnapshot().runs).toEqual(history.slices['wb30-thread'].runs);
    expect(writes()).toBe(1);
  });

  it('repairs only a missing finalization time without double release, extra audit or rollback side effects', async () => {
    const runtime = boot();
    success(await runtime.dispatch(conversation('partial')));
    const run = runtime.thread.captureSnapshot().runs[0]!;
    const entry = { ...release, runId: run.runId, requestId: run.requestId };
    success(await runtime.model.systemReleaseReservationForRun(entry));
    const pinned = (await runtime.modelStore.getRunSnapshot(tenantId, run.runId))!;
    runtime.modelStore.seedRunSnapshot({ ...pinned, finalizedAt: null });
    const before = runtime.modelStore.captureSnapshot();
    await expect(runtime.host.transactionRunner.runInTransaction(async () => {
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(runtime.modelStore.captureSnapshot()).toEqual(before);
    const history = JSON.parse(runtime.serializeSnapshot());
    history.slices['wb30-thread'].runs[0].state = 'failed';
    fs.writeFileSync(stateFile, JSON.stringify(history));
    const writes = publications();
    const restart = createWb30Runtime({ stateFile });
    expect(writes()).toBe(1);
    expect(await restart.modelStore.getRunSnapshot(tenantId, run.runId)).toMatchObject({
      runState: 'failed', finalizedAt: expect.any(String),
    });
    expect(restart.modelStore.captureSnapshot().budgetReservations).toEqual(before.budgetReservations);
    expect(await releaseAudits(restart)).toHaveLength(1);
    createWb30Runtime({ stateFile });
    expect(writes()).toBe(1);
  });
});
