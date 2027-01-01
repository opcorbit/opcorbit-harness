// Copyright 2026 OpcOrbit Contributors
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AgyByosDriver, ByosDriverRegistry, CodexByosDriver, GrokByosDriver } from '../../../plane1-byos-drivers/src/index.ts';
import { GuardedByosRuntimeBridge } from '../../../plane1-integration-suite/src/bridges.ts';
import { isPidAlive, isProcessGroupAlive, QuotaVelocityGuard, SerialBucketMutex } from '../../../plane1-runtime-guard/src/index.ts';
import { ByosBackedExecutor, type ByosBackedExecutorOptions, type Wb30RunSseEvent, type Wb30SseTerminalFallback } from '../../src/wb30-byos-executor.ts';
import { createWb30Runtime, WB30_OPERATIONS_ROUTE, type Wb30LivePrepareRunInput, type Wb30LiveRunLaunchMeta, type Wb30Result } from '../../src/wb30/index.ts';

const actor = { tenantId: 'tenant-one', actorId: 'owner-one', role: 'owner', deploymentId: 'local', bootGeneration: 1,
  policyEpoch: 1, controlEpoch: 1 } as const;
const agy = { tenantId: actor.tenantId, actorId: actor.actorId, space: { kind: 'project', projectId: 'proj-one' },
  botId: 'bot-test', connectionId: 'conn-byos-agy', configuredModelId: 'gemini-4-neon', promptText: 'hello', operationId: 'op-test' } as const;
const opus = { ...agy, configuredModelId: 'claude-opus-5-5' };
const grok = { ...agy, connectionId: 'conn-byos-grok', configuredModelId: 'grok-4.7' };
function latch() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { open, ready };
}
const wait = { timeout: 3000, interval: 10 };
function data<T>(result: Wb30Result<T>) {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}
function blocked(upstreamHttpStatus: number, upstreamCode: string, details = {}) {
  const httpStatus = [429, 499, 503].includes(upstreamHttpStatus) ? 422 : upstreamHttpStatus;
  return { ok: false, httpStatus, error: { details: { upstreamHttpStatus, upstreamCode, ...details } } };
}

// Only the wire peer is a fixture. Every driver, guard, signature check, lease and POSIX group is real.
const cli = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), mode = fs.readFileSync('mode', 'utf8');
const depth = process.argv[2] === 'child' ? Number(process.argv[3]) : 0;
if (!depth) fs.appendFileSync('spawns', 'x');
if (mode === 'orphan') {
  if (depth) setInterval(() => {}, 1000);
  else {
    const child = require('node:child_process').spawn(process.execPath, [__filename, 'child', 1], {stdio:'ignore'});
    fs.appendFileSync('pids', process.pid + '\n' + child.pid + '\n');
    child.unref();
  }
}
if (mode === 'tree') {
  process.on('SIGTERM', () => {});
  fs.appendFileSync('pids', process.pid + '\n');
  if (depth < 2) require('node:child_process').spawn(process.execPath, [__filename, 'child', depth + 1], {stdio:'ignore'});
  setInterval(() => {}, 1000);
}
if (!depth) {
  const model = process.argv[process.argv.indexOf('--model') + 1];
  const emit = obj => console.log(JSON.stringify(obj));
  const usage = {input_tokens: 17, output_tokens: 5, cache_read_tokens: 11};
  if (mode === 'stderr') { console.error('private-error-marker'); process.exit(7); }
  if (mode === 'partial') delete usage.output_tokens;
  if (model !== 'grok-4.7') fs.appendFileSync('efforts', process.argv[process.argv.indexOf('--effort') + 1] + '\n');
  if (mode === 'broken') console.log('invalid-json');
  else if (model === 'grok-4.7') {
    emit({type:'system', subtype:'init', model:mode === 'foreign' ? 'claude-opus-5-6' : model});
    emit({type:'reasoning_delta', delta:'thought'});
    emit({type:'text_delta', delta:'reply'});
    if (mode !== 'tree') emit({type:'result', result:'reply', model, usage});
  } else {
    emit({event:'init', init:{model:model + '-reported'}});
    emit({event:'step_update', step_update:{step_type:'thinking', text_delta:'thought'}});
    if (mode !== 'partial') emit({event:'step_update', step_update:{step_type:'agent_response', text_delta:'reply'}});
    if (mode !== 'tree') emit({event:'result', result:{status:'SUCCESS', response:mode === 'partial' ? '' : 'reply', usage}});
  }
}
`;

function fixture(options: Partial<ByosBackedExecutorOptions> = {}, telemetry = true) {
  const dir = mkdtempSync(join(tmpdir(), 'wb30-executor-')), binaryPath = join(dir, 'offline.cjs'), channelAuthSecret = randomUUID();
  writeFileSync(binaryPath, cli, { mode: 0o700 });
  const mode = (name: string) => writeFileSync(join(dir, 'mode'), name);
  mode('success');
  for (const name of ['spawns', 'pids']) writeFileSync(join(dir, name), '');
  const spawns = () => readFileSync(join(dir, 'spawns'), 'utf8').length;
  const pids = () => readFileSync(join(dir, 'pids'), 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
  const releases: number[][] = [];
  const serialMutex = new SerialBucketMutex({ auditSink: event => {
    if (event.action === 'released') releases.push(pids().filter(isPidAlive));
  } });
  const quotaGuard = new QuotaVelocityGuard({ serialMutex }), byosBridge = new GuardedByosRuntimeBridge({ quotaGuard, serialMutex });
  if (telemetry) for (const family of ['gemini', '3p', 'grok'] as const) {
    const now = Date.now();
    quotaGuard.recordReadings([{ sourceCli: family === 'grok' ? 'grok' : 'agy', bucketId: family + '-5h', providerFamily: family,
      usedPercent: 0, remainingPercent: 100, collectedAt: new Date(now).toISOString(), window: '5h',
      resetAt: new Date(now + 18_001_000).toISOString(), windowDurationMs: 18_000_000 }]);
  }
  const processGroupController = byosBridge.createProcessGroupController(), bucketLock = byosBridge.createBucketLockAdapter('reject');
  const byosRegistry = new ByosDriverRegistry({ processGroupController, bucketLock })
    .register(new AgyByosDriver({ binaryPath, processGroupController, bucketLock,
      policyEpochProvider: byosBridge.createPolicyEpochProvider(), tokenSignatureVerifier: byosBridge.createTokenSignatureVerifier(channelAuthSecret) }))
    .register(new GrokByosDriver({ binaryPath, processGroupController }))
    .register(new CodexByosDriver({ binaryPath, processGroupController }));
  const executor = new ByosBackedExecutor({ getExecutionMode: () => 'byos_internal_self_use', byosRegistry,
    byosBridge, quotaGuard, serialMutex, channelAuthSecret, resolveCwd: () => dir, ...options });
  onTestFinished(async () => { await executor.shutdownAll(); rmSync(dir, { recursive: true, force: true }); });
  const prepare = (input: Wb30LivePrepareRunInput) => executor.prepareRun(input);
  const launch = async (input: Wb30LivePrepareRunInput) => {
    const prepared = data(await prepare(input)), meta = metadata(input);
    executor.launchPreparedRun(prepared, meta);
    return { prepared, meta, callbacks: meta.callbacks, runId: meta.runId };
  };
  function subscribe(runId: string, fallback?: Wb30SseTerminalFallback, tenantId: string = actor.tenantId) {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const writes = vi.spyOn(res, 'write'), head = vi.spyOn(res, 'writeHead');
    executor.subscribeRunEvents(runId, res, tenantId, fallback);
    return { res, head, frames: () => writes.mock.calls.map(([chunk]) => String(chunk)).join('') };
  }
  function expectReplay(id: string, type: string, fallback?: Wb30SseTerminalFallback) {
    const { res, frames } = subscribe(id, fallback);
    const event: Wb30RunSseEvent = JSON.parse(frames().split('data: ')[1]!);
    expect(event).toMatchObject({ type, runId: id });
    expect(frames().split('\n')).toEqual([`event: ${type}`, expect.stringMatching(/^data: \{.+\}$/), '', '']);
    expect(res.writableEnded).toBe(true);
  }
  const efforts = () => readFileSync(join(dir, 'efforts'), 'utf8').trim().split('\n');
  return { dir, binaryPath, executor, byosBridge, byosRegistry, efforts, quotaGuard, serialMutex, mode, spawns, pids, releases, prepare, launch, subscribe, expectReplay,
    stateFile: join(dir, 'wb30-state.json') };
}
function metadata(input: Wb30LivePrepareRunInput, runId: string = randomUUID()) {
  return { ...input, conversationId: 'conv', messageId: 'msg', requestId: randomUUID(), runId,
    callbacks: { onFail: vi.fn(async () => {}), onComplete: vi.fn(async () => {}), onStopped: vi.fn(async () => {}) } } satisfies Wb30LiveRunLaunchMeta;
}

function snapshotAtEnd(res: ServerResponse, stateFile: string) {
  const end = res.end.bind(res);
  let cold!: ReturnType<typeof createWb30Runtime>;
  res.end = () => {
    const ended = end();
    cold = createWb30Runtime({ stateFile }); // Capture exactly at EOF, before any other microtask can commit.
    return ended;
  };
  return async () => {
    await vi.waitFor(() => expect(res.writableEnded).toBe(true), wait);
    return cold;
  };
}

it('E2-05/07 rejects formal, frozen, unknown and cross-provider bindings without a single spawn', async () => {
  let mode = 'byok';
  const { prepare, spawns, serialMutex } = fixture({ getExecutionMode: () => mode });
  expect(await prepare(agy)).toMatchObject(blocked(409, 'ERR_FORMAL_EXECUTOR_UNAVAILABLE'));
  mode = 'byos_internal_self_use';
  for (const input of [{ ...agy, connectionId: 'codex' }, { ...agy, connectionId: 'conn-byos-codex' },
    { ...agy, configuredModelId: 'codex' }, { ...grok, configuredModelId: 'gpt-6.3-astra' }])
    expect(await prepare(input)).toMatchObject(blocked(422, 'CAPABILITY_UNSUPPORTED', { reason: 'codex_frozen' }));
  for (const input of [{ ...agy, connectionId: 'unknown' }, { ...agy, configuredModelId: 'gemini-4-neon-high' }])
    expect(await prepare(input)).toMatchObject(blocked(422, 'CAPABILITY_UNSUPPORTED'));
  const foreign = await prepare({ ...grok, configuredModelId: 'claude-opus-5-5' });
  expect(foreign).toMatchObject({ ...blocked(403, 'ERR_GROK_MODEL_FORBIDDEN'), httpStatus: 403 });
  expect(spawns()).toBe(0);
  expect(serialMutex.getState('3p').locked).toBe(false);
});

it('E2-05 maps source and guard families, rejects missing telemetry, +15pp velocity and 90% on stable retries', async () => {
  const waits: string[] = [];
  const { prepare, quotaGuard, spawns } = fixture({ failClosedMissingTelemetrySources: new Set(['grok']),
    waitForSourceQuota: async ({ driverId, providerFamily }) => { waits.push(`${driverId}/${providerFamily}`); } }, false);
  const missing = { decision: { allowed: false, decision: 'block_no_bucket_telemetry' } };
  expect(await prepare(grok)).toMatchObject(blocked(429, 'ERR_QUOTA_BLOCKED', missing));
  data(await prepare(agy)).releaseUnused();
  const now = Date.now();
  for (const [input, providerFamily, usedPercent, decision] of [
    [agy, 'gemini', 15, 'block_velocity_valve'], [opus, '3p', 90, 'block_hard_cap'], [grok, 'grok', 95, 'block_hard_cap'],
  ] as const) {
    quotaGuard.recordReadings([{ sourceCli: input === grok ? 'grok' : 'agy', bucketId: providerFamily + '-5h', providerFamily,
      usedPercent, remainingPercent: 100 - usedPercent, collectedAt: new Date(now).toISOString(), window: '5h',
      resetAt: new Date(now + 18_001_000).toISOString(), windowDurationMs: 18_000_000 }]);
    for (let i = 0; i < 2; i++) expect(await prepare(input)).toMatchObject(blocked(429, 'ERR_QUOTA_BLOCKED', { decision: { decision } }));
  }
  expect(new Set(waits)).toEqual(new Set(['agy/google_primary', 'agy/3p', 'grok/xai_grok']));
  expect(spawns()).toBe(0);
});

it.each(['request', 'shutdown'])('cancels a non-cooperative quota wait on %s and detaches listeners', async cause => {
  let observed!: AbortSignal;
  const { prepare, executor, spawns } = fixture({ waitForSourceQuota: ({ signal }) => { observed = signal!; return new Promise(() => {}); } });
  const controller = new AbortController(), start = performance.now();
  const pending = prepare({ ...opus, requestSignal: controller.signal });
  if (cause === 'request') controller.abort(); else await executor.shutdownAll();
  expect(await pending).toMatchObject(cause === 'request' ? blocked(499, 'ERR_REQUEST_ABORTED') : blocked(503, 'ERR_SERVER_STOPPING'));
  expect(performance.now() - start).toBeLessThan(200);
  expect(observed.aborted).toBe(true);
  expect(getEventListeners(observed, 'abort')).toHaveLength(0);
  expect(spawns()).toBe(0);
}, 1500);

it('charges protocol failures to the real breaker, blocks a fourth spawn and fails a pre-existing ticket', async () => {
  const { prepare, launch, executor, mode, subscribe, spawns } = fixture();
  const ticket = data(await prepare(agy));
  mode('broken');
  for (let i = 0; i < 3; i++) {
    const { runId, callbacks } = await launch(agy), live = subscribe(runId);
    await vi.waitFor(() => expect(callbacks.onFail).toHaveBeenCalledWith(expect.objectContaining({ failureReason: 'ERR_PROTOCOL_MALFORMED_JSON' })), wait);
    expect(live.frames()).toContain('event: run_failed');
    expect(live.res.writableEnded).toBe(true);
    expect(callbacks.onComplete).not.toHaveBeenCalled();
  }
  expect(await prepare(agy)).toMatchObject(blocked(503, 'ERR_CIRCUIT_BREAKER_OPEN', { explicitDowngradeNotice: expect.stringContaining('禁止静默降档') }));
  executor.launchPreparedRun(ticket, metadata(agy, 'stale'));
  await vi.waitFor(() => expect(executor.getRun('stale')?.failureReason).toBe('ERR_CIRCUIT_BREAKER_OPEN'), wait);
  expect(spawns()).toBe(3);
});

it('fails closed on a Grok CLI reporting a foreign model and replays only the terminal frame', async () => {
  const { launch, mode, expectReplay } = fixture();
  mode('foreign');
  const { runId, callbacks } = await launch(grok);
  await vi.waitFor(() => expect(callbacks.onFail).toHaveBeenCalledWith(expect.objectContaining({ failureReason: 'ERR_GROK_MODEL_FORBIDDEN' })), wait);
  expect(callbacks.onComplete).not.toHaveBeenCalled();
  expectReplay(runId, 'run_failed');
});

it.each([agy, grok])('streams $configuredModelId once, tolerates close and returns model + cache to the callback', async input => {
  const { launch, subscribe, executor, spawns, expectReplay } = fixture();
  const { runId, prepared, meta, callbacks } = await launch(input), gone = subscribe(runId), live = subscribe(runId);
  gone.res.emit('close');
  expect(() => executor.launchPreparedRun(prepared, meta)).toThrow('ERR_WB30_INVALID_LAUNCH');
  await vi.waitFor(() => expect(callbacks.onComplete).toHaveBeenCalledTimes(1), wait);
  const reportedModelId = input === agy ? 'gemini-4-neon-reported' : 'grok-4.7';
  expect(callbacks.onComplete).toHaveBeenCalledWith(expect.objectContaining({ runId, finalText: 'reply', reportedModelId,
    usage: { inputTokens: 17, outputTokens: 5, totalTokens: 22, cachedInputTokens: 11 } }));
  expect(gone.frames()).not.toContain('text_delta');
  expect(live.head).toHaveBeenCalledWith(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  expect(live.frames().match(/event: \w+/g)).toEqual(['event: run_state', 'event: reasoning_delta', 'event: text_delta', 'event: usage', 'event: run_completed']);
  expect(live.res.writableEnded).toBe(true);
  expectReplay(runId, 'run_completed');
  expectReplay('cold', 'run_failed', { state: 'stop_failed', failureReason: 'lost' });
  expect(executor.getRun(runId)).toMatchObject({ state: 'completed', actualModelVersion: reportedModelId, usage: { state: 'confirmed', totalTokens: 22 } });
  expect(spawns()).toBe(1);
});

it('R2-N-05 fences before 3p spawn, coalesces repeated stop and refuses to reuse a released lease', async () => {
  const { prepare, executor, byosBridge, serialMutex, releases, spawns } = fixture();
  const unused = data(await prepare(opus));
  unused.releaseUnused(); unused.releaseUnused();
  expect(serialMutex.getState('3p').locked).toBe(false);
  const meta = metadata(opus, 'early'), { callbacks } = meta;
  expect(() => executor.launchPreparedRun(unused, meta)).toThrow('ERR_WB30_INVALID_LAUNCH');
  expect(executor.getRun(meta.runId)).toBeNull();
  const ticket = data(await prepare(opus));
  executor.launchPreparedRun(ticket, meta);
  ticket.releaseUnused();
  expect(serialMutex.getState('3p').locked).toBe(true);
  expect(byosBridge.getActiveProcesses()).toEqual([]);
  const first = executor.requestStop('early', 'cancel', callbacks);
  expect(byosBridge.sessionFenceRegistry.isFencedSync('wb30:tenant-one:conv:early')).toBe(true);
  const second = executor.requestStop('early', 'again', callbacks);
  for (const result of await Promise.all([first, second])) expect(data(result).state).toBe('stopping');
  await executor.shutdownAll();
  expect(callbacks.onStopped).toHaveBeenCalledTimes(1);
  expect(callbacks.onFail).not.toHaveBeenCalled();
  expect(releases).toEqual([[], []]);
  expect(spawns()).toBe(0);
  const completed = data(await executor.requestStop('early', 'late', callbacks));
  expect(completed).toMatchObject({ state: 'stopped', stopReceiptId: executor.getRun('early')?.stopReceiptId });
  expect(await executor.requestStop('unknown', 'late', callbacks)).toMatchObject({ ok: false, httpStatus: 404 });
  expect(callbacks.onStopped).toHaveBeenCalledTimes(1);
});

function threadFixture() {
  const fx = fixture(), { executor, stateFile } = fx;
  const runtime = createWb30Runtime({ liveExecutor: executor, stateFile });
  const { tenantId, botId, space, configuredModelId: defaultModelId, connectionId } = opus;
  const bot = { tenantId, botId, space, allowedSpaces: [space], ownerActorId: actor.actorId, policyEpoch: 1 };
  const role = { ...bot, name: 'Live', botRevision: 'botrev-1' };
  runtime.host.grantActor(actor, { allowedProjectIds: [space.projectId] });
  runtime.modelStore.seedConnection({ tenantId, connectionId, label: 'Agy', status: 'available', executionChannel: 'byos_internal_self_use',
    supportedModelIds: [defaultModelId], allowedBillingOwners: ['billing'], supportedCurrencies: ['CNY'] });
  runtime.directoryStore.seedBot({ ...role, defaultModelId, responsibility: 'test', systemPrompt: 'test',
    lifecycle: 'active', runtime: 'idle', modelRevision: 'modelrev-1' });
  runtime.roleStore.seedRole({ ...role, botVersion: 1, description: 'test', instruction: 'test', roleLabel: 'Live', createdByActorId: actor.actorId });
  runtime.modelStore.seedBotModel({ ...bot, defaultModelId, connectionId, budgetCents: 10, currency: 'CNY', billingOwner: 'billing' });
  const cmd = { space, expectedPolicyEpoch: 1, expectedRevision: null, botId, modelRevision: 'modelrev-1' };
  const message = { text: 'hello', attachmentIds: [], quoteRefs: [] };
  const create = (operationId: string) => runtime.thread.createConversation(actor, { ...cmd, operationId, draftId: operationId, firstMessage: message });
  return { ...fx, runtime, cmd, message, create, tenantId, botId, space };
}

it('E2-06 kills the entire 3p tree before release, persists the receipt and runs the next turn on the same conversation', async () => {
  const { stateFile, mode, serialMutex, releases, byosBridge, pids, spawns, subscribe, expectReplay,
    runtime, cmd, message, create, tenantId, botId, space } = threadFixture();
  mode('tree');
  const { runId, conversationId } = data(await create('op-first'));
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  expect(serialMutex.getState('3p').holderId).toBe('wb30_prep_op-first');
  const live = subscribe(runId), stoppedAtEnd = snapshotAtEnd(live.res, stateFile);
  expect(live.frames()).toContain('"accumulatedText":"reply"');
  expect(live.frames()).toContain('"accumulatedReasoning":"thought"');
  const busy = blocked(429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' });
  for (let i = 0; i < 2; i++) expect(await create('op-busy')).toMatchObject(busy);
  const lookup = (id: string) => runtime.dispatch({ actor, method: 'GET', pathname: WB30_OPERATIONS_ROUTE.replace(':id', id) });
  expect(data(await lookup('op-first'))).toMatchObject({ state: 'committed' });
  expect(data(await lookup('op-busy'))).toMatchObject({ state: 'unknown' });
  expect(runtime.modelStore.getBudgetReservationCount()).toBe(1);
  expect(spawns()).toBe(1);
  const start = performance.now();
  const stopped = data(await runtime.thread.stopRun(actor, { operationId: 'op-stop', space, expectedRevision: 'run-rev-1',
    expectedPolicyEpoch: 1, reason: 'user_cancelled' }, runId));
  expect(stopped.state).toBe('stopping');
  await vi.waitFor(() => expect(releases).toEqual([[]]), { timeout: 5000, interval: 10 });
  expect(performance.now() - start).toBeLessThan(5000);
  expect(pids().some(isPidAlive)).toBe(false);
  expect(byosBridge.getTerminationReports()).toMatchObject([{ runId, confirmedZeroOrphans: true, escalatedToSigkill: true,
    sessionId: `wb30:${tenantId}:${conversationId}:${runId}` }]);
  expect(live.frames()).toContain('event: run_stopped');
  expect(live.res.writableEnded).toBe(true);
  expectReplay(runId, 'run_stopped');
  const cold = await stoppedAtEnd();
  expect(data(await cold.thread.getRun(actor, runId))).toMatchObject({ state: 'stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
  mode('success');
  const revision = data(await runtime.thread.getConversation(actor, conversationId)).revision;
  const next = data(await runtime.thread.createTurn(actor, { ...cmd, expectedRevision: revision, operationId: 'next', message }, conversationId));
  const reply = subscribe(next.runId), saved = await snapshotAtEnd(reply.res, stateFile)();
  expect(reply.frames()).toContain('event: run_completed');
  await vi.waitFor(() => expect(releases).toEqual([[], []]), wait);
  expect(data(await saved.thread.getConversation(actor, conversationId)).messages.at(-1)?.text).toBe('reply');
  const ledger = await saved.modelStore.listUsageEntriesForBot(tenantId, botId);
  expect(ledger.find(e => e.requestId === next.requestId)).toMatchObject({ actualModelVersion: 'claude-opus-5-5-reported', cachedInputTokens: 11 });
  expect(spawns()).toBe(2);
});

it('closes every SSE immediately and reaps an active SIGTERM-resistant tree within 200ms on shutdown', async () => {
  const { executor, mode, launch, subscribe, pids, releases, serialMutex, prepare, byosBridge } = fixture();
  mode('tree');
  const { runId } = await launch(opus), clients = [subscribe(runId), subscribe(runId)];
  const waiting = data(await prepare(agy)), late = metadata(agy);
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  const start = performance.now(), shutdown = executor.shutdownAll();
  expect(clients.every(c => c.res.writableEnded)).toBe(true);
  await shutdown;
  expect(performance.now() - start).toBeLessThan(200);
  expect(byosBridge.getActiveProcesses()).toEqual([]);
  await executor.launchPreparedRun(waiting, late);
  expect(late.callbacks.onFail).toHaveBeenCalledWith(expect.objectContaining({ failureReason: 'ERR_SERVER_STOPPING' }));
  expect(releases).toEqual([[]]);
  expect(pids().some(isPidAlive)).toBe(false);
  expect(serialMutex.getState('3p').locked).toBe(false);
  expect(await prepare(opus)).toMatchObject(blocked(503, 'ERR_SERVER_STOPPING'));
});

it('defaults to source-specific fail-closed telemetry and preserves the upstream status through the frozen envelope', async () => {
  const { prepare, spawns, serialMutex } = fixture({}, false);
  for (const input of [agy, opus, grok])
    expect(await prepare(input)).toMatchObject(blocked(429, 'ERR_QUOTA_BLOCKED', { decision: { decision: 'block_no_bucket_telemetry' } }));
  expect(serialMutex.getState('3p').locked).toBe(false);
  expect(spawns()).toBe(0);
});

it('rejects a failed quota refresh or a mode switch while waiting before acquiring 3p', async () => {
  let formal = false, first = true;
  const { prepare, spawns, serialMutex } = fixture({ getExecutionMode: () => formal ? 'byok' : 'byos_internal_self_use',
    waitForSourceQuota: async () => { if (first) { first = false; throw new Error('refresh'); } formal = true; } });
  expect(await prepare(opus)).toMatchObject(blocked(503, 'ERR_QUOTA_REFRESH_FAILED'));
  expect(await prepare(opus)).toMatchObject(blocked(409, 'ERR_FORMAL_EXECUTOR_UNAVAILABLE'));
  expect(serialMutex.getState('3p').locked).toBe(false);
  expect(spawns()).toBe(0);
});

it('reports invalid launch, frees only its own 3p ticket and never dispatches it', async () => {
  const { prepare, executor, releases, serialMutex, spawns } = fixture();
  const ticket = data(await prepare(opus));
  expect(() => executor.launchPreparedRun(ticket, metadata(grok))).toThrow('ERR_WB30_INVALID_LAUNCH');
  const other = data(await prepare(opus));
  expect(() => executor.launchPreparedRun(other, { ...metadata(opus), tenantId: 'other' })).toThrow('ERR_WB30_INVALID_LAUNCH');
  const replacement = data(await prepare(opus));
  ticket.releaseUnused();
  expect(serialMutex.getState('3p').locked).toBe(true);
  replacement.releaseUnused();
  expect(releases).toEqual([[], [], []]);
  expect(spawns()).toBe(0);
});

it('G-01 serializes stopRun behind an uncommitted completion without losing the assistant reply', async () => {
  const { runtime, create, executor, space, stateFile, subscribe, tenantId, botId } = threadFixture();
  const writing = latch(), commit = latch(), launch = executor.launchPreparedRun.bind(executor);
  vi.spyOn(executor, 'launchPreparedRun').mockImplementationOnce((ticket, meta) => launch(ticket, { ...meta,
    callbacks: { ...meta.callbacks, onComplete: async res => {
      writing.open(); await commit.ready; await meta.callbacks.onComplete(res);
    } } }));
  const { runId, conversationId, requestId } = data(await create('op-race'));
  const live = subscribe(runId), atEnd = snapshotAtEnd(live.res, stateFile);
  await writing.ready;
  const stop = vi.spyOn(executor, 'requestStop');
  const stopping = runtime.thread.stopRun(actor, { operationId: 'op-race-stop', space, expectedRevision: 'run-rev-1',
    expectedPolicyEpoch: 1, reason: 'user_cancelled' }, runId);
  try {
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce(), wait);
    expect(executor.getRun(runId)).toMatchObject({ state: 'running', usage: { state: 'pending' } });
    expect(live.res.writableEnded).toBe(false);
    expect(live.frames()).not.toContain('run_completed');
  } finally { commit.open(); }
  expect(data(await stopping).state).toBe('stopping');
  expect(await stop.mock.results[0]!.value).toMatchObject({ ok: true, data: { state: 'completed', stopReceiptId: null } });
  const cold = await atEnd();
  expect(data(await cold.thread.getRun(actor, runId)).state).toBe('completed');
  expect(data(await cold.thread.getConversation(actor, conversationId)).messages.at(-1)?.text).toBe('reply');
  const ledger = await cold.modelStore.listUsageEntriesForBot(tenantId, botId);
  expect(ledger.find(e => e.requestId === requestId)?.cachedInputTokens).toBe(11);
  expect(data(await executor.requestStop(runId, 'again', metadata(opus).callbacks)).state).toBe('completed');
});

it('does not publish completion on write failure, and a concurrent stop joins the pending failure', async () => {
  const { executor, launch, subscribe, expectReplay } = fixture();
  const { runId, callbacks } = await launch(agy), live = subscribe(runId), writing = latch(), commit = latch();
  callbacks.onComplete.mockRejectedValueOnce(new Error('private-commit-error'));
  callbacks.onFail.mockImplementationOnce(async () => { writing.open(); await commit.ready; });
  await writing.ready;
  let settled = false;
  const stop = executor.requestStop(runId, 'too_late', callbacks).finally(() => { settled = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(live.res.writableEnded).toBe(false);
    expect(executor.getRun(runId)?.usage.state).toBe('pending');
  } finally { commit.open(); }
  expect(data(await stop)).toMatchObject({ state: 'failed', stopReceiptId: null });
  expect(callbacks.onFail).toHaveBeenCalledOnce();
  expect(callbacks.onStopped).not.toHaveBeenCalled();
  expect(live.frames()).not.toMatch(/run_completed|private-commit-error/);
  expectReplay(runId, 'run_failed');
  expect(data(await executor.requestStop(runId, 'again', callbacks)).state).toBe('failed');
});

it('fallback onFail must commit before a rejected stop write can yield a failed frame', async () => {
  const { executor, prepare, subscribe, expectReplay } = fixture();
  const meta = metadata(opus), { runId, callbacks } = meta, writing = latch(), commit = latch();
  callbacks.onStopped.mockRejectedValueOnce(new Error('private-stop-error'));
  callbacks.onFail.mockImplementationOnce(async () => { writing.open(); await commit.ready; });
  executor.launchPreparedRun(data(await prepare(opus)), meta);
  const live = subscribe(runId);
  await executor.requestStop(runId, 'cancel', callbacks);
  await writing.ready;
  try {
    expect(live.res.writableEnded).toBe(false);
    expect(executor.getRun(runId)?.state).toBe('stopping');
  } finally { commit.open(); }
  await vi.waitFor(() => expect(live.res.writableEnded).toBe(true), wait);
  expect(live.frames()).not.toMatch(/run_stopped|private-stop-error/);
  expectReplay(runId, 'run_failed');
  expect(executor.getRun(runId)).toMatchObject({ state: 'failed', failureReason: 'ERR_WB30_STOP_WRITE_FAILED' });
});

it('withholds terminal SSE and replay when neither stop nor failure can be persisted', async () => {
  const { executor, prepare, subscribe, releases } = fixture();
  const meta = metadata(opus), { runId, callbacks } = meta;
  callbacks.onStopped.mockRejectedValue(new Error('write error'));
  callbacks.onFail.mockRejectedValue(new Error('write error'));
  executor.launchPreparedRun(data(await prepare(opus)), meta);
  const live = subscribe(runId);
  await executor.requestStop(runId, 'cancel', callbacks);
  await vi.waitFor(() => expect(releases).toEqual([[]]), wait);
  expect(callbacks.onStopped).toHaveBeenCalledOnce();
  expect(live.res.writableEnded).toBe(true);
  expect(live.frames()).not.toMatch(/run_stopped|run_failed|run_completed/);
  expect(executor.getRun(runId)).toBeNull();
  expect(subscribe(runId).frames()).toBe('');
});

it('fences A without invalidating concurrent B between token signing and real AGY verification', async () => {
  const { executor, launch, subscribe, byosBridge, byosRegistry, mode, pids, efforts } = fixture();
  const before = byosBridge.getCurrentEpochs();
  mode('tree');
  const a = await launch(opus);
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  const driver = byosRegistry.get('agy'), realTurn = driver.runTurn.bind(driver), signed = latch(), resume = latch();
  vi.spyOn(driver, 'runTurn').mockImplementationOnce(async function* (request) {
    signed.open(); await resume.ready; yield* realTurn(request);
  });
  mode('success');
  const b = await launch(agy), live = subscribe(b.runId);
  await signed.ready;
  try {
    await executor.requestStop(a.runId, 'cancel', a.callbacks);
    await vi.waitFor(() => expect(executor.getRun(a.runId)?.state).toBe('stopped'), wait);
    expect(byosBridge.getCurrentEpochs()).toEqual(before);
    expect(live.frames()).not.toContain(a.runId);
    expect(live.res.writableEnded).toBe(false);
  } finally { resume.open(); }
  await vi.waitFor(() => expect(executor.getRun(b.runId)?.state).toBe('completed'), wait);
  expect(b.callbacks.onFail).not.toHaveBeenCalled();
  expect(efforts()).toEqual(['high', 'xhigh']);
  expect(live.frames()).toContain('run_completed');
});

it.each(['stop', 'shutdown'])('interrupts a non-cooperative iterator on %s within 200 ms', async cause => {
  const { executor, launch, byosRegistry, serialMutex, releases, spawns } = fixture();
  const started = latch();
  vi.spyOn(byosRegistry.get('agy'), 'runTurn').mockImplementationOnce(async function* () {
    started.open(); await new Promise<never>(() => {});
  });
  const { runId, callbacks } = await launch(opus);
  await started.ready;
  const start = performance.now();
  if (cause === 'shutdown') await executor.shutdownAll();
  else {
    expect(data(await executor.requestStop(runId, 'cancel', callbacks)).state).toBe('stopping');
    await vi.waitFor(() => expect(releases).toEqual([[]]), { interval: 5, timeout: 190 });
  }
  expect(performance.now() - start).toBeLessThan(200);
  expect(callbacks.onStopped).toHaveBeenCalledOnce();
  expect(executor['active'].size).toBe(0);
  expect(serialMutex.getState('3p').locked).toBe(false);
  expect(spawns()).toBe(0);
}, 1500);

// Exercise the real Grok constructor fallback. New turns have no resume session ID, so only runId links the record.
function useSharedGrokController(registry: ByosDriverRegistry) {
  const driver = registry.get('grok'), turn = driver.runTurn.bind(driver);
  vi.spyOn(driver, 'runTurn').mockImplementationOnce(request => turn({ ...request, processGroupController: undefined }));
}

it.each(['stop', 'shutdown'])('reaps all three Grok PIDs before the %s receipt even with only a shared record', async cause => {
  const { executor, byosRegistry, byosBridge, mode, launch, pids } = fixture(), before = byosBridge.getCurrentEpochs();
  useSharedGrokController(byosRegistry);
  mode('tree');
  const { runId, callbacks } = await launch(grok);
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  const pgid = pids()[0]!;
  expect(byosBridge.getActiveProcesses()).toMatchObject([{ runId, pgid, driverId: 'grok', sessionId: undefined }]);
  const aliveAtReceipt: number[][] = [];
  callbacks.onStopped.mockImplementationOnce(async () => { aliveAtReceipt.push(pids().filter(isPidAlive)); });
  try {
    if (cause === 'shutdown') await executor.shutdownAll();
    else await executor.requestStop(runId, 'cancel', callbacks);
    await vi.waitFor(() => expect(callbacks.onStopped).toHaveBeenCalledOnce(), wait);
    expect(aliveAtReceipt).toEqual([[]]);
    expect(executor.getRun(runId)).toMatchObject({ state: 'stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
    expect(isProcessGroupAlive(pgid)).toBe(false);
    expect(byosBridge.getCurrentEpochs()).toEqual(before);
    expect(executor['survivingGroups'].size).toBe(0);
  } finally { if (isProcessGroupAlive(pgid)) process.kill(-pgid, 'SIGKILL'); }
});

it('rejects Grok completion with an orphan in a shared group even after the leader exits', async () => {
  const { executor, launch, mode, pids, byosRegistry, byosBridge } = fixture(), before = byosBridge.getCurrentEpochs();
  useSharedGrokController(byosRegistry);
  mode('orphan');
  const { runId, callbacks } = await launch(grok);
  try {
    await vi.waitFor(() => expect(executor.getRun(runId)?.endedAt).toBeTruthy(), wait);
    expect(pids()).toHaveLength(2);
    expect(executor.getRun(runId)).toMatchObject({ state: 'failed', failureReason: 'ERR_BYOS_ORPHAN_GROUP' });
    expect(callbacks.onComplete).not.toHaveBeenCalled();
    expect(pids().some(isPidAlive)).toBe(false);
    expect(byosBridge.getCurrentEpochs()).toEqual(before);
  } finally { if (isProcessGroupAlive(pids()[0]!)) process.kill(-pids()[0]!, 'SIGKILL'); }
});

function denySignals(pgid: number) {
  const signal = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (pid === -pgid && sig !== 0) throw Object.assign(new Error('injected signal refusal'), { code: 'EPERM' });
    return signal(pid, sig);
  });
}

it.each([
  { input: opus, controller: 'request' }, { input: grok, controller: 'request' }, { input: grok, controller: 'shared' },
])('retains $input.configuredModelId on EPERM with the $controller controller and retries at shutdown', async ({ input, controller }) => {
  const { executor, launch, mode, pids, serialMutex, releases, prepare, byosBridge, byosRegistry } = fixture();
  const before = byosBridge.getCurrentEpochs();
  if (controller === 'shared') useSharedGrokController(byosRegistry);
  mode('tree');
  const { runId, callbacks } = await launch(input);
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  const { pgid } = byosBridge.getActiveProcesses().find(p => p.runId === runId)!;
  const refuse = denySignals(pgid);
  try {
    await executor.requestStop(runId, 'cancel', callbacks);
    await vi.waitFor(() => expect(executor['survivingGroups'].has(runId)).toBe(true), wait);
    expect(executor.getRun(runId)).toMatchObject({ state: 'stop_failed', stopReceiptId: null });
    expect(pids().filter(isPidAlive)).toHaveLength(3);
    expect(releases).toHaveLength(0);
    if (input === opus) expect(await prepare(opus)).toMatchObject(blocked(429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' }));
  } finally {
    refuse.mockRestore();
    try { await executor.shutdownAll(); }
    finally { if (isProcessGroupAlive(pgid)) process.kill(-pgid, 'SIGKILL'); }
  }
  expect(executor['survivingGroups'].size).toBe(0);
  expect(pids().some(isPidAlive)).toBe(false);
  expect(serialMutex.getState('3p').locked).toBe(false);
  expect(releases).toEqual(input === opus ? [[]] : []);
  expect(byosBridge.getCurrentEpochs()).toEqual(before);
});

it.each(['stop', 'shutdown', 'shared', 'EPERM'])('holds 3p through a delayed process registration on %s', async cause => {
  const { executor, byosRegistry, byosBridge, serialMutex, prepare, launch, mode, dir, binaryPath, pids, releases } = fixture();
  const before = byosBridge.getCurrentEpochs(), register = latch(), registered = latch(), finish = latch();
  mode('tree');
  vi.spyOn(byosRegistry.get('agy'), 'runTurn').mockImplementationOnce(async function* (req) {
    const child = spawn(process.execPath, [binaryPath], { cwd: dir, detached: true, stdio: 'ignore' });
    await register.ready;
    const group = cause === 'shared' ? byosBridge.createProcessGroupController() : req.processGroupController!;
    group.registerProcess({ driverId: 'agy', runId: req.runId, pid: child.pid!, pgid: child.pid!, sessionId: req.sessionFence!.checkSync().sessionId });
    registered.open();
    await finish.ready;
  });
  const { runId, callbacks } = await launch(opus);
  await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(3), wait);
  const pgid = pids()[0]!, refused = cause === 'EPERM' ? denySignals(pgid) : undefined;
  try {
    expect(byosBridge.getActiveProcesses()).toEqual([]);
    const stopping = cause === 'shutdown' ? executor.shutdownAll() : executor.requestStop(runId, 'cancel', callbacks);
    expect(byosBridge.sessionFenceRegistry.isFencedSync(`wb30:${actor.tenantId}:conv:${runId}`)).toBe(true);
    if (refused) await vi.waitFor(() => expect(executor.getRun(runId)?.state).toBe('stop_failed'), wait);
    else await new Promise<void>(resolve => setImmediate(resolve));
    expect(serialMutex.getState('3p').locked).toBe(true);
    if (!refused) expect(callbacks.onStopped).not.toHaveBeenCalled();
    if (cause !== 'shutdown') expect(await prepare(opus)).toMatchObject(blocked(429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' }));
    register.open();
    await registered.ready;
    await stopping;
    await vi.waitFor(() => expect(executor['active'].has(runId)).toBe(false), wait);
    expect(callbacks.onStopped).toHaveBeenCalledOnce();
    if (refused) {
      expect(executor.getRun(runId)).toMatchObject({ state: 'stop_failed', stopReceiptId: null });
      expect(executor['survivingGroups'].has(runId)).toBe(true);
      expect(pids().filter(isPidAlive)).toHaveLength(3);
      expect(serialMutex.getState('3p').locked).toBe(true);
      expect(releases).toEqual([]);
    } else {
      expect(executor.getRun(runId)).toMatchObject({ state: 'stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
      expect(releases).toEqual([[]]);
      expect(isProcessGroupAlive(pgid)).toBe(false);
    }
  } finally {
    refused?.mockRestore();
    register.open(); finish.open();
    try { await executor.shutdownAll(); }
    finally { if (isProcessGroupAlive(pgid)) process.kill(-pgid, 'SIGKILL'); }
  }
  expect(executor['survivingGroups'].size).toBe(0);
  expect(byosBridge.getCurrentEpochs()).toEqual(before);
  expect(pids().some(isPidAlive)).toBe(false);
  expect(releases).toEqual([[]]);
});

it('joins both late controllers during abort and leaves a concurrent detached process outside the run alone', async () => {
  const { executor, byosRegistry, byosBridge, launch, releases, dir, binaryPath, mode, pids } = fixture();
  const ready = latch(), finish = latch(), late: number[] = [];
  mode('tree');
  vi.spyOn(byosRegistry.get('agy'), 'runTurn').mockImplementationOnce(async function* (req) {
    const shared = byosBridge.createProcessGroupController();
    req.abortSignal!.addEventListener('abort', () => {
      for (const [index, group] of [req.processGroupController!, shared].entries()) {
        const pid = late[index]!;
        group.registerProcess({ driverId: 'agy', runId: req.runId, pid, pgid: pid });
      }
    }, { once: true });
    ready.open();
    await finish.ready;
  });
  const { runId, callbacks } = await launch(opus);
  await ready.ready;
  const options = { cwd: dir, detached: true, stdio: 'ignore' } as const;
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
  try {
    for (let i = 0; i < 2; i++) late.push(spawn(process.execPath, [binaryPath], options).pid!);
    await vi.waitFor(() => expect(pids().filter(isPidAlive)).toHaveLength(6), wait);
    expect(byosBridge.getActiveProcesses()).toEqual([]);
    const signals = vi.spyOn(process, 'kill');
    try {
      const stopping = executor.requestStop(runId, 'cancel', callbacks);
      expect(signals).toHaveBeenCalledWith(-late[0]!, 'SIGTERM');
      await stopping;
    } finally { signals.mockRestore(); }
    await vi.waitFor(() => expect(releases).toEqual([[]]), wait);
    expect(late.some(isProcessGroupAlive)).toBe(false);
    expect(isPidAlive(unrelated.pid!)).toBe(true);
    expect(executor.getRun(runId)).toMatchObject({ state: 'stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
  } finally {
    finish.open();
    for (const pid of [...late, unrelated.pid!]) if (isProcessGroupAlive(pid)) process.kill(-pid, 'SIGKILL');
  }
});

it('preserves a numeric guard code but drops arbitrary error text', async () => {
  const { launch, executor, byosRegistry } = fixture();
  const driver = byosRegistry.get('agy');
  for (const message of ['ERR_3P_PREFLIGHT', 'ERR_3P_PREFLIGHT private-text']) {
    vi.spyOn(driver, 'runTurn').mockImplementationOnce(() => { throw new Error(message); });
    const { runId } = await launch(agy);
    await vi.waitFor(() => expect(executor.getRun(runId)?.state).toBe('failed'), wait);
    expect(executor.getRun(runId)?.failureReason).toBe(message.includes(' ') ? 'ERR_BYOS_FAILED' : message);
  }
});

it('does not leak stderr or prompt text across a failed CLI exit', async () => {
  const { launch, executor, byosBridge, subscribe, mode } = fixture(), before = byosBridge.getCurrentEpochs();
  mode('stderr');
  const { runId, callbacks } = await launch({ ...agy, promptText: 'private-prompt-marker' }), live = subscribe(runId);
  await vi.waitFor(() => expect(live.res.writableEnded).toBe(true), wait);
  expect(executor.getRun(runId)).toMatchObject({ state: 'failed', failureReason: 'ERR_PROCESS_NON_ZERO_EXIT' });
  expect(live.frames()).toContain('run_failed');
  expect(JSON.stringify([callbacks.onFail.mock.calls, executor.getRun(runId), live.frames()])).not.toMatch(/private-(error|prompt)-marker/);
  expect(byosBridge.getCurrentEpochs()).toEqual(before);
});

it('delivers empty text and partial usage without manufacturing a zero value', async () => {
  const { launch, mode, executor } = fixture();
  mode('partial');
  const { runId, callbacks } = await launch(agy);
  await vi.waitFor(() => expect(executor.getRun(runId)?.state).toBe('completed'), wait);
  expect(callbacks.onComplete).toHaveBeenCalledWith(expect.objectContaining({ finalText: '',
    usage: { inputTokens: 17, outputTokens: null, totalTokens: null, cachedInputTokens: 11 } }));
  expect(executor.getRun(runId)?.usage).toEqual({ state: 'unavailable', reason: 'upstream_usage_incomplete' });
});

it('isolates tenant reads and does not register a client whose initial write fails', async () => {
  const { launch, executor, subscribe } = fixture();
  const { runId } = await launch(agy), live = subscribe(runId);
  expect(executor.getRun(runId, 'other')).toBeNull();
  expect(subscribe(runId, undefined, 'other').frames()).toBe('');
  const bad = new ServerResponse(new IncomingMessage(new Socket()));
  vi.spyOn(bad, 'write').mockImplementation(() => { throw new Error('disconnected'); });
  executor.subscribeRunEvents(runId, bad, actor.tenantId);
  expect(bad.destroyed).toBe(true);
  expect(bad.listenerCount('close')).toBe(0);
  const socket = new Socket(), gone = new ServerResponse(new IncomingMessage(socket));
  gone.assignSocket(socket);
  socket.destroy();
  executor.subscribeRunEvents(runId, gone, actor.tenantId);
  expect(gone.headersSent).toBe(false);
  await vi.waitFor(() => expect(live.res.writableEnded).toBe(true), wait);
  expect(live.frames()).toContain('run_completed');
  expect(subscribe(runId, { state: 'completed' }, 'other').frames()).toBe('');
  expect(executor.getRun(runId, 'other')).toBeNull();
});
