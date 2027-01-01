// Copyright 2026 OpcOrbit Contributors
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { isPidAlive, type QuotaCollector } from '../../../plane1-runtime-guard/src/index.ts';
import { Plane1RuntimeServer, type Plane1RuntimeServerOptions } from '../../src/server.ts';
import { PLANE1_SESSION_TOKEN_HEADER } from '../../src/types.ts';
import { ByosBackedExecutor, type Wb30RunSseEvent } from '../../src/wb30-byos-executor.ts';
import {
  WB30_BYOS_INTERNAL_SELF_USE_BANNER, WB30_ROUTE_PREFIX, wb30Err,
  type BotUsageResult, type CreateConversationResult, type GetConversationResult, type GetRunResult,
  type ModelConfigResult, type Wb30ActorContext, type Wb30Space,
} from '../../src/wb30/index.ts';

const tenantId = 'tenant_plane1_local', botId = 'bot_cos', projectId = 'proj_default';
const project = { kind: 'project', projectId } as const;
const personal = { kind: 'personal' } as const;
const agy = 'conn-byos-agy', gemini = 'gemini-4-neon', opus = 'claude-opus-5-5';
const grok = 'conn-byos-grok', xai = 'grok-4.7', stub = 'conn-offline-stub';
const message = { text: 'hello', quoteRefs: [], attachmentIds: [] };
const cmd = (space: Wb30Space = project) => ({ space, operationId: randomUUID(), expectedRevision: null, expectedPolicyEpoch: 1 });
const create = (modelRevision: string, space: Wb30Space = project) =>
  ({ ...cmd(space), botId, modelRevision, draftId: randomUUID(), firstMessage: message });
const patch = (connectionId: string, defaultModelId: string, revision = 'modelrev-1') => ({
  ...cmd(), botId, connectionId, defaultModelId, expectedRevision: revision, expectedModelRevision: revision,
  budgetCents: 10, billingOwner: 'owner_personal', currency: 'CNY', unavailablePolicyId: 'ask',
});
const wait = { interval: 10, timeout: 4000 };

// Only the CLI protocol peer and its quota readings are fixtures. A file barrier keeps
// the driver alive until HTTP subscribers have received headers, without racing a timer.
const cli = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), file = name => require('node:path').join(__dirname, name);
const mode = fs.readFileSync(file('mode'), 'utf8');
const depth = process.argv[2] === 'child' ? Number(process.argv[3]) : 0;
const model = process.argv[process.argv.indexOf('--model') + 1];
if (!depth) fs.appendFileSync(file('spawns'), model + '\n');
if (mode === 'tree') {
  process.on('SIGTERM', () => {});
  fs.appendFileSync(file('pids'), process.pid + '\n');
  if (depth < 2) require('node:child_process').spawn(process.execPath, [__filename, 'child', depth + 1], {stdio:'ignore'});
  setInterval(() => {}, 1000);
}
function reply() {
  const emit = obj => console.log(JSON.stringify(obj));
  const usage = { input_tokens: 19, output_tokens: 4, cache_read_tokens: 7 };
  const text = 'answer-' + model;
  if (mode === 'broken') return console.log('invalid json');
  if (model === 'grok-4.7') {
    emit({ type:'system', subtype:'init', model });
    emit({ type:'user', message:{ content:'hello' } });
    emit({ type:'text_delta', delta:text });
    emit({ type:'result', result:text, model, usage });
  } else {
    emit({ event:'init', init:{ model:model + '-reported' } });
    if (mode !== 'partial') emit({ event:'step_update', step_update:{ step_type:'agent_response', text_delta:text } });
    if (mode === 'partial') delete usage.output_tokens;
    if (mode !== 'tree') emit({ event:'result', result:{ status:'SUCCESS', response:mode === 'partial' ? '' : text, usage } });
  }
}
if (mode === 'wait') {
  const timer = setInterval(() => {
    if (fs.readFileSync(file('mode'), 'utf8') === 'go') { clearInterval(timer); reply(); }
  }, 5);
} else if (!depth) reply();
`;

function collector(sourceCli: 'agy' | 'grok', percent: number | null = 5, gate?: Promise<void>): QuotaCollector {
  return { sourceCli, async collect() {
    await gate;
    const collectedAt = new Date().toISOString();
    const families = sourceCli === 'agy' ? ['gemini', '3p'] as const : ['grok'] as const;
    return {
      sourceCli, collectedAt, status: percent === null ? 'degraded' : 'ok', latencyMs: 1, degradedReason: null,
      buckets: percent === null ? [] : families.map(providerFamily => ({
        sourceCli, providerFamily, collectedAt, bucketId: providerFamily + '-5h', usedPercent: percent,
        remainingPercent: 100 - percent, window: '5h' as const, windowDurationMs: 18_000_000,
        resetAt: new Date(Date.now() + 18_000_000).toISOString(),
      })),
    };
  } };
}

const servers = new Set<Plane1RuntimeServer>(), dirs = new Set<string>();
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const s of servers) await s.stop();
  servers.clear();
  for (const dir of dirs) rmSync(dir, { force: true, recursive: true });
  dirs.clear();
});

function seat(actorId: string, role: Wb30ActorContext['role'] = 'member', tenant = tenantId, allowedProjectIds = [projectId]) {
  return { actor: { actorId, role, tenantId: tenant, deploymentId: 'plane1-local', bootGeneration: 1,
    policyEpoch: 1, controlEpoch: 1 }, allowedProjectIds };
}

async function fixture(options: Plane1RuntimeServerOptions = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'wb30-http-'));
  dirs.add(dataDir);
  const binaryPath = join(dataDir, 'driver.cjs');
  const mode = (value: string) => writeFileSync(join(dataDir, 'mode'), value);
  const lines = (name: string) => readFileSync(join(dataDir, name), 'utf8').trim().split(/\s+/).filter(Boolean);
  const spawns = () => lines('spawns'), pids = () => lines('pids').map(Number);
  if (!options.dataDir) {
    writeFileSync(binaryPath, cli, { mode: 0o700 });
    for (const name of ['spawns', 'pids']) writeFileSync(join(dataDir, name), '');
    mode('go');
  }
  const server = new Plane1RuntimeServer({
    enableWb30: true, wb30EnableLiveByos: true, dataDir, serveHostApp: false, quotaRefreshIntervalMs: 0,
    quotaCollectors: [collector('agy'), collector('grok')],
    byosDrivers: { agy: { binaryPath, defaultProtocol: 'stream-json' }, grok: { binaryPath }, codex: { binaryPath } },
    wb30ActorTokens: { member: seat('member'), reviewer: seat('reviewer', 'reviewer'), readonly: seat('reader', 'readonly'),
      revoked: seat('revoked'), foreign: seat('other-owner', 'owner', 'other-tenant'), outside: seat('outside', 'member', tenantId, []) },
    ...options,
  });
  servers.add(server);
  const { url } = await server.start();
  const close = async () => { await server.stop(); servers.delete(server); };
  const runtime = server.getWb30Runtime()!;
  const request = (path: string, body?: object, token = server.sessionToken, signal?: AbortSignal) =>
    fetch(url + (path.startsWith('/api/') ? '' : WB30_ROUTE_PREFIX) + path, {
      method: !body ? 'GET' : path.endsWith('/model') || path.endsWith('/role') ? 'PATCH' : 'POST',
      headers: { ...(token && { [PLANE1_SESSION_TOKEN_HEADER]: token }), 'Content-Type': 'application/json', origin: url },
      body: body && JSON.stringify(body), signal: signal ?? AbortSignal.timeout(8000),
    });
  async function data<T>(path: string, body?: object, expected = 200) {
    const res = await request(path, body);
    const json = await res.json() as { ok: boolean; data: T };
    expect(res.status, JSON.stringify(json)).toBe(expected);
    expect(json.ok).toBe(true);
    return json.data;
  }
  const model = (id = botId) => data<ModelConfigResult>('/bots/' + id + '/model');
  const bind = async (connection: string, id: string) =>
    (await data<{ modelRevision: string }>('/bots/bot_cos/model', patch(connection, id, (await model()).modelRevision))).modelRevision;
  const start = (revision: string, space: Wb30Space = project) =>
    data<CreateConversationResult>('/conversations', create(revision, space), 201);
  const run = (id: string) => data<GetRunResult>('/runs/' + id);
  const conversation = (id: string) => data<GetConversationResult>('/conversations/' + id);
  const usage = () => data<BotUsageResult>('/bots/bot_cos/usage?' + new URLSearchParams({
    space: 'project', projectId, from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString(),
  }));
  async function events(id: string, token?: string, expected = 200) {
    const res = await request('/api/plane1/wb30/runs/' + id + '/events', undefined, token);
    expect(res.status).toBe(expected);
    expect(res.headers.get('content-type')).toContain(expected === 200 ? 'text/event-stream' : 'application/json');
    return res;
  }
  return { server, runtime, dataDir, close, mode, spawns, pids, request, data, model, bind, start, run, conversation, usage, events };
}

async function frames(res: Response) {
  return (await res.text()).split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as Wb30RunSseEvent);
}

it('E2-03/07 keeps default OFF and IP01 isolated, gates formal modes and keeps 47 routes', async () => {
  vi.stubEnv('OPCORBIT_WB30_ENABLE_LIVE_BYOS', undefined);
  const off = await fixture({ wb30EnableLiveByos: undefined });
  expect((await off.model()).availableConnections?.map(c => c.connectionId)).toEqual([stub]);
  expect(await (await off.request('/api/plane1/health')).json()).toMatchObject({ wb30LiveByosEnabled: false });
  const result = await off.start('modelrev-1');
  expect(result.actualExecutionChannel).toBe('offline-stub');
  await off.events(result.runId, '', 404);
  expect(off.runtime.host.executor.realModelCalls).toBe(0);
  expect(off.spawns()).toEqual([]);
  vi.stubEnv('OPCORBIT_WB30_ENABLE_LIVE_BYOS', '1');
  for (const wb30EnableLiveByos of [true, undefined]) {
    expect(() => new Plane1RuntimeServer({ enableWb30: true, wb30EnableLiveByos,
      ip01: { projectId } as NonNullable<Plane1RuntimeServerOptions['ip01']> })).toThrow('ERR_IP01_LIVE_BYOS_FORBIDDEN');
  }
  vi.stubEnv('IP01_CHANNELS', 'offline-stub');
  expect(() => new Plane1RuntimeServer({ enableWb30: true })).toThrow('ERR_IP01_LIVE_BYOS_FORBIDDEN');
  vi.stubEnv('IP01_CHANNELS', undefined);
  for (const options of [{ executionMode: 'byok' }, { executionMode: 'n1x_vllm' },
    { formalExecutorReady: { byok: true } }, { wb30EnableLiveByos: false }] as const) {
    const f = await fixture({ wb30EnableLiveByos: undefined, ...options });
    expect((await f.model()).availableConnections?.map(c => c.connectionId)).toEqual([stub]);
    await f.events('unknown', undefined, 404);
    await f.close();
  }
  await off.close();
  const live = await fixture({ wb30EnableLiveByos: undefined, dataDir: off.dataDir });
  expect(live.runtime.listRoutes()).toHaveLength(47);
  expect(await (await live.request('/api/plane1/health')).json()).toMatchObject({ wb30LiveByosEnabled: true });
  expect((await live.model()).availableConnections).toMatchObject([
    { connectionId: agy, supportedModelIds: [gemini, opus], status: 'available' },
    { connectionId: grok, supportedModelIds: [xai], status: 'available' }, { connectionId: stub },
  ]);
  await live.events(result.runId, undefined, 404);
  type Bot = { bot: { botId: string; botRevision: string } };
  const { bot } = await live.data<Bot>('/bots', { ...cmd(), mode: 'blank', config: {
    name: 'New', responsibility: 'Local', systemPrompt: 'Hello', outputFormat: 'concise',
  } }, 201);
  const copy = await live.data<Bot>('/bots/' + bot.botId + '/copy', { ...cmd(), expectedRevision: bot.botRevision,
    targetSpace: project, name: 'Copy', inheritance: 'structure_only' }, 201);
  for (const id of [bot.botId, copy.bot.botId]) expect((await live.model(id)).connectionId).toBe(stub);
});

it('E2-03/04 streams both drivers, commits before EOF, persists usage and disables old bindings on opt-out', async () => {
  const f = await fixture();
  const runs: CreateConversationResult[] = [];
  for (const [connection, model, reported] of [[agy, gemini, gemini + '-reported'], [grok, xai, xai]] as const) {
    f.mode('wait');
    const result = await f.start(await f.bind(connection, model));
    runs.push(result);
    expect(result).toMatchObject({ actualExecutionChannel: 'byos_internal_self_use', executionModeBanner: WB30_BYOS_INTERNAL_SELF_USE_BANNER });
    const stream = await f.events(result.runId);
    await vi.waitFor(() => expect(f.spawns()).toHaveLength(runs.length), wait);
    expect((await f.run(result.runId)).state).toBe('running');
    f.mode('go');
    const events = await frames(stream);
    expect(events[0]).toMatchObject({ type: 'run_state', externalCustomerDeliveryBlocked: true });
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', runId: result.runId, delta: 'answer-' + model }]);
    expect(events.at(-1)).toMatchObject({ type: 'run_completed', state: 'completed' });
    expect((await f.conversation(result.conversationId)).messages.at(-1)).toMatchObject({
      role: 'assistant', text: 'answer-' + model, requestId: result.requestId,
    });
    const usage = await f.usage();
    expect(usage.entries.find(e => e.requestId === result.requestId)).toMatchObject({
      connectionId: connection, actualExecutionChannel: 'byos_internal_self_use', actualModelVersion: reported,
      inputTokens: 19, outputTokens: 4, totalTokens: 23, cachedInputTokens: 7, costCents: null,
    });
    expect(usage.unknownCostRequestIds).toContain(result.requestId);
  }
  const snapshot = async (s: typeof f) => ({
    usage: await s.usage().then(u => u.entries),
    runs: await Promise.all(runs.map(r => s.run(r.runId))),
    conversations: await Promise.all(runs.map(r => s.conversation(r.conversationId))),
  });
  const before = await snapshot(f);
  await f.close();
  const cold = await fixture({ dataDir: f.dataDir });
  expect(await snapshot(cold)).toEqual(before);
  for (const run of runs) expect(await frames(await cold.events(run.runId))).toMatchObject([{ type: 'run_completed' }]);
  const current = await cold.model();
  expect(current.connectionId).toBe(grok);
  await cold.close();
  const disabled = await fixture({ dataDir: f.dataDir, wb30EnableLiveByos: false });
  expect(await disabled.model()).toMatchObject({ connectionId: grok, connectionStatus: 'unavailable', connectionStatusReason: 'live_byos_disabled' });
  expect((await disabled.request('/conversations', create(current.modelRevision))).status).toBe(422);
  await disabled.events(runs[0]!.runId, undefined, 404);
  expect(disabled.spawns()).toEqual([gemini, xai]);
});

it('E2-04 gates each stream by tenant, project, personal ownership and revocation before replay or subscribe', async () => {
  const f = await fixture();
  f.mode('wait');
  const revision = await f.bind(agy, gemini);
  const { runId } = await f.start(revision);
  f.runtime.host.revokeActor(tenantId, 'revoked');
  for (const [token, status] of [['', 401], ['invalid', 401], ['outside', 403], ['revoked', 403], ['foreign', 404]] as const) {
    const denial = await f.events(runId, token, status);
    expect(await denial.text()).not.toContain('run_state');
  }
  const readers = await Promise.all([undefined, 'member', 'reviewer', 'readonly'].map(token => f.events(runId, token)));
  await readers.pop()!.body!.cancel();
  await vi.waitFor(() => expect(f.spawns()).toHaveLength(1), wait);
  const offline = await f.data<CreateConversationResult>('/conversations', { ...create('modelrev-1'), botId: 'bot_engineer' }, 201);
  expect(offline.actualExecutionChannel).toBe('offline-stub');
  await f.events(offline.runId, 'member', 404);
  f.mode('go');
  for (const stream of readers) expect((await frames(stream)).at(-1)?.type).toBe('run_completed');
  const privateRun = await f.start(revision, personal);
  expect((await frames(await f.events(privateRun.runId))).at(-1)?.type).toBe('run_completed');
  for (const token of ['member', 'reviewer', 'readonly', 'foreign']) await f.events(privateRun.runId, token, 404);
  f.runtime.host.revokeActor(tenantId, 'member');
  expect(await (await f.events(runId, 'member', 403)).json()).toMatchObject({ code: 'ACTOR_REVOKED' });
  expect(f.spawns()).toEqual([gemini, gemini]);
});

it('E2-04 repairs a stranded on-disk run only on cold boot, never on unrelated rollback', async () => {
  const f = await fixture();
  f.mode('wait');
  const { runId, requestId } = await f.start(await f.bind(agy, gemini));
  const stream = await f.events(runId);
  await vi.waitFor(() => expect(f.spawns()).toHaveLength(1), wait);
  const before = JSON.parse(f.runtime.serializeSnapshot());
  const disk = readFileSync(f.runtime.stateFile!, 'utf8');
  await expect(f.runtime.host.transactionRunner.runInTransaction(async () => { throw new Error('unrelated'); })).rejects.toThrow('unrelated');
  expect(JSON.parse(f.runtime.serializeSnapshot())).toEqual({ ...before, clockIso: expect.any(String) });
  expect(readFileSync(f.runtime.stateFile!, 'utf8')).toBe(disk);
  expect((await f.run(runId)).state).toBe('running');
  const crashImage = join(f.dataDir, 'stranded.json');
  copyFileSync(f.runtime.stateFile!, crashImage);
  const cold = await fixture({ wb30StateFile: crashImage });
  expect(await cold.run(runId)).toMatchObject({ state: 'failed', failureReason: 'runtime_restarted_before_completion' });
  expect(await cold.runtime.modelStore.getBudgetReservationByRequest(tenantId, requestId)).toMatchObject({ state: 'released' });
  expect(await frames(await cold.events(runId))).toMatchObject([{ type: 'run_failed' }]);
  expect(cold.spawns()).toEqual([]);
  f.mode('go');
  expect((await frames(stream)).at(-1)?.type).toBe('run_completed');
  // Cost is still unknown. Only the crashed copy releases its reservation.
  expect(await f.runtime.modelStore.getBudgetReservationByRequest(tenantId, requestId)).toMatchObject({
    state: 'reserved', reservedCents: 0, settlementRevision: 1, settlementReceiptId: expect.any(String),
  });
  expect(await f.runtime.modelStore.getRunSnapshot(tenantId, runId)).toMatchObject({ runState: 'completed' });
});

it('E2-04 preserves incomplete usage and finishes five fast turns on a ten-cent limit', async () => {
  const f = await fixture();
  const revision = await f.bind(agy, gemini);
  for (let i = 0; i < 5; i++) {
    f.mode(i === 0 ? 'partial' : 'go');
    const { runId, requestId, conversationId } = await f.start(revision);
    expect((await frames(await f.events(runId))).at(-1)?.type).toBe('run_completed');
    expect(await f.runtime.modelStore.getBudgetReservationByRequest(tenantId, requestId)).toMatchObject({ reservedCents: 0 });
    if (!i) {
      expect((await f.conversation(conversationId)).messages).toHaveLength(1);
      expect((await f.run(runId)).usage).toMatchObject({ state: 'unavailable' });
      expect((await f.usage()).entries[0]).toMatchObject({ inputTokens: 19, outputTokens: null, cachedInputTokens: 7 });
    }
  }
  expect((await f.usage()).unknownCostRequestIds).toHaveLength(5);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function blocked(f: Fixture, revision: string, status: 429 | 503, upstreamCode: string, details = {}) {
  const body = create(revision);
  const count = f.runtime.modelStore.getBudgetReservationCount();
  const before = f.spawns();
  for (let i = 0; i < 2; i++) {
    const res = await f.request('/conversations', body);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ ok: false, code: 'CAPABILITY_UNSUPPORTED',
      error: { httpStatus: 422, details: { upstreamHttpStatus: status, upstreamCode, ...details } } });
  }
  expect(await f.data('/operations/' + body.operationId)).toMatchObject({ state: 'unknown' });
  expect(f.runtime.modelStore.getBudgetReservationCount()).toBe(count);
  expect(f.spawns()).toEqual(before);
}

it('E2-05 refuses Codex and foreign Grok models on B11 without masking access errors or spawning', async () => {
  const f = await fixture();
  for (const [body, status, details] of [
    [patch('conn-byos-codex', 'gpt-6.3-astra'), 422, { reason: 'codex_frozen' }],
    [patch(grok, opus), 403, { upstreamCode: 'ERR_GROK_MODEL_FORBIDDEN' }],
  ] as const) {
    const path = '/bots/bot_cos/model';
    expect(await (await f.request(path, body, 'reviewer')).json()).toMatchObject({ code: 'READ_ONLY_ROLE' });
    for (let i = 0; i < 2; i++) {
      const res = await f.request(path, body);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ error: { details } });
    }
  }
  expect((await f.model()).connectionId).toBe(stub);
  expect(f.spawns()).toEqual([]);
});

it('E2-05 returns real HTTP 429 for 90% and missing telemetry, and 503 after three driver failures', async () => {
  const f = await fixture({ quotaCollectors: [collector('agy', 90), collector('grok', null)] });
  const rev = await f.bind(agy, gemini);
  for (const token of ['readonly', 'reviewer']) {
    const res = await f.request('/conversations', create(rev), token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'READ_ONLY_ROLE' });
  }
  await blocked(f, rev, 429, 'ERR_QUOTA_BLOCKED', { decision: { decision: 'block_hard_cap' } });
  await blocked(f, await f.bind(grok, xai), 429, 'ERR_QUOTA_BLOCKED', { decision: { decision: 'block_no_bucket_telemetry' } });
  expect(f.spawns()).toEqual([]);
  const broken = await fixture();
  broken.mode('broken');
  const revision = await broken.bind(agy, gemini);
  for (let i = 0; i < 3; i++) {
    const run = await broken.start(revision);
    expect((await frames(await broken.events(run.runId))).at(-1)?.type).toBe('run_failed');
  }
  await blocked(broken, revision, 503, 'ERR_CIRCUIT_BREAKER_OPEN', { explicitDowngradeNotice: expect.any(String) });
  expect(broken.spawns()).toEqual([gemini, gemini, gemini]);
});

it('E2-05 aborts only the disconnected POST while two requests share the initial quota refresh', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const source = collector('agy', 1, gate);
  const refresh = vi.spyOn(source, 'collect');
  const prepare = vi.spyOn(ByosBackedExecutor.prototype, 'prepareRun');
  const f = await fixture({ quotaCollectors: [source, collector('grok')] });
  const revision = await f.bind(agy, opus);
  const controller = new AbortController(), body = create(revision);
  const gone = f.request('/conversations', body, undefined, controller.signal);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1), wait);
  const sibling = f.start(revision);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2), wait);
  const signal = prepare.mock.calls[0]![0].requestSignal!;
  expect(signal.aborted).toBe(false);
  controller.abort();
  await expect(gone).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(signal.reason).toBe('client_disconnected'), wait);
  const cancelled = await prepare.mock.results[0]!.value;
  expect(cancelled).toMatchObject({ ok: false, error: { details: { upstreamHttpStatus: 499, upstreamCode: 'ERR_REQUEST_ABORTED' } } });
  expect(prepare.mock.calls[1]![0].requestSignal!.aborted).toBe(false);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(f.server.serialMutex.getState('3p').locked).toBe(false);
  expect(f.spawns()).toEqual([]);
  expect(f.runtime.modelStore.getBudgetReservationCount()).toBe(0);
  expect(await f.data('/operations/' + body.operationId)).toMatchObject({ state: 'unknown' });
  const started = performance.now();
  await f.data('/bots/bot_engineer/role', { ...cmd(), expectedRevision: 'botrev-1', expectedBotRevision: 'botrev-1',
    draft: { name: 'Updated', description: 'Test', instruction: 'Review.', roleLabel: 'Reviewer' } });
  expect(performance.now() - started).toBeLessThan(50);
  release();
  const next = await sibling;
  expect((await frames(await f.events(next.runId))).at(-1)?.type).toBe('run_completed');
  expect(f.spawns()).toEqual([opus]);

  // A disconnected peer cannot read its HTTP status. Exercise the wire adapter separately
  // on a connected request with the actual cancelled result, then an unlisted status.
  if (!cancelled || cancelled.ok) throw new Error('Expected cancellation');
  let rejection = cancelled;
  const transport = await fixture({ wb30: { authorize: async () => rejection } });
  const res = await transport.request('/runs/transport');
  expect(res.status).toBe(499);
  expect(await res.json()).toMatchObject({ error: cancelled.error });
  const other = wb30Err('FORBIDDEN', 'refused', { details: { upstreamHttpStatus: 418 } });
  if (!other.ok) rejection = other;
  expect((await transport.request('/runs/transport')).status).toBe(403);
});

it('E2-05 shares one 3p lease with legacy HTTP and does not block independent Grok dispatch', async () => {
  const f = await fixture();
  f.mode('wait');
  const revision = await f.bind(agy, opus);
  const legacy = await f.request('/api/plane1/turns', { botId, driverId: 'agy', model: opus, prompt: 'legacy' });
  expect(legacy.status).toBe(200);
  await vi.waitFor(() => expect(f.spawns()).toEqual([opus]), wait);
  expect(f.server.serialMutex.getState('3p').locked).toBe(true);
  await blocked(f, revision, 429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' });
  const run = await f.start(await f.bind(grok, xai));
  const stream = await f.events(run.runId);
  await vi.waitFor(() => expect(f.spawns()).toEqual([opus, xai]), wait);
  f.mode('go');
  expect(await legacy.text()).toContain('event: turn_done');
  expect((await frames(stream)).at(-1)?.type).toBe('run_completed');
  expect(f.server.serialMutex.getState('3p').locked).toBe(false);
});

async function tree(f: Fixture, revision: string) {
  f.mode('tree');
  const run = await f.start(revision);
  const stream = await f.events(run.runId);
  await vi.waitFor(() => expect(f.pids().filter(isPidAlive)).toHaveLength(3), wait);
  expect(f.server.serialMutex.getState('3p').locked).toBe(true);
  return { ...run, stream };
}

function expectReaped(f: Fixture, runId: string) {
  expect(f.pids().some(isPidAlive)).toBe(false);
  expect(f.server.byosBridge.getTerminationReports()).toMatchObject([{ runId, confirmedZeroOrphans: true, escalatedToSigkill: true }]);
  expect(f.server.byosBridge.getActiveProcesses()).toHaveLength(0);
  expect(f.server.serialMutex.getState('3p').locked).toBe(false);
}

it('E2-06 kills three levels on run stop, replays the receipt and accepts the next turn in the same conversation', async () => {
  const f = await fixture();
  const modelRevision = await f.bind(agy, opus);
  const { stream, runId, conversationId } = await tree(f, modelRevision);
  await blocked(f, modelRevision, 429, 'ERR_QUOTA_BLOCKED', { reason: 'serial_3p_bucket_busy' });
  const begin = performance.now();
  expect(await f.data('/runs/' + runId + '/stop', {
    ...cmd(), expectedRevision: 'run-rev-1', reason: 'user_cancelled',
  }, 202)).toMatchObject({ state: 'stopping' });
  const last = (await frames(stream)).at(-1);
  expect(last).toMatchObject({ type: 'run_stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
  expect(performance.now() - begin).toBeLessThan(5000);
  expectReaped(f, runId);
  expect(await f.run(runId)).toMatchObject({ state: 'stopped', stopReceiptId: expect.stringMatching(/^stop_/) });
  expect(await frames(await f.events(runId))).toEqual([last]);
  f.mode('go');
  const next = await f.data<CreateConversationResult>('/conversations/' + conversationId + '/turns', {
    ...cmd(), expectedRevision: (await f.conversation(conversationId)).revision, botId, modelRevision, message,
  }, 201);
  expect(next.executionModeBanner).toBeUndefined();
  expect((await frames(await f.events(next.runId))).at(-1)?.type).toBe('run_completed');
  expect((await f.conversation(conversationId)).messages.at(-1)?.text).toBe('answer-' + opus);
  expect(f.spawns()).toEqual([opus, opus]);
});

it('E2-06 closes active HTTP streams and reaps all tree PIDs within 200 ms on non-IP01 shutdown', async () => {
  const f = await fixture();
  const { runId, stream } = await tree(f, await f.bind(agy, opus));
  const readers = [stream, await f.events(runId, 'readonly')].map(frames);
  const begin = performance.now();
  await f.close();
  expect(performance.now() - begin).toBeLessThan(200);
  expectReaped(f, runId);
  for (const events of await Promise.all(readers)) expect(events[0]?.type).toBe('run_state');
});

it('E2-05/07 uses only the two live quota sources by default and fails closed on either missing reading', async () => {
  const checked: string[] = [];
  const f = await fixture({ quotaCollectors: undefined, quotaCliRunner: async binary => {
    checked.push(binary);
    return { stdout: '', stderr: '', exitCode: 1, timedOut: false };
  } });
  for (const [driver, model] of [[agy, gemini], [grok, xai]] as const) {
    await blocked(f, await f.bind(driver, model), 429, 'ERR_QUOTA_BLOCKED', { decision: { decision: 'block_no_bucket_telemetry' } });
  }
  expect(checked.sort()).toEqual(['agy', 'grok']);
  const current = await f.model();
  f.server.setExecutionMode('byok');
  expect((await f.model()).availableConnections?.map(c => c.connectionId)).toEqual([stub]);
  expect((await f.request('/conversations', create(current.modelRevision))).status).toBe(422);
  await f.events('hidden', undefined, 404);
  expect(f.spawns()).toEqual([]);
});
