// Copyright 2026 OpcOrbit Contributors
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  WB30_BYOS_INTERNAL_SELF_USE_BANNER, WB30_ROUTE_PREFIX, createWb30Runtime, wb30Err, wb30Ok,
  type CreateConversationResult, type Wb30ActorContext, type Wb30LiveExecutorPort,
  type Wb30LivePrepareRunInput, type Wb30LiveRunLaunchMeta, type Wb30Result, type Wb30RuntimeOptions,
} from '../../src/wb30/index.ts';

const tenantId = 'tenant-live';
const actor: Wb30ActorContext = {
  tenantId, actorId: 'owner', role: 'owner', deploymentId: 'local', bootGeneration: 1,
  policyEpoch: 1, controlEpoch: 1,
};
const space = { kind: 'project', projectId: 'project-a' } as const;
const personal = { kind: 'personal' } as const;
const botId = 'live-bot';
const channel = 'byos_internal_self_use';
const model = 'gemini-4-neon';
const connection = {
  tenantId, connectionId: 'conn-byos-agy', label: 'Agy', executionChannel: channel,
  supportedModelIds: [model, 'claude-opus-5-5'], allowedBillingOwners: ['team'], supportedCurrencies: ['CNY'],
} as const;
const bot = {
  tenantId, botId, ownerActorId: actor.actorId, space, allowedSpaces: [space, personal],
  name: 'Test bot', defaultModelId: model, policyEpoch: 1,
};
const binding = { ...bot, connectionId: connection.connectionId, billingOwner: 'team', currency: 'CNY', budgetCents: 100 };
const envelope = { space, expectedRevision: null, expectedPolicyEpoch: 1 };
const message = { text: 'Private chat body', quoteRefs: [], attachmentIds: [] };
const usage = { inputTokens: 13, outputTokens: 5, totalTokens: null, cachedInputTokens: 8 };
const complete = { finalText: 'Answer', reportedModelId: 'gemini-4-neon-reported', usage };
const base = { ...envelope, botId, modelRevision: 'modelrev-1' };
const create = (operationId: string) => ({ ...base, operationId, draftId: 'draft', firstMessage: message });
const turn = (operationId: string, conversationId: string) =>
  ({ ...base, operationId, conversationId, expectedRevision: 'rev-1', message });
const patch = (operationId: string) => ({
  method: 'PATCH', pathname: `${WB30_ROUTE_PREFIX}/bots/${botId}/role`, actor,
  body: {
    ...envelope, operationId, expectedRevision: 'botrev-1', expectedBotRevision: 'botrev-1',
    draft: { name: 'Updated', description: 'Test', instruction: 'Review.', roleLabel: 'Reviewer' },
  },
});

function ok<T>(result: Wb30Result<T>) {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}
function barrier() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
}

const rename = fs.renameSync;
afterEach(() => vi.restoreAllMocks());

// Only the executor is simulated. Run the actual router, host, model, ledger and file publication.
function setup(options: Wb30RuntimeOptions = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'wb30-live-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  const release = vi.fn();
  const ticket = ({ operationId, connectionId, configuredModelId }: Wb30LivePrepareRunInput) => ({
    preparedId: operationId, executionChannel: channel, connectionId, configuredModelId, releaseUnused: release,
  } as const);
  const prepare = vi.fn<Wb30LiveExecutorPort['prepareRun']>(async (input) => wb30Ok(ticket(input)));
  const launch = vi.fn<Wb30LiveExecutorPort['launchPreparedRun']>();
  const observe = vi.fn<Wb30LiveExecutorPort['getRun']>(() => null);
  const requestStop = vi.fn<Wb30LiveExecutorPort['requestStop']>(async () => wb30Ok({ state: 'stopping' as const }));
  const runtime = createWb30Runtime({
    initialIso: new Date().toISOString(), stateFile, liveExecutor: { prepareRun: prepare, launchPreparedRun: launch, getRun: observe, requestStop },
    ...options,
  });
  runtime.host.grantActor(actor, { allowedProjectIds: [space.projectId] });
  runtime.directoryStore.seedBot({ ...bot, lifecycle: 'active', runtime: 'idle', responsibility: 'Test', systemPrompt: 'Test.' });
  runtime.roleStore.seedRole({ ...bot, roleLabel: 'Test', description: 'Test', instruction: 'Test.', createdByActorId: actor.actorId });
  runtime.modelStore.seedConnection(connection);
  runtime.modelStore.seedBotModel(binding);

  const disk = () => fs.readFileSync(stateFile, 'utf8');
  const published: string[] = [];
  const writes = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(from, to);
    if (to === stateFile) published.push(disk());
  });
  const failNextWrite = () => writes.mockImplementationOnce(() => { throw new Error('ENOSPC'); });
  const post = (body: object, signal?: AbortSignal) =>
    runtime.dispatch({ method: 'POST', pathname: WB30_ROUTE_PREFIX + '/conversations', actor, body, signal });
  async function start(operationId: string) {
    const data = ok(await runtime.thread.createConversation(actor, create(operationId)));
    return launch.mock.calls.find(([, meta]) => meta.runId === data.runId)![1];
  }
  const { thread, modelStore } = runtime;
  const stop = (runId: string, operationId = 'stop') =>
    thread.stopRun(actor, { ...envelope, operationId, reason: 'user_cancelled' }, runId);
  const read = async (runId: string) => ok(await thread.getRun(actor, runId));
  const reservation = (requestId: string) => modelStore.getBudgetReservationByRequest(tenantId, requestId);
  const receipt = (runId: string) => ({ runId, endedAt: runtime.host.clock.nowIso(), stopReceiptId: 'stop-receipt' });
  return { runtime, thread, modelStore, prepare, launch, observe, requestStop, ticket, release, stateFile, disk,
    published, failNextWrite, post, start, stop, read, reservation, receipt };
}

it('runs preparation outside txQueue, forwards the signal and publishes before instant completion', async () => {
  const f = setup();
  const entered = barrier(), continuePrepare = barrier();
  const controller = new AbortController();
  f.prepare.mockImplementationOnce(async input => {
    entered.open();
    await continuePrepare.ready;
    return wb30Ok(f.ticket(input));
  });
  let beforeLaunch = '';
  f.launch.mockImplementationOnce(async (_, meta) => {
    beforeLaunch = f.disk();
    await meta.callbacks.onComplete({ ...complete, runId: meta.runId });
  });
  const pending = f.post(create('accept'), controller.signal);
  await entered.ready;
  expect(f.prepare.mock.calls[0]![0].requestSignal).toBe(controller.signal);
  expect(await f.runtime.dispatch(patch('update'))).toMatchObject({ ok: true });
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.published).toHaveLength(1);
  continuePrepare.open();
  const result = await pending;
  expect(result.httpStatus).toBe(201);
  const data = ok(result) as CreateConversationResult;
  expect(data).toMatchObject({ actualExecutionChannel: channel, botRevision: 'botrev-2',
    executionModeBanner: WB30_BYOS_INTERNAL_SELF_USE_BANNER });
  expect(f.published).toHaveLength(3);
  expect(f.published[1]).toBe(beforeLaunch);
  const initial = JSON.parse(beforeLaunch);
  expect(initial.slices['wb30-thread'].runs).toMatchObject([{ runId: data.runId, state: 'running', usage: { state: 'pending' } }]);
  expect(initial.operations.every((o: { state: string }) => o.state === 'committed')).toBe(true);
  expect(f.release).not.toHaveBeenCalled();
  expect(f.runtime.listRoutes()).toHaveLength(47);
  expect(f.runtime.host.executor.listObservedRequests()).toHaveLength(0);
  const cold = createWb30Runtime({ stateFile: f.stateFile });
  expect(ok(await cold.thread.getConversation(actor, data.conversationId)).messages.map(m => m.text))
    .toEqual([message.text, complete.finalText]);
  expect(ok(await cold.thread.getRun(actor, data.runId))).toMatchObject({
    state: 'completed', usage: { state: 'confirmed', totalTokens: 18 }, actualModelVersion: complete.reportedModelId,
  });
  expect(await cold.modelStore.getUsageEntryByRequest(tenantId, data.requestId)).toMatchObject({
    cachedInputTokens: 8, actualModelVersion: complete.reportedModelId, totalTokens: 18, costCents: null,
  });
  expect(ok(await cold.thread.getUsageByRequestId(actor, data.requestId)).connectionId).toBe(connection.connectionId);
  expect(await cold.modelStore.getRunSnapshot(tenantId, data.runId)).toMatchObject({
    runState: 'completed', actualModelVersion: complete.reportedModelId,
  });
  expect(await f.reservation(data.requestId)).toMatchObject({ reservedCents: 0 });
  const audits = await cold.host.auditStore.listByTenant(tenantId, { operationId: 'accept' });
  expect(audits.map(a => a.action)).toEqual([
    'wb30.model.budget.reserve', 'wb30.model.ledger.record', 'wb30.thread.conversation.create',
  ]);
  const audit = audits.at(-1);
  expect(audit?.metadata).toMatchObject({ internalSelfUseNotice: WB30_BYOS_INTERNAL_SELF_USE_BANNER, externalCustomerDeliveryBlocked: true });
  expect(JSON.stringify(audits)).not.toContain(message.text);
});

it('settles incomplete and absent token counts without inventing tokens or blank replies on subsequent turns', async () => {
  const f = setup();
  const first = await f.start('first');
  await first.callbacks.onComplete({ runId: first.runId, finalText: ' ', usage: null });
  const second = ok(await f.thread.createTurn(actor, turn('second', first.conversationId)));
  expect(second).not.toHaveProperty('executionModeBanner');
  const meta = f.launch.mock.calls[1]![1];
  await meta.callbacks.onComplete({ ...complete, runId: second.runId, finalText: '',
    usage: { ...usage, outputTokens: null } });
  for (const run of [first, second]) {
    expect(await f.read(run.runId)).toMatchObject({ state: 'completed', usage: { state: 'unavailable' } });
    expect(await f.modelStore.getRunSnapshot(tenantId, run.runId)).toMatchObject({ runState: 'completed' });
  }
  expect(await f.modelStore.getUsageEntryByRequest(tenantId, second.requestId)).toMatchObject({
    inputTokens: 13, outputTokens: null, totalTokens: null, cachedInputTokens: 8, actualModelVersion: complete.reportedModelId,
  });
  expect(ok(await f.thread.listUsageLedger(actor)).map(e => e.connectionId)).toEqual([connection.connectionId, connection.connectionId]);
  expect(ok(await f.thread.getConversation(actor, first.conversationId)).messages.map(m => m.role)).toEqual(['user', 'user']);
});

it('retains core authorization, privacy, revision, reference and manifest checks before either entry can prepare', async () => {
  const f = setup();
  const { host, directoryStore } = f.runtime;
  const { conversationId } = ok(await f.thread.createConversation(actor, { ...create('private'), space: personal }));
  f.prepare.mockClear();
  for (const role of ['readonly', 'reviewer'] as const) {
    const reader = { ...actor, actorId: role, role };
    host.grantActor(reader, { allowedProjectIds: [space.projectId] });
    expect(await f.thread.createConversation(reader, create(role))).toMatchObject({ error: { code: 'READ_ONLY_ROLE' } });
    expect(await host.auditStore.listByTenant(tenantId, { operationId: role }))
      .toMatchObject([{ outcome: 'denied', errorCode: 'READ_ONLY_ROLE' }]);
  }
  const other = { ...actor, actorId: 'other' };
  host.grantActor(other, { allowedProjectIds: [] });
  expect(await f.thread.createTurn(other, { ...turn('foreign', conversationId), space: personal })).toMatchObject({ httpStatus: 404 });
  expect(await f.thread.createConversation(other, create('blocked'))).toMatchObject({ httpStatus: 403 });
  expect(await host.auditStore.listByTenant(tenantId, { operationId: 'blocked' })).toMatchObject([{ outcome: 'denied' }]);
  expect(await f.thread.createTurn(actor, { ...turn('stale', conversationId), space: personal, expectedRevision: 'rev-3' }))
    .toMatchObject({ httpStatus: 409 });
  const ref = { space: { ...space }, botId, conversationId: 'absent', messageId: 'missing', revision: 'rev-1' };
  const cases = [
    [{ ...create('invalid'), unexpected: true }, 400],
    [{ ...create('rev'), expectedRevision: 'rev-1' }, 400],
    [{ ...create('epoch'), expectedPolicyEpoch: 2 }, 409],
    [{ ...create('model'), modelRevision: 'modelrev-2' }, 409],
    [{ ...create('quote'), firstMessage: { ...message, quoteRefs: [{ ref, excerpt: 'absent' }] } }, 404],
    [{ ...create('manifest'), firstMessage: { ...message, contextRevision: 'missing' } }, 404],
  ] as const;
  for (const [body, status] of cases) expect(await f.post(body), body.operationId).toMatchObject({ httpStatus: status });
  expect(await f.thread.createConversation({ ...actor, policyEpoch: 2 }, create('staleActor'))).toMatchObject({ httpStatus: 409 });
  directoryStore.seedBot({ ...bot, lifecycle: 'paused', runtime: 'idle', responsibility: 'Test', systemPrompt: 'Test.' });
  expect((await f.post(create('inactive'))).ok).toBe(false);
  host.revokeActor(tenantId, actor.actorId);
  expect(await f.post(create('revoked'))).toMatchObject({ error: { code: 'ACTOR_REVOKED' } });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.modelStore.getBudgetReservationCount()).toBe(1);
});

it('fails closed without a live port, rejects degraded or restricted connections and keeps offline runs isolated', async () => {
  const f = setup({ liveExecutor: undefined });
  expect(await f.post(create('disabled'))).toMatchObject({
    httpStatus: 422, error: { details: { reason: 'live_byos_executor_disabled' } },
  });
  expect(f.runtime.host.executor.listObservedRequests()).toHaveLength(0);
  expect(f.modelStore.getBudgetReservationCount()).toBe(0);
  const g = setup();
  g.modelStore.setConnectionStatus(tenantId, connection.connectionId, 'degraded');
  expect(await g.post(create('degraded'))).toMatchObject({ httpStatus: 422, error: { details: { reason: 'connection_unavailable' } } });
  g.modelStore.seedConnection({ ...connection, allowedSpaces: [personal] });
  expect(await g.post(create('restricted'))).toMatchObject({ httpStatus: 403, error: { details: { reason: 'connection_space_forbidden' } } });
  g.modelStore.seedConnection({ ...connection, connectionId: 'conn-offline-stub', executionChannel: 'offline-stub' });
  g.modelStore.seedBotModel({ ...binding, connectionId: 'conn-offline-stub' });
  expect(await g.post(create('offline'))).toMatchObject({ data: { actualExecutionChannel: 'offline-stub' } });
  expect(g.runtime.host.executor.realModelCalls).toBe(0);
  expect(g.prepare).not.toHaveBeenCalled();
});

it.each([429, 403, 503, 409])('returns the exact upstream %i twice without creating an operation or a reservation', async status => {
  const f = setup();
  const failure = wb30Err(status === 403 ? 'FORBIDDEN' : status === 409 ? 'REVISION_CONFLICT' : 'CAPABILITY_UNSUPPORTED',
    'blocked', { details: { upstreamHttpStatus: status, upstreamCode: 'blocked' } });
  f.prepare.mockResolvedValue(failure);
  const before = f.runtime.serializeSnapshot();
  for (let i = 0; i < 2; i++) expect(await f.post(create('guard'))).toEqual(failure);
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.runtime.serializeSnapshot()).toBe(before);
  expect(f.published).toHaveLength(0);
});

it('serializes same-key replay and mismatch through preparation, then retries a failed publication cleanly', async () => {
  const f = setup();
  const entered = barrier(), resume = barrier();
  f.prepare.mockImplementationOnce(async input => {
    entered.open();
    await resume.ready;
    return wb30Ok(f.ticket(input));
  });
  const request = create('same');
  const first = f.post(request);
  await entered.ready;
  const again = f.post(request);
  const mismatch = f.post({ ...request, draftId: 'different' });
  resume.open();
  expect(await first).toMatchObject({ httpStatus: 201, replayed: false });
  expect(await again).toMatchObject({ httpStatus: 200, replayed: true });
  expect(await mismatch).toMatchObject({ error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } });
  expect(f.launch).toHaveBeenCalledOnce();
  expect(f.prepare).toHaveBeenCalledOnce();
  f.failNextWrite();
  const failed = f.post(create('retry'));
  const retry = f.post(create('retry'));
  await expect(failed).rejects.toThrow('ENOSPC');
  expect(await retry).toMatchObject({ httpStatus: 201, replayed: false });
  expect(f.launch).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.modelStore.getBudgetReservationCount()).toBe(2);
  expect(f.published).toHaveLength(2);
});

it.each(['missing', 'connection', 'channel', 'model', 'mid-reservation', 'restricted', 'revoked'])(
  'rolls back Stage 3 %s and releases the ticket exactly once', async change => {
    const f = setup({
      beforeBudgetReserveCommit: async () => {
        if (change === 'revoked') f.runtime.host.revokeActor(tenantId, actor.actorId);
        if (change === 'restricted') f.modelStore.seedConnection({ ...connection, allowedSpaces: [personal] });
        if (change === 'mid-reservation') f.modelStore.seedBotModel({ ...binding, defaultModelId: 'claude-opus-5-5' });
        if (change === 'channel') f.modelStore.seedConnection({ ...connection, executionChannel: 'offline-stub' });
      },
    });
    f.prepare.mockImplementationOnce(async input => {
      if (change === 'missing') f.modelStore.restoreSnapshot({ ...f.modelStore.captureSnapshot(), botModels: [] });
      if (change === 'model') f.modelStore.seedBotModel({ ...binding, defaultModelId: 'claude-opus-5-5' });
      if (change === 'connection') {
        f.modelStore.seedConnection({ ...connection, connectionId: 'other' });
        f.modelStore.seedBotModel({ ...binding, connectionId: 'other' });
      }
      return wb30Ok(f.ticket(input));
    });
    const denied = change === 'revoked' || change === 'restricted';
    expect(await f.post(create('rollback'))).toMatchObject({ httpStatus: denied ? 403 : change === 'missing' ? 422 : 409 });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.thread.captureSnapshot().runs).toHaveLength(0);
    expect(f.modelStore.getBudgetReservationCount()).toBe(0);
    expect(JSON.parse(f.runtime.serializeSnapshot()).operations).toHaveLength(0);
    if (denied) {
      const audits = await f.runtime.host.auditStore.listByTenant(tenantId, { operationId: 'rollback' });
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ outcome: 'denied', metadata: { botId } });
      expect(f.disk()).not.toContain(message.text);
    }
  },
);

it.each(['throw', 'reject', 'second-write'])('contains launch %s, releases before failure and never persists diagnostic text', async mode => {
  const f = setup();
  f.launch.mockImplementationOnce(() => {
    if (mode === 'second-write') f.failNextWrite();
    if (mode === 'throw') throw new Error('upstream_diag_X');
    return Promise.reject(new Error('upstream_diag_X'));
  });
  const { runId, requestId } = await f.start('launch');
  expect(f.release).toHaveBeenCalledExactlyOnceWith('live_launch_failed');
  expect(f.disk()).not.toContain('upstream_diag_X');
  if (mode === 'second-write') {
    expect((await f.read(runId)).state).toBe('running');
    const cold = createWb30Runtime({ stateFile: f.stateFile });
    expect(ok(await cold.thread.getRun(actor, runId))).toMatchObject({ state: 'failed', failureReason: 'runtime_restarted_before_completion' });
    expect(await cold.modelStore.getBudgetReservationByRequest(tenantId, requestId)).toMatchObject({ state: 'released' });
  } else {
    expect(await f.read(runId)).toMatchObject({ state: 'failed', failureReason: 'live_launch_failed', usage: { state: 'unavailable' } });
    expect(await f.reservation(requestId)).toMatchObject({ state: 'released' });
  }
});

it('system-releases revoked runs once with no assistant reply, including blank completions, failures and stops', async () => {
  const f = setup({ estimateRunCostCents: () => 7 });
  const a = await f.start('complete'), b = await f.start('fail'), c = await f.start('stopped'), d = await f.start('blank');
  f.runtime.host.revokeActor(tenantId, actor.actorId);
  await a.callbacks.onComplete({ ...complete, runId: a.runId });
  await b.callbacks.onFail({ runId: b.runId, failureReason: 'upstream_diag_X' });
  await c.callbacks.onStopped(f.receipt(c.runId));
  await d.callbacks.onComplete({ runId: d.runId, finalText: ' ' });
  expect(f.published).toHaveLength(8);
  const snapshot = f.thread.captureSnapshot();
  expect(snapshot.conversations.map(c => c.messages.length)).toEqual([1, 1, 1, 1]);
  expect(snapshot.runs.map(r => [r.state, r.usage.state, r.failureReason])).toEqual([
    ['failed', 'unavailable', 'actor_revoked_before_completion'],
    ['failed', 'unavailable', 'live_execution_failed'],
    ['stopped', 'unavailable', null],
    ['failed', 'unavailable', 'actor_revoked_before_completion'],
  ]);
  const cold = createWb30Runtime({ stateFile: f.stateFile });
  const modelState = cold.modelStore.captureSnapshot();
  expect(modelState.budgetReservations.map(r => [r.reservedCents, r.state])).toEqual(Array(4).fill([7, 'released']));
  expect(modelState.runSnapshots.map(r => r.runState)).toEqual(['failed', 'failed', 'stopped', 'failed']);
  const releases = await cold.host.auditStore.listByTenant(tenantId, { action: 'wb30.model.budget.release' });
  expect(releases.filter(r => r.metadata.systemScoped)).toHaveLength(4);
  expect(f.disk()).not.toContain('upstream_diag_X');
});

it('isolates a live release from a client operation keyed by the visible request ID', async () => {
  const f = setup();
  const { runId, requestId, callbacks } = await f.start('release');
  const change = patch(`op_rel_${requestId}`);
  expect(await f.runtime.dispatch(change)).toMatchObject({ ok: true });
  const fail = () => callbacks.onFail({ runId, failureReason: 'upstream_timeout' });
  await Promise.all([fail(), fail()]);
  expect(await f.reservation(requestId)).toMatchObject({ state: 'released', settlementRevision: 1 });
  expect(await f.runtime.dispatch(change)).toMatchObject({ ok: true, replayed: true });
  expect(await f.runtime.host.auditStore.listByTenant(tenantId, { action: 'wb30.model.budget.release' }))
    .toHaveLength(1);
});

it('rolls back a reply on receipt collision and the whole failure on a release rejection', async () => {
  const f = setup();
  const { runId, requestId, callbacks } = await f.start('conflict');
  const before = f.disk();
  await expect(callbacks.onComplete({ ...complete, runId, receiptId: `init_${requestId}` }))
    .rejects.toThrow('settle_terminal_failed:IDEMPOTENCY_PAYLOAD_MISMATCH');
  expect(f.runtime.serializeSnapshot()).toBe(before);
  const state = f.modelStore.captureSnapshot();
  f.modelStore.restoreSnapshot({ ...state, budgetReservations: [] });
  await expect(callbacks.onFail({ runId, failureReason: 'upstream_timeout' })).rejects.toThrow('release_terminal_failed:NOT_FOUND');
  expect(f.disk()).toBe(before);
  expect((await f.read(runId)).state).toBe('running');
  expect(f.published).toHaveLength(1);
  f.modelStore.restoreSnapshot(state);
  await callbacks.onComplete({ ...complete, runId });
  expect((await f.read(runId)).state).toBe('completed');
  expect(f.published).toHaveLength(2);
});

it('ignores misdirected callbacks, mismatched stored identities and terminal observations', async () => {
  const f = setup();
  const a = await f.start('a'), b = await f.start('b');
  const before = f.disk();
  await a.callbacks.onComplete({ ...complete, runId: b.runId });
  await a.callbacks.onFail({ runId: b.runId, failureReason: 'upstream_timeout' });
  await a.callbacks.onStopped(f.receipt(b.runId));
  expect(f.runtime.serializeSnapshot()).toBe(before);
  const saved = f.thread.captureSnapshot();
  for (const patch of [{ requestId: 'other' }, { tenantId: 'other' }, { actualExecutionChannel: 'offline-stub' as const }]) {
    const altered = { ...saved, runs: saved.runs.map(r => r.runId === a.runId ? { ...r, ...patch } : r) };
    f.thread.restoreSnapshot(altered);
    await a.callbacks.onComplete({ ...complete, runId: a.runId });
    expect(f.thread.captureSnapshot()).toEqual(altered);
  }
  f.thread.restoreSnapshot(saved);
  f.observe.mockReturnValue({
    runId: a.runId, state: 'failed', failureReason: 'upstream_diag_X', actualExecutionChannel: channel,
    actualModelVersion: model, usage: { state: 'unavailable', reason: 'upstream_diag_X' },
  });
  const observation = await f.runtime.dispatch({ actor, method: 'GET', pathname: `${WB30_ROUTE_PREFIX}/runs/${a.runId}` });
  expect(ok(observation)).toMatchObject({ state: 'failed', failureReason: 'live_execution_failed' });
  expect(JSON.stringify(observation)).not.toContain('upstream_diag_X');
  await a.callbacks.onFail({ runId: a.runId, failureReason: 'upstream_diag_X' });
  await a.callbacks.onComplete({ ...complete, runId: a.runId });
  f.observe.mockClear();
  expect(await f.read(a.runId)).toMatchObject({ state: 'failed', failureReason: 'live_execution_failed' });
  expect(f.observe).not.toHaveBeenCalled();
  expect(f.disk()).not.toContain('upstream_diag_X');
  expect(await f.reservation(b.requestId)).toMatchObject({ state: 'reserved' });
});

it('keeps stopping monotonic across stale observations, duplicate operations and foreign stop receipts', async () => {
  const f = setup();
  const { runId, requestId, callbacks } = await f.start('stop-me');
  const other = await f.start('other');
  f.observe.mockReturnValue({
    runId, state: 'running', actualExecutionChannel: channel, actualModelVersion: model,
    usage: { state: 'pending', reason: 'awaiting_live_byos_completion' },
  });
  let atStop = '';
  f.requestStop.mockImplementationOnce(async () => {
    atStop = f.disk();
    return wb30Ok({ state: 'stopping' as const });
  });
  const first = await f.stop(runId);
  expect(first).toMatchObject({ httpStatus: 202, data: { state: 'stopping', receipt: { revision: 'run-rev-2' } } });
  expect(JSON.parse(atStop).slices['wb30-thread'].runs[0]).toMatchObject({ state: 'stopping' });
  expect((await f.read(runId)).state).toBe('stopping');
  expect(await f.stop(runId)).toMatchObject({ replayed: true });
  expect(await f.stop(runId, 'new-stop')).toMatchObject({ httpStatus: 202, data: { receipt: { revision: 'run-rev-2' } } });
  expect(f.requestStop).toHaveBeenCalledOnce();
  expect(f.runtime.host.listAllOutboxEvents().filter(e => e.eventType.endsWith('stop_requested'))).toHaveLength(1);
  const { onStopped } = f.requestStop.mock.calls[0]![2];
  await onStopped(f.receipt(other.runId));
  expect(await f.reservation(other.requestId)).toMatchObject({ state: 'reserved' });
  await onStopped(f.receipt(runId));
  await callbacks.onComplete({ ...complete, runId });
  expect(await f.read(runId)).toMatchObject({ state: 'stopped', stopReceiptId: 'stop-receipt', usage: { state: 'unavailable' } });
  expect(await f.reservation(requestId)).toMatchObject({ state: 'released' });
});

it.each(['detached', 'throw', 'stop_failed'])('isolates %s stop acknowledgement on ENOSPC and retries the exact receipt', async mode => {
  const f = setup();
  const run = await f.start('start');
  const { runId, requestId } = run;
  const receipt = f.receipt(runId);
  f.requestStop.mockImplementationOnce(async (_, __, callbacks) => {
    if (mode === 'detached') return wb30Ok({ state: 'stopping' as const });
    f.failNextWrite();
    await callbacks.onStopped(receipt);
    if (mode === 'throw') throw new Error('upstream_diag_X');
    return wb30Ok({ state: 'stop_failed' as const, failureReason: 'upstream_diag_X' });
  });
  expect(await f.stop(runId)).toMatchObject({ httpStatus: 202 });
  const { onStopped } = f.requestStop.mock.calls[0]![2];
  if (mode === 'detached') {
    f.failNextWrite();
    void onStopped(receipt);
    await setImmediate(); // Drain the detached rejection, if any, before checking the retry.
  }
  expect(f.published).toHaveLength(2);
  expect(f.disk()).not.toContain('upstream_diag_X');
  expect((await f.read(runId)).state).toBe('stopping');
  expect(await f.reservation(requestId)).toMatchObject({ state: 'reserved' });
  await onStopped(receipt);
  expect(f.published).toHaveLength(3);
  expect(await f.read(runId)).toMatchObject({ state: 'stopped', stopReceiptId: receipt.stopReceiptId });
  expect(await f.reservation(requestId)).toMatchObject({ state: 'released' });
});

it.each(['completed', 'failed', 'stop_failed', 'throw', 'stopped'] as const)(
  'honors requestStop %s without manufacturing a failed stop for a natural terminal race', async state => {
    const f = setup();
    const { runId, callbacks, requestId } = await f.start('race');
    f.requestStop.mockImplementationOnce(async () => {
      if (state === 'throw') throw new Error('upstream_diag_X');
      return wb30Ok({ state, stopReceiptId: state === 'stopped' ? 'receipt' : null, failureReason: 'upstream_diag_X' });
    });
    expect(await f.stop(runId)).toMatchObject({ httpStatus: 202 });
    if (state === 'completed' || state === 'failed') {
      expect((await f.read(runId)).state).toBe('stopping');
      if (state === 'completed') await callbacks.onComplete({ ...complete, runId });
      else await callbacks.onFail({ runId, failureReason: 'upstream_stream_eof' });
      expect((await f.read(runId)).state).toBe(state);
    } else {
      expect(await f.read(runId)).toMatchObject(state === 'stopped' ? { state, stopReceiptId: 'receipt' } :
        { state: 'stop_failed', failureReason: 'live_stop_failed' });
      expect(await f.reservation(requestId)).toMatchObject({ state: 'released' });
    }
    expect(f.disk()).not.toContain('upstream_diag_X');
  },
);

it.each([0, 7])('reconciles %i-cent stranded and legacy live runs once, never during rollback', async cost => {
  const f = setup({ estimateRunCostCents: () => cost });
  const a = await f.start('a'), b = await f.start('b');
  await f.stop(b.runId);
  await f.start('legacy-failure');
  await f.start('legacy-stop');
  await f.start('legacy-stop-failure');
  const before = f.disk();
  await expect(f.runtime.host.transactionRunner.runInTransaction(async () => {
    throw new Error('unrelated');
  })).rejects.toThrow('unrelated');
  expect(f.runtime.serializeSnapshot()).toBe(before);
  const old = JSON.parse(before);
  const runs = old.slices['wb30-thread'].runs;
  Object.assign(runs[2], { state: 'failed', failureReason: 'live_launch_error:legacy_diag_probe',
    usage: { state: 'unavailable', reason: 'live_launch_error:legacy_diag_probe' } });
  Object.assign(runs[3], { state: 'stopped', stopReceiptId: 'legacy-receipt' });
  Object.assign(runs[4], { state: 'stop_failed', failureReason: 'upstream_timeout' });
  fs.writeFileSync(f.stateFile, JSON.stringify(old));
  const n = f.published.length;
  const cold = createWb30Runtime({ stateFile: f.stateFile });
  expect(f.published).toHaveLength(n + 1);
  const loaded = cold.thread.captureSnapshot().runs;
  expect(loaded.map(r => r.usage.state)).toEqual(Array(5).fill('unavailable'));
  expect(loaded.map(r => r.state)).toEqual(['failed', 'failed', 'failed', 'stopped', 'stop_failed']);
  expect(loaded.map(r => r.failureReason)).toEqual([
    'runtime_restarted_before_completion', 'runtime_restarted_before_completion',
    'live_execution_failed', null, 'upstream_timeout',
  ]);
  expect(loaded[3]?.stopReceiptId).toBe('legacy-receipt');
  expect(f.disk()).not.toContain('legacy_diag_probe');
  expect(ok(await cold.thread.getRun(actor, runs[2].runId)).failureReason).toBe('live_execution_failed');
  const state = cold.modelStore.captureSnapshot();
  expect(state.budgetReservations.map(r => [r.reservedCents, r.state])).toEqual(Array(5).fill([cost, 'released']));
  expect(state.runSnapshots.map(s => s.runState)).toEqual(['failed', 'failed', 'failed', 'stopped', 'failed']);
  expect(state.runSnapshots.every(s => s.finalizedAt !== null)).toBe(true);
  const again = createWb30Runtime({ stateFile: f.stateFile });
  expect(again.thread.captureSnapshot()).toEqual(cold.thread.captureSnapshot());
  expect(again.modelStore.captureSnapshot()).toEqual(state);
  expect(f.published).toHaveLength(n + 1);
  expect(await again.thread.stopRun(actor, { ...envelope, operationId: 'disabled', reason: 'retry' }, a.runId))
    .toMatchObject({ httpStatus: 422, error: { details: { reason: 'live_byos_executor_disabled' } } });
});

it('rewrites a legacy diagnostic even when there is no budget repair to trigger publication', async () => {
  const f = setup();
  const { runId, callbacks } = await f.start('legacy');
  await callbacks.onFail({ runId, failureReason: 'upstream_timeout' });
  const old = JSON.parse(f.disk());
  const reason = 'live_launch_error:legacy_diag_probe';
  old.slices['wb30-thread'].runs[0].failureReason = reason;
  old.audit.find((r: { action: string }) => r.action === 'wb30.model.budget.release').metadata.reason = reason;
  old.outbox.find((e: { eventType: string }) => e.eventType === 'wb30.budget.released').payload.reason = reason;
  fs.writeFileSync(f.stateFile, JSON.stringify(old));
  const cold = createWb30Runtime({ stateFile: f.stateFile });
  expect(ok(await cold.thread.getRun(actor, runId)).failureReason).toBe('live_execution_failed');
  expect(f.disk()).not.toContain('legacy_diag_probe');
  expect(f.published).toHaveLength(3);
  createWb30Runtime({ stateFile: f.stateFile });
  expect(f.published).toHaveLength(3);
});

it('does not let a nested create, turn or stop escape a rollback, and requeues a delayed descendant', async () => {
  const later = barrier();
  let delayed!: Promise<Wb30Result<unknown>>;
  let nested: Wb30Result<unknown>[] = [];
  let active: Wb30LiveRunLaunchMeta | undefined;
  const f = setup({
    beforeBudgetReserveCommit: async () => {
      if (!active) return;
      const { runId, conversationId } = active;
      active = undefined;
      nested = await Promise.all([
        f.post(create('nested')), f.thread.createTurn(actor, turn('nested-turn', conversationId)), f.stop(runId),
      ]);
      delayed = later.ready.then(() => f.post(create('delayed')));
    },
  });
  active = await f.start('first');
  const before = f.disk();
  f.failNextWrite();
  await expect(f.post(create('outer'))).rejects.toThrow('ENOSPC');
  expect(nested.map(r => r.httpStatus)).toEqual([409, 409, 409]);
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.launch).toHaveBeenCalledOnce();
  expect(f.requestStop).not.toHaveBeenCalled();
  expect(f.runtime.serializeSnapshot()).toBe(before);
  const entered = barrier(), resume = barrier();
  const held = f.runtime.host.transactionRunner.runInTransaction(async () => {
    entered.open();
    await resume.ready;
    throw new Error('rollback');
  });
  await entered.ready;
  later.open();
  await setImmediate();
  expect(f.launch).toHaveBeenCalledOnce();
  resume.open();
  await expect(held).rejects.toThrow('rollback');
  expect(await delayed).toMatchObject({ httpStatus: 201 });
  expect(f.published).toHaveLength(2);
  expect(f.launch).toHaveBeenCalledTimes(2);
  const cold = createWb30Runtime({ stateFile: f.stateFile });
  expect(ok(await cold.lookupOperation(actor, 'delayed')).state).toBe('committed');
});

it('keeps cross-route core locking ordered while a live ticket is being prepared', async () => {
  const f = setup();
  const entered = barrier(), resume = barrier();
  f.prepare.mockImplementationOnce(async input => {
    entered.open();
    await resume.ready;
    return wb30Ok(f.ticket(input));
  });
  const first = f.post(create('shared'));
  await entered.ready;
  expect((await f.runtime.dispatch(patch('shared'))).ok).toBe(true);
  resume.open();
  expect(await first).toMatchObject({ httpStatus: 409, error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } });
  expect(f.release).toHaveBeenCalledOnce();
  expect(f.launch).not.toHaveBeenCalled();
  expect((await f.post(create('independent'))).ok).toBe(true);
});
