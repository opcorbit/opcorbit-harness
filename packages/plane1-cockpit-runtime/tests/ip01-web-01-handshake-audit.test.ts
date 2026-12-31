/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';
import { IP01_INTERNAL_NOTICE, type Ip01AuditEvent } from '../src/ip01-host-audit.ts';

const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const ip01 = {
  deploymentId: 'preview-01', bootGeneration: 1, state: 'ready', reason: null,
  channels: ['offline-stub'], mode: 'byos_internal_self_use', notice,
  retryInterceptionSupported: false, externalCustomerDeliveryBlocked: true,
};
const health = '/api/plane1/health';
const handshake = '/api/plane1/ip01/handshake';
const ordinaryHealth = {
  ok: true, plane: 'plane1', executionMode: 'byos_internal_self_use',
  formalExecutorReady: { byok: false, n1x_vllm: false }, packagesWired: ['runtime'],
  host: '127.0.0.1', port: 4310, policyEpoch: 1, controlEpoch: 1, activeRunCount: 0, uptimeMs: 20,
  serverTime: '2026-01-01T00:00:00.000Z',
};
const summary = { ...ordinaryHealth, ip01 };

function fixture(responses: Record<string, Response | Promise<Response>>, baseUrl = 'http://127.0.0.1', sessionToken = '') {
  const requested: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const { pathname } = new URL(String(input), 'http://127.0.0.1');
    requested.push(pathname);
    const response = responses[pathname];
    if (!response) throw new Error('unexpected request');
    return response;
  });
  const adapter = new HttpCockpitAdapter({ baseUrl, sessionToken, fetchImpl });
  return { adapter, requested, fetchImpl };
}

function deferredResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

describe('IP01 Web cold-open handshake', () => {
  it('validates host and then role without requesting business data while either is pending', async () => {
    const host = deferredResponse();
    const actor = deferredResponse();
    const { adapter, requested } = fixture({ [health]: host.promise, [handshake]: actor.promise });
    const result = adapter.checkAccess({ ip01Expected: true });
    expect(requested).toEqual([health]);
    host.resolve(Response.json(summary));
    await vi.waitFor(() => expect(requested).toEqual([health, handshake]));
    actor.resolve(Response.json({ ok: true, role: 'owner', canManage: true, ip01 }));
    await expect(result).resolves.toMatchObject({ kind: 'owner' });
    expect(requested).toEqual([health, handshake]);
  });

  it.each([401, 403, 503])('fails closed on identity HTTP %i', async (status) => {
    const { adapter, requested } = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: false }, { status }),
    });
    await expect(adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'error', ip01: true });
    expect(requested).toEqual([health, handshake]);
  });

  it.each(['health', 'role'] as const)('honors a readonly result from %s', async (stage) => {
    const pending = { ...ip01, state: 'readonly_pending_verification', reason: 'audit_integrity_unverified' };
    const readonly = Response.json({ ok: false, ip01: pending }, { status: 423 });
    const { adapter, requested } = fixture({
      [health]: stage === 'health' ? readonly : Response.json(summary),
      [handshake]: readonly,
    });
    await expect(adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({
      kind: 'readonly', status: pending,
    });
    expect(requested).toEqual(stage === 'health' ? [health] : [health, handshake]);
  });

  it('treats a proxy 423 with no JSON body as read only', async () => {
    const { adapter, requested } = fixture({
      [health]: Response.json(summary), [handshake]: new Response(null, { status: 423 }),
    });
    await expect(adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({
      kind: 'readonly', status: { reason: 'runtime_reported_readonly', state: 'readonly_pending_verification' },
    });
    expect(requested).toEqual([health, handshake]);
  });

  it('ignores an obsolete denial after reconnect and rereads the out-of-band session', async () => {
    const stale = deferredResponse();
    const headers: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === health) return Response.json(summary);
      if (pathname === handshake) {
        headers.push(new Headers(init?.headers).get('x-opcorbit-session-token') ?? '');
        return Response.json({ ok: true, role: 'owner', canManage: true, ip01 });
      }
      return stale.promise;
    });
    const adapter = new HttpCockpitAdapter({ baseUrl: 'http://127.0.0.1', sessionToken: '', fetchImpl });
    expect((await adapter.checkAccess({ ip01Expected: true, sessionToken: 'synthetic-first' })).kind).toBe('owner');
    const quota = adapter.refreshQuota();
    expect((await adapter.checkAccess({ ip01Expected: true, reconnect: true, sessionToken: 'synthetic-retry' })).kind).toBe('owner');
    stale.resolve(Response.json({ ok: false }, { status: 401 }));
    await quota;
    expect(headers).toEqual(['synthetic-first', 'synthetic-retry']);
    expect(adapter.getState()).toMatchObject({ ip01: { state: 'ready' }, lastRevocationReason: null });
  });

  it('keeps an explicit external session empty and rejects a reviewer-to-owner role change', async () => {
    const { adapter, fetchImpl, requested } = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: true, role: 'owner', canManage: true, ip01 }),
    });
    const checked = await adapter.checkAccess({
      ip01Expected: true, reconnect: true, sessionToken: '', lockedRole: 'reviewer',
    });
    expect(new Headers(fetchImpl.mock.calls.at(-1)?.[1]?.headers)
      .get('x-opcorbit-disable-default-session')).toBe('1');
    expect(checked).toMatchObject({ kind: 'error' });
    expect(requested).toEqual([health, handshake]);
  });

  it('treats an empty 423 as an immediate write freeze for later write entry points', async () => {
    const { adapter, requested } = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: true, role: 'owner', canManage: true, ip01 }),
      '/api/plane1/quota': new Response(null, { status: 423 }),
    });
    expect((await adapter.checkAccess({ ip01Expected: true })).kind).toBe('owner');
    await adapter.refreshQuota();
    expect(adapter.getState().ip01).toMatchObject({ state: 'readonly_pending_verification' });
    await expect(adapter.ip01Actions.onSaveDraft('bot_cos', 'synthetic')).rejects.toThrow();
    expect(requested).toEqual([health, handshake, '/api/plane1/quota']);
  });

  it('accepts only HTTP 200 as a positive health proof', async () => {
    const { adapter, requested } = fixture({
      [health]: Response.json({ ok: true, plane: 'plane1' }, { status: 201 }),
    });
    await expect(adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'error' });
    expect(requested).toEqual([health]);
  });

  it('detects IP01 without a bootstrap flag and restricts the reviewer', async () => {
    const { adapter, requested } = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: true, role: 'reviewer', canManage: false, ip01 }),
    });
    await expect(adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'reviewer' });
    expect(requested).toEqual([health, handshake]);
    expect(IP01_INTERNAL_NOTICE).toBe(notice);
  });

  it.each([
    { ok: true, plane: 'plane1' },
    { ...ordinaryHealth, executionMode: undefined },
    { ...ordinaryHealth, executionMode: 'unsupported' },
    { ...ordinaryHealth, formalExecutorReady: undefined },
    { ...ordinaryHealth, formalExecutorReady: { byok: false } },
    { ...ordinaryHealth, packagesWired: undefined },
    { ...ordinaryHealth, packagesWired: [42] },
    { ...ordinaryHealth, controlEpoch: undefined },
    { ...ordinaryHealth, port: 0 },
    { ...ordinaryHealth, serverTime: 'invalid' },
  ])('P1-01 rejects an incomplete ordinary Web health proof', async (body) => {
    const { adapter, requested } = fixture({ [health]: Response.json(body) }, '');
    await expect(adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'error' });
    expect(requested).toEqual([health]);
  });

  it('accepts a complete ordinary Web health proof and the compact Desktop contract', async () => {
    const { adapter } = fixture({ [health]: Response.json(ordinaryHealth) }, '');
    await expect(adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'ordinary' });
    const { ok, plane, executionMode, formalExecutorReady, packagesWired } = ordinaryHealth;
    const compact = fixture({ [health]: Response.json({ ok, plane, executionMode, formalExecutorReady, packagesWired }) });
    await expect(compact.adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'ordinary' });
  });

  describe.each(['Web', 'Desktop'] as const)('P1-RI-01 %s health contract', (surface) => {
    const desktop = surface === 'Desktop';
    const modeFixture = (executionMode: unknown) => fixture({
      [health]: Response.json(desktop
        ? { ok: true, executionMode, wiredPackages: [] }
        : { ...ordinaryHealth, executionMode }),
    }, desktop ? 'http://127.0.0.1' : '', desktop ? 'synthetic' : '');
    const options = { ip01Expected: false, legacyDesktopBridge: desktop };

    it.each(['formal_byok', 'formal_n1x_vllm', 'unknown_fixture_mode', '', 42, null, undefined])(
      'rejects the non-contract mode %s before business reads',
      async (mode) => {
        const { adapter, requested } = modeFixture(mode);
        await expect(adapter.checkAccess(options)).resolves.toMatchObject({ kind: 'error' });
        expect(requested).toEqual([health]);
      },
    );

    it.each(['byok', 'n1x_vllm', 'byos_internal_self_use'])('accepts %s', async (mode) => {
      const { adapter, requested } = modeFixture(mode);
      await expect(adapter.checkAccess(options)).resolves.toMatchObject({ kind: 'ordinary' });
      expect(requested).toEqual([health]);
    });
  });

  it('keeps the original trusted Desktop projection out of the Web health gate', async () => {
    const legacy = () => ({ [health]: Response.json({ ok: true, executionMode: 'byos_internal_self_use', wiredPackages: [] }) });
    const desktop = fixture(legacy(), 'http://127.0.0.1', 'synthetic');
    await expect(desktop.adapter.checkAccess({ ip01Expected: false, legacyDesktopBridge: true }))
      .resolves.toMatchObject({ kind: 'ordinary' });
    const web = fixture(legacy(), '', 'synthetic');
    await expect(web.adapter.checkAccess({ ip01Expected: false, legacyDesktopBridge: true }))
      .resolves.toMatchObject({ kind: 'error' });
  });

  it('requires IP01 once requested and leaves the ordinary host path available', async () => {
    const ordinary = () => fixture({ [health]: Response.json({ ...summary, ip01: undefined }) });
    await expect(ordinary().adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({ kind: 'error', ip01: true });
    await expect(ordinary().adapter.checkAccess({ ip01Expected: false })).resolves.toMatchObject({ kind: 'ordinary' });
  });
});

describe('IP01 four-way event reconciliation', () => {
  it('rejects global order inversions and mismatched expected role, reason and generation', async () => {
    const { reconcileIp01HostAudit } = await import('../src/ip01-host-audit.ts');
    const common = { bootGeneration: 2, mode: 'byos_internal_self_use' as const,
      notice: IP01_INTERNAL_NOTICE, retryInterceptionSupported: false as const,
      externalCustomerDeliveryBlocked: true as const, at: new Date(0).toISOString() } as const;
    const a: Ip01AuditEvent = { ...common, attemptId: 'a', type: 'role_verified', role: 'reviewer' };
    const b: Ip01AuditEvent = { ...common, attemptId: 'b', type: 'role_rejected', reason: 'forbidden' };
    const valid = [
      { attemptId: 'a', calls: [], events: [{ type: 'role_verified', role: 'reviewer', bootGeneration: 2 }] },
      { attemptId: 'b', calls: [], events: [{ type: 'role_rejected', reason: 'forbidden' }] },
    ] as const;
    const trace = [{ attemptId: 'a', complete: true, calls: [] }, { attemptId: 'b', complete: true, calls: [] }];
    expect(reconcileIp01HostAudit(valid, trace, [a, b], { complete: true, records: [a, b] })).toEqual([]);
    expect(reconcileIp01HostAudit(valid, trace, [a, b], { complete: true, records: [b, a] }))
      .toContain('durable_order_mismatch');
    expect(reconcileIp01HostAudit(valid, trace, [b, a], { complete: true, records: [b, a] })).toEqual(
      expect.arrayContaining(['emitted_order_mismatch', 'durable_order_mismatch']));
    const wrong = [{ ...a, role: 'owner', bootGeneration: 1 }, { ...b, reason: 'unverified' }] as const;
    expect(reconcileIp01HostAudit(valid, trace, wrong, { complete: true, records: wrong })).toEqual(
      expect.arrayContaining(['a:payload_mismatch', 'b:payload_mismatch']));
  });

  it('requires external observer completion and catches missing and repeated rejection records', async () => {
    const { reconcileIp01HostAudit } = await import('../src/ip01-host-audit.ts');
    const attemptId = 'rejection-test';
    const item: Ip01AuditEvent = { attemptId, type: 'channel_rejected' as const, reason: 'P1_CHANNEL_REJECTED',
      bootGeneration: 1, mode: 'byos_internal_self_use' as const, notice: IP01_INTERNAL_NOTICE,
      retryInterceptionSupported: false as const, externalCustomerDeliveryBlocked: true as const,
      at: new Date(0).toISOString() };
    const plan = [{ attemptId, calls: [], events: [item.type] }];
    const trace = [{ attemptId, complete: true, calls: [] }];
    expect(reconcileIp01HostAudit(plan, trace, [item], { records: [item], complete: true })).toEqual([]);
    expect(reconcileIp01HostAudit(plan, [], [item], { records: [item], complete: true })).toContain('rejection-test:trace_incomplete');
    expect(reconcileIp01HostAudit(plan, trace, [], { records: [], complete: true })).toContain('rejection-test:emission_mismatch');
    expect(reconcileIp01HostAudit(plan, trace, [item], { records: [], complete: true })).toContain('rejection-test:durability_mismatch');
    expect(reconcileIp01HostAudit(plan, trace, [item], { records: [item, item], complete: true })).toContain('rejection-test:durability_mismatch');
    expect(reconcileIp01HostAudit(plan, trace, [item], { records: [item], complete: false })).toContain('durable_log_incomplete');
  });
});


const startupRoots: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const root of startupRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function startupFixture() {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const addr = socket.address();
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  if (!addr || typeof addr === 'string') throw new Error('Expected loopback port');
  const root = fs.mkdtempSync(path.join(process.cwd(), '.web01-start-'));
  startupRoots.push(root);
  const env = {
    NODE_ENV: 'test', IP01_ROOT: root, IP01_DEPLOYMENT_ID: 'preview-01', IP01_NODE: 'test-node',
    IP01_PG: '123:fake_db', IP01_PG_URL: 'postgresql://127.0.0.1/fake_db',
    PLANE1_PORT: String(addr.port), PLANE1_RUNTIME_URL: `http://127.0.0.1:${addr.port}`,
  } as const;
  const { readIp01Config, prepareIp01Host, checkIp01HostAccess } = await import('../src/ip01-isolation.ts');
  const config = readIp01Config(env);
  const verifier: import('../src/ip01-isolation.ts').Ip01PgVerifier = async ({ identity }) => {
    const { pgIdentity, ...node } = identity;
    return { evidence: { pgIdentity, nodes: [node] }, release: async () => {} };
  };
  const { startIp01Host } = await import('../scripts/start-host.ts');
  const { IP01_AUDIT_FILE } = await import('../src/ip01-host-audit.ts');
  return {
    env, config, verifier, prepareIp01Host, checkIp01HostAccess, startIp01Host,
    journal: path.join(root, IP01_AUDIT_FILE),
  };
}

const pgUrl = process.env.IP01_TEST_DATABASE_URL;
const requireBuiltin = createRequire(import.meta.url);

async function authenticatedStartupFixture() {
  const fixture = await startupFixture();
  const uri = new URL(pgUrl!);
  if (uri.hostname !== '127.0.0.1') throw new Error('Expected disposable loopback PostgreSQL');
  const database = `ip01_start_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: uri.href });
  stops.push(() => admin.end());
  await admin.query(`CREATE DATABASE "${database}"`);
  stops.push(async () => { await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`); });
  uri.pathname = `/${database}`;
  const app = new Pool({ connectionString: uri.href });
  try {
    const migrations = path.resolve(import.meta.dirname, '../../../db/migrations');
    for (const name of fs.readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
      await app.query(fs.readFileSync(path.join(migrations, name), 'utf8'));
    }
    await app.query("INSERT INTO tenants (id, display_name) VALUES ('startup-tenant', 'Startup fixture')");
    await app.query(`INSERT INTO users (id, tenant_id, display_name, role, allowed_project_ids)
      VALUES ('startup-owner', 'startup-tenant', 'Startup owner', 'sme_owner', '["startup-project"]')`);
    await app.query(`CREATE TABLE public.ip01_deployment_nodes
      (deployment_id text, node_id text, host_id text, root_path text, runtime_url text)`);
    const { IP01_DEPLOYMENT_ID, IP01_NODE, IP01_ROOT, PLANE1_RUNTIME_URL } = fixture.env;
    await app.query('INSERT INTO public.ip01_deployment_nodes VALUES ($1,$2,$3,$4,$5)',
      [IP01_DEPLOYMENT_ID, IP01_NODE, hostname(), IP01_ROOT, PLANE1_RUNTIME_URL]);
    const { rows: [pg] } = await app.query<{ identity: string }>(
      "SELECT system_identifier::text || ':' || current_database() AS identity FROM pg_catalog.pg_control_system()",
    );
    if (!pg?.identity) throw new Error('Missing test deployment database identity');
    return { ...fixture, env: {
      ...fixture.env, IP01_PG: pg.identity, IP01_PG_URL: uri.href, IP01_TENANT_ID: 'startup-tenant',
      IP01_PROJECT_ID: 'startup-project', IP01_OWNER_ACTOR_ID: 'startup-owner', PLANE1_SESSION_TOKEN: randomUUID(),
    } };
  } finally {
    await app.end();
  }
}

type StartupResult = Awaited<ReturnType<typeof import('../scripts/start-host.ts').startIp01Host>>;

async function assertStartupFreeze(start: () => Promise<StartupResult>, server: StartupResult) {
  stops.push(server.stop);
  const frozen = {
    state: 'readonly_pending_verification', reason: 'audit_integrity_unverified', bootGeneration: 1,
  };
  expect(server.status()).toMatchObject(frozen);
  expect(server.audit.records()).toContainEqual(expect.objectContaining({ type: 'host_frozen', reason: 'reconciliation_failed' }));
  const read = async (url: string, route: string) => {
    const response = await fetch(url + route, { headers: { connection: 'close' } });
    expect(response.status).toBe(423);
    expect(await response.json()).toMatchObject({ ip01: frozen });
  };
  await read(server.url, handshake);
  await read(server.url, '/api/plane1/bots');
  await server.stop();
  const restarted = await start();
  stops.push(restarted.stop);
  expect(restarted.status()).toMatchObject(frozen);
  await read(restarted.url, handshake);
}

async function failedHttpAttempt(transport: typeof http | typeof https, method: 'request' | 'get', port: number) {
  return new Promise<string | undefined>((resolve, reject) => {
    // The custom lookup never sends DNS off-host. The get cases try a closed loopback port.
    const req = transport[method]({
      hostname: 'startup-observation.invalid', port, agent: false,
      lookup(_host, options, done) {
        if (method === 'request') {
          done(Object.assign(new Error('Synthetic offline DNS failure'), { code: 'ENOTFOUND' }), '', 4);
        } else if (options.all) {
          done(null, [{ address: '127.0.0.1', family: 4 }], 4);
        } else {
          done(null, '127.0.0.1', 4);
        }
      },
    }, () => reject(new Error('The offline probe unexpectedly connected')));
    req.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
    if (method === 'request') req.end();
  });
}

describe.skipIf(!pgUrl)('P1-05 authenticated listener boundary', () => {
  it('opens with zero reconciliation findings and an owner handshake 200', async () => {
    const { env, startIp01Host } = await authenticatedStartupFixture();
    const emitted: Ip01AuditEvent[] = [];
    const runnerUrl = 'http://startup-runner.invalid:4310';
    const { Ip01FormalDispatch } = await import('../src/ip01-formal-dispatch.ts');
    const actualStart = Ip01FormalDispatch.prototype.start;
    const actualFetch = globalThis.fetch;
    const contacted = vi.fn(() => new Response(null, { status: 503 }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      String(input).startsWith(runnerUrl + '/') ? contacted() : actualFetch(input, init));
    vi.spyOn(Ip01FormalDispatch.prototype, 'start').mockImplementation(function (this: InstanceType<typeof Ip01FormalDispatch>) {
      actualStart.call(this);
      expect(contacted).not.toHaveBeenCalled();
    });
    const server = await startIp01Host({
      ...env, IP01_RUNNER_URL: runnerUrl, IP01_RUNNER_NODE_ID: 'startup-runner', IP01_RUNNER_SECRET: randomUUID(),
      IP01_STOP_CONTROL_URL: env.PLANE1_RUNTIME_URL + '/control/v1/ip01/detached-stop', IP01_STOP_CONTROL_TOKEN: randomUUID(),
    }, undefined, (event) => emitted.push(event));
    stops.push(server.stop);
    expect(server.status()).toMatchObject({ state: 'ready', bootGeneration: 1 });
    await vi.waitFor(() => expect(contacted).toHaveBeenCalled());
    expect(server.audit.records()).toEqual(emitted);
    expect(emitted.map(({ type }) => type)).toEqual(['host_start', 'refresh_suppressed']);
    const response = await fetch(server.url + handshake, {
      headers: { 'x-opcorbit-session-token': env.PLANE1_SESSION_TOKEN, connection: 'close' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ role: 'owner' });
  });

  it.each(['runtime.start process', 'formal.start process'])('2B freezes an operation in %s before listening', async (where) => {
    const { env, startIp01Host } = await authenticatedStartupFixture();
    const { Plane1RuntimeServer } = await import('../src/server.ts');
    const { Ip01FormalDispatch } = await import('../src/ip01-formal-dispatch.ts');
    const formalStart = Ip01FormalDispatch.prototype.start;
    const runtimeStart = Plane1RuntimeServer.prototype.start;
    const injected = vi.fn();
    const restore = where === 'formal.start process'
      ? vi.spyOn(Ip01FormalDispatch.prototype, 'start').mockImplementation(function (this: InstanceType<typeof Ip01FormalDispatch>) {
        injected();
        execFileSync(process.execPath, ['-e', '']);
        formalStart.call(this);
      })
      : vi.spyOn(Plane1RuntimeServer.prototype, 'start').mockImplementation(async function (
        this: InstanceType<typeof Plane1RuntimeServer>, ...args: Parameters<typeof runtimeStart>
      ) {
        await promisify(execFile)(process.execPath, ['-e', '']);
        injected();
        return runtimeStart.apply(this, args);
      });
    const server = await startIp01Host(env);
    restore.mockRestore();
    expect(injected).toHaveBeenCalledOnce();
    await assertStartupFreeze(() => startIp01Host(env), server);
  });

  it('2B verifies the startup journal before formal recovery can write', async () => {
    const { env, startIp01Host } = await authenticatedStartupFixture();
    const { Ip01FormalDispatch } = await import('../src/ip01-formal-dispatch.ts');
    const initialize = vi.spyOn(Ip01FormalDispatch.prototype, 'start');
    const server = await startIp01Host(env, undefined, (event) => {
      if (event.type === 'host_start') {
        vi.spyOn(fs, 'writeSync').mockImplementationOnce(((_fd: number, bytes: Buffer) => bytes.length) as typeof fs.writeSync);
      }
    });
    expect(initialize).not.toHaveBeenCalled();
    await assertStartupFreeze(() => startIp01Host(env), server);
  });

  it('2B keeps the business gate closed through the actual listening event', async () => {
    const { env, startIp01Host } = await authenticatedStartupFixture();
    const realListen = http.Server.prototype.listen;
    const port = Number(env.PLANE1_PORT);
    const injected = vi.fn();
    const listen = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server, ...args: Parameters<typeof realListen>
    ) {
      if (args[0] === port) {
        listen.mockRestore();
        this.prependOnceListener('listening', () => {
          execFileSync(process.execPath, ['-e', '']);
          injected();
        });
      }
      return Reflect.apply(realListen, this, args);
    });
    const server = await startIp01Host(env);
    expect(injected).toHaveBeenCalledOnce();
    await assertStartupFreeze(() => startIp01Host(env), server);
  });

  it('PR #16 R3 Fix 1 (live PG18): real tsx start-host.ts under empty TMPDIR/XDG_CACHE_HOME starts ready with zero automation-daemon and survives clean restart', async () => {
    const { env } = await authenticatedStartupFixture();
    const { spawn } = await import('node:child_process');
    const coldTmp = fs.mkdtempSync(path.join(process.cwd(), '.web01-pg-cold-tmp-'));
    const coldXdg = fs.mkdtempSync(path.join(process.cwd(), '.web01-pg-cold-xdg-'));
    startupRoots.push(coldTmp, coldXdg);

    const launchOnce = async (tmpDir: string, xdgDir: string) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/start-host.ts'], {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: {
          ...process.env,
          ...env,
          TMPDIR: tmpDir,
          XDG_CACHE_HOME: xdgDir,
          PLANE1_BOOTSTRAP_JSON_STDOUT: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stopChild = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGTERM');
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 4000))]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exited;
        }
      };
      stops.push(stopChild);
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`start-host.ts timed out; stderr=${stderr}`)), 40_000);
        child.once('exit', (code, sig) => {
          clearTimeout(timer);
          reject(new Error(`start-host.ts exited early (${code}/${sig}); stdout=${stdout}; stderr=${stderr}`));
        });
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const nl = stdout.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(stdout.slice(0, nl));
          }
        });
      });
      return { boot: JSON.parse(line) as Record<string, unknown>, stopChild };
    };

    // Cold boot #1 with brand-new empty TMPDIR + XDG_CACHE_HOME
    const first = await launchOnce(coldTmp, coldXdg);
    expect(first.boot).toMatchObject({ ready: true, listening: true, state: 'ready', reason: null, bootGeneration: 1 });
    const healthRes = await fetch(`${env.PLANE1_RUNTIME_URL}/api/plane1/health`, {
      headers: { 'x-opcorbit-session-token': env.PLANE1_SESSION_TOKEN, connection: 'close' },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json() as { ip01?: { state?: string }; packagesWired?: string[] };
    expect(healthJson.ip01?.state).toBe('ready');
    expect(healthJson.packagesWired ?? []).not.toContain('@opcorbit/plane1-automation-daemon');
    await first.stopChild();

    // Clean restart #2 on the SAME IP01_ROOT with another fresh empty TMPDIR -> must stay ready!
    const coldTmp2 = fs.mkdtempSync(path.join(process.cwd(), '.web01-pg-cold-tmp2-'));
    const coldXdg2 = fs.mkdtempSync(path.join(process.cwd(), '.web01-pg-cold-xdg2-'));
    startupRoots.push(coldTmp2, coldXdg2);
    const second = await launchOnce(coldTmp2, coldXdg2);
    expect(second.boot).toMatchObject({ ready: true, listening: true, state: 'ready', reason: null, bootGeneration: 2 });
    await second.stopChild();
  }, 90_000);
});

describe('P1-05 production startup and ordered reconciliation', () => {
  it('matches the real launcher startup events before opening its listener', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const emitted: Ip01AuditEvent[] = [];
    const server = await startIp01Host(env, verifier, (event) => emitted.push(event));
    stops.push(server.stop);
    expect(server).toMatchObject({ listening: true });
    expect(server.status().state).toBe('ready');
    expect(emitted.map(({ type }) => type)).toEqual(['host_start', 'refresh_suppressed']);
    expect(server.audit.records()).toEqual(emitted);
    expect(emitted[0]?.attemptId).toEqual(emitted[1]?.attemptId);
  });

  it.each(['missing', 'tampered'])('keeps the real launcher readonly when its startup record is %s', async (damage) => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const write = fs.writeSync;
    const server = await startIp01Host(env, verifier, (event) => {
      if (event.type !== 'host_start') return;
      vi.spyOn(fs, 'writeSync').mockImplementationOnce(((fd: number, bytes: Buffer) => {
        if (damage === 'tampered') {
          write(fd, Buffer.from(JSON.stringify({ ...event, state: 'readonly_pending_verification', reason: 'synthetic' }) + '\n'));
        }
        return bytes.length;
      }) as typeof fs.writeSync);
    });
    stops.push(server.stop);
    expect(server.status()).toMatchObject({ state: 'readonly_pending_verification', reason: 'audit_integrity_unverified' });
    expect(server.audit.records()).toContainEqual(expect.objectContaining({ type: 'host_frozen', reason: 'reconciliation_failed' }));
    const health = await fetch(server.url + '/api/plane1/health', { headers: { connection: 'close' } });
    expect(await health.json()).toMatchObject({ ip01: { state: 'readonly_pending_verification' } });
    await server.stop();
    const restarted = await startIp01Host(env, verifier);
    stops.push(restarted.stop);
    expect(restarted.status()).toMatchObject({
      state: 'readonly_pending_verification', reason: 'audit_integrity_unverified', bootGeneration: 1,
    });
  });

  it('independently detects an actual synthetic process during the production startup window', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const server = await startIp01Host(env, async (config) => {
      await promisify(execFile)(process.execPath, ['-e', '']);
      return verifier(config);
    });
    stops.push(server.stop);
    expect(server.status()).toMatchObject({ state: 'readonly_pending_verification', reason: 'audit_integrity_unverified' });
    expect(server.audit.records()).toContainEqual(expect.objectContaining({ type: 'host_frozen', reason: 'reconciliation_failed' }));
  });

  it.each(['esm execFileSync', 'esm spawnSync', 'cjs execFileSync', 'cjs spawnSync', 'cjs execSync'])(
    '2A freezes an actual synchronous subprocess through %s',
    async (entry) => {
      const { env, verifier, startIp01Host } = await startupFixture();
      const builtin = requireBuiltin('node:child_process') as typeof import('node:child_process');
      const originals = [builtin.execFileSync, builtin.spawnSync, builtin.execSync];
      const server = await startIp01Host(env, async (config) => {
        if (entry === 'esm execFileSync') execFileSync(process.execPath, ['-e', '']);
        if (entry === 'esm spawnSync') expect(spawnSync(process.execPath, ['-e', '']).status).toBe(0);
        if (entry === 'cjs execFileSync') builtin.execFileSync(process.execPath, ['-e', '']);
        if (entry === 'cjs spawnSync') expect(builtin.spawnSync(process.execPath, ['-e', '']).status).toBe(0);
        if (entry === 'cjs execSync') builtin.execSync('exit 0');
        return verifier(config);
      });
      expect([builtin.execFileSync, builtin.spawnSync, builtin.execSync]).toEqual(originals);
      await assertStartupFreeze(() => startIp01Host(env, verifier), server);
    },
  );

  it.each(['ESM', 'CommonJS'])('2A detects a native %s synchronous call under tsx', async (projection) => {
    const { env } = await startupFixture();
    const entry = `
      import assert from 'node:assert/strict';
      import { execFileSync, spawnSync } from 'node:child_process';
      import { createRequire } from 'node:module';
      import { startIp01Host } from './scripts/start-host.ts';
      const builtin = createRequire(import.meta.url)('node:child_process');
      const originalSpawn = spawnSync;
      const originalExec = builtin.execFileSync;
      const native = process.binding('spawn_sync');
      const originalBinding = Object.getOwnPropertyDescriptor(native, 'spawn');
      const runtime = await startIp01Host(process.env, async ({ identity }) => {
        if (process.env.WEB01_TEST_PROJECTION === 'ESM') {
          assert.equal(spawnSync(process.execPath, ['-e', '']).status, 0);
        } else {
          originalExec(process.execPath, ['-e', '']);
        }
        const { pgIdentity, ...node } = identity;
        return { evidence: { pgIdentity, nodes: [node] }, release: async () => {} };
      });
      try {
        assert.equal(runtime.status().reason, 'audit_integrity_unverified');
        assert.equal(runtime.status().bootGeneration, 1);
        assert.equal(spawnSync, originalSpawn);
        assert.equal(builtin.execFileSync, originalExec);
        assert.equal(execFileSync, originalExec);
        assert.deepEqual(Object.getOwnPropertyDescriptor(native, 'spawn'), originalBinding);
      } finally {
        await runtime.stop();
      }
    `;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', entry], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, ...env, WEB01_TEST_PROJECTION: projection },
    });
  });

  it('keeps unrelated synchronous work and actual loopback HTTP outside the startup call ledger', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const loopback = http.createServer((_request, response) => response.end());
    stops.push(() => new Promise<void>((resolve) => loopback.close(() => resolve())));
    await new Promise<void>((resolve) => loopback.listen(0, '127.0.0.1', resolve));
    const address = loopback.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback fixture address');
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const starting = startIp01Host(env, async (config) => {
      await wait;
      await new Promise<void>((resolve, reject) => {
        http.get(`http://127.0.0.1:${address.port}`, (response) => {
          response.resume();
          response.once('end', resolve);
        }).once('error', reject);
      });
      return verifier(config);
    });
    const isolated = spawnSync(process.execPath, ['-e', '']);
    release();
    const server = await starting;
    stops.push(server.stop);
    expect(isolated.status).toBe(0);
    expect(server.status()).toMatchObject({ state: 'ready' });
    expect(server.audit.records().map(({ type }) => type)).toEqual(['host_start', 'refresh_suppressed']);
  });

  it.each([
    { label: 'http.request', transport: http, method: 'request' }, { label: 'http.get', transport: http, method: 'get' },
    { label: 'https.request', transport: https, method: 'request' }, { label: 'https.get', transport: https, method: 'get' },
  ] as const)('2C freezes an offline non-loopback $label creation', async ({ transport, method }) => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const server = await startIp01Host(env, async (config) => {
      const code = await failedHttpAttempt(transport, method, Number(env.PLANE1_PORT));
      expect(code).toBe(method === 'request' ? 'ENOTFOUND' : 'ECONNREFUSED');
      return verifier(config);
    });
    await assertStartupFreeze(() => startIp01Host(env, verifier), server);
  });

  it('persistently freezes if both real event streams reverse the expected attempts', async () => {
    const { config, verifier, journal, prepareIp01Host, checkIp01HostAccess } = await startupFixture();
    const host = await prepareIp01Host(config, verifier);
    stops.push(host.stop);
    const before = fs.readFileSync(journal);
    const open = host.audit.records().length;
    const emitted: Ip01AuditEvent[] = [];
    const unsubscribe = host.audit.observeEvents((event) => emitted.push(event));
    const first = await checkIp01HostAccess(host, false, async () => 'owner');
    const second = await checkIp01HostAccess(host, false, async () => 'reviewer');
    unsubscribe();
    const reversed = [...emitted.slice(2), ...emitted.slice(0, 2)];
    fs.writeFileSync(journal, before);
    for (const event of reversed) fs.appendFileSync(journal, JSON.stringify(event) + '\n');
    const ids = [first.body.attemptId, second.body.attemptId];
    const expected = ids.map((attemptId) => ({ attemptId, calls: [],
      events: ['cold_open_handshake', 'role_verified'] as const }));
    const trace = ids.map((attemptId) => ({ attemptId, complete: true, calls: [] }));
    expect(host.audit.verifyReconciliation(expected, trace, reversed, open)).toEqual(
      expect.arrayContaining(['emitted_order_mismatch', 'durable_order_mismatch']));
    expect(() => host.assertCanStart()).toThrow(/audit_integrity_unverified/);
    await host.stop();
    const restarted = await prepareIp01Host(config, verifier);
    stops.push(restarted.stop);
    expect(restarted.status()).toMatchObject({
      state: 'readonly_pending_verification', reason: 'audit_integrity_unverified', bootGeneration: 1,
    });
  });
});

describe('Issue #7 cold-start guard hardening', () => {
  it('#7.1 freezes when a worker_threads.Worker is created during the cold-start window', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const server = await startIp01Host(env, async (config) => {
      const worker = new Worker(
        'import("node:worker_threads").then(({ parentPort }) => parentPort?.postMessage("egress-probe"));',
        { eval: true },
      );
      try {
        await new Promise<void>((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', () => resolve());
        });
      } finally {
        await worker.terminate();
      }
      return verifier(config);
    });
    await assertStartupFreeze(() => startIp01Host(env, verifier), server);
  });

  it('#7.1 allows unrelated concurrent workers outside startup scope and post-seal workers', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = startIp01Host(env, async (config) => {
      await gate;
      return verifier(config);
    });
    const unrelated = new Worker('', { eval: true });
    try {
      await new Promise<void>((resolve) => unrelated.once('exit', () => resolve()));
    } finally {
      await unrelated.terminate();
    }
    release();
    const server = await starting;
    stops.push(server.stop);
    expect(server.status()).toMatchObject({ state: 'ready', bootGeneration: 1 });

    // Post-seal worker must also work without affecting the ready host.
    const postSeal = new Worker('', { eval: true });
    try {
      await new Promise<void>((resolve) => postSeal.once('exit', () => resolve()));
    } finally {
      await postSeal.terminate();
    }
    expect(server.status()).toMatchObject({ state: 'ready', bootGeneration: 1 });
  });

  it.each(['LOCALHOST', 'LocalHost', ' LOCALHOST '])(
    '#7.2 allows valid case-variant loopback host %j without false-positive lockdown',
    async (candidateHost) => {
      const loopback = http.createServer((_req, res) => res.end('ok'));
      await new Promise<void>((resolve, reject) => {
        loopback.once('error', reject);
        loopback.listen(0, '127.0.0.1', resolve);
      });
      try {
        const address = loopback.address();
        if (!address || typeof address === 'string') {
          throw new Error('Expected OS-assigned loopback AddressInfo');
        }
        const loopbackPort = (address as AddressInfo).port;
        const { env, verifier, startIp01Host } = await startupFixture();

        const server = await startIp01Host(env, async (config) => {
          await new Promise<void>((resolve, reject) => {
            const req = http.request(
              {
                host: candidateHost,
                port: loopbackPort,
                agent: false,
                lookup(_host, options, done) {
                  if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }], 4);
                  else done(null, '127.0.0.1', 4);
                },
              },
              (res) => {
                res.resume();
                res.once('end', resolve);
              },
            );
            req.once('error', reject);
            req.end();
          });
          return verifier(config);
        });
        stops.push(server.stop);
        expect(server.status()).toMatchObject({ state: 'ready', bootGeneration: 1 });
        expect(server.audit.records().map(({ type }) => type)).toEqual(['host_start', 'refresh_suppressed']);
      } finally {
        await new Promise<void>((resolve) => {
          loopback.close(() => resolve());
          loopback.closeAllConnections();
        });
      }
    },
  );

  it.each(['LOCALHOST.evil.com', '127.0.0.1.evil.com', 'LOCALHOST@evil.com', 'example.com'])(
    '#7.2 still blocks non-loopback lookalike host %j during cold-start window',
    async (maliciousHost) => {
      const { env, verifier, startIp01Host } = await startupFixture();
      const server = await startIp01Host(env, async (config) => {
        const code = await new Promise<string | undefined>((resolve, reject) => {
          const req = http.request(
            {
              hostname: maliciousHost,
              port: Number(env.PLANE1_PORT),
              agent: false,
              lookup(_host, _options, done) {
                done(Object.assign(new Error('Synthetic offline DNS failure'), { code: 'ENOTFOUND' }), '', 4);
              },
            },
            () => reject(new Error('Offline probe unexpectedly connected')),
          );
          req.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
          req.end();
        });
        expect(code).toBe('ENOTFOUND');
        return verifier(config);
      });
      await assertStartupFreeze(() => startIp01Host(env, verifier), server);
    },
  );

  it('#7.1 freezes when a CommonJS worker_threads.Worker is created during the cold-start window', async () => {
    const { env, verifier, startIp01Host } = await startupFixture();
    const cjsWorkerThreads = requireBuiltin('node:worker_threads') as typeof import('node:worker_threads');
    const server = await startIp01Host(env, async (config) => {
      const worker = new cjsWorkerThreads.Worker('', { eval: true });
      try {
        await new Promise<void>((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', () => resolve());
        });
      } finally {
        await worker.terminate();
      }
      return verifier(config);
    });
    await assertStartupFreeze(() => startIp01Host(env, verifier), server);
  });

  it('#7.2 isLoopbackHost strictly normalizes case/whitespace while rejecting non-loopback hosts', async () => {
    const { isLoopbackHost } = await import('../scripts/start-host.ts');
    for (const allowed of ['127.0.0.1', 'localhost', 'LOCALHOST', 'LocalHost', ' LOCALHOST ', '[::1]', '::1', ' [::1] ']) {
      expect(isLoopbackHost(allowed)).toBe(true);
    }
    for (const denied of [
      'LOCALHOST.evil.com', '127.0.0.1.evil.com', 'LOCALHOST@evil.com', 'example.com',
      'localhost:19621', '0.0.0.0', '127.0.0.2', '', '   ', undefined,
    ]) {
      expect(isLoopbackHost(denied)).toBe(false);
    }
  });
});

describe('Issue #10 Parts 1 & 3 forward-compat & role-lock lifecycle boundary', () => {
  it('#10.1 reports process_binding_spawn_sync capability on Node 24 and diagnoses Node 25+ incompatibilities', async () => {
    const { probeSyncProcessObserverCapability } = await import('../scripts/start-host.ts');
    const current = probeSyncProcessObserverCapability();
    expect(current).toMatchObject({
      supported: true,
      mechanism: 'process_binding_spawn_sync',
      nodeVersion: process.version,
      reason: null,
    });

    const missingBinding = probeSyncProcessObserverCapability({ version: 'v25.0.0' });
    expect(missingBinding).toMatchObject({
      supported: false,
      mechanism: 'unavailable',
      nodeVersion: 'v25.0.0',
      reason: 'process_binding_missing',
    });

    const throwingBinding = probeSyncProcessObserverCapability({
      version: 'v25.1.0',
      binding: () => { throw new Error('No such module: spawn_sync'); },
    });
    expect(throwingBinding).toMatchObject({
      supported: false,
      mechanism: 'unavailable',
      nodeVersion: 'v25.1.0',
      reason: 'spawn_sync_binding_threw',
    });
    expect(throwingBinding.detail).toContain('No such module: spawn_sync');

    const frozenBinding = Object.freeze({ spawn: () => ({ status: 0 }) });
    const nonConfigurable = probeSyncProcessObserverCapability({
      version: 'v25.2.0',
      binding: () => frozenBinding,
    });
    expect(nonConfigurable).toMatchObject({
      supported: false,
      mechanism: 'unavailable',
      nodeVersion: 'v25.2.0',
      reason: 'spawn_sync_not_writable_or_configurable',
    });
  });

  it.each(['missing', 'throwing'] as const)(
    '#10.1 fails closed with diagnostic warning when process.binding(spawn_sync) is %s (simulated Node 25+)',
    async (mode) => {
      const { env, verifier, startIp01Host } = await startupFixture();
      const proc = process as NodeJS.Process & { binding?: (name: string) => unknown };
      const originalDescriptor = Object.getOwnPropertyDescriptor(proc, 'binding');
      const builtin = requireBuiltin('node:child_process') as typeof import('node:child_process');
      const originalApis = [builtin.spawnSync, builtin.execFileSync, builtin.execSync];
      const warnings: string[] = [];
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      });

      try {
        if (mode === 'missing') {
          Object.defineProperty(proc, 'binding', { value: undefined, configurable: true, writable: true });
        } else {
          Object.defineProperty(proc, 'binding', {
            value: (name: string) => {
              if (name === 'spawn_sync') throw new Error('Simulated Node 25+ removed binding: spawn_sync');
              return originalDescriptor?.value?.call(proc, name);
            },
            configurable: true,
            writable: true,
          });
        }

        const server = await startIp01Host(env, async (config) => {
          // Even a sync spawn invoked during the degraded window must never silently pass.
          expect(builtin.spawnSync(process.execPath, ['-e', '']).status).toBe(0);
          return verifier(config);
        });
        stops.push(server.stop);

        // Must fail closed deterministically (zero silent bypass).
        expect(server.status()).toMatchObject({
          state: 'readonly_pending_verification',
          reason: 'audit_integrity_unverified',
          bootGeneration: 1,
        });
        expect(server.audit.records()).toContainEqual(
          expect.objectContaining({ type: 'host_frozen', reason: 'reconciliation_failed' }),
        );
        // Must emit a clear diagnostic warning naming the exact compatibility reason.
        const expectedReason = mode === 'missing' ? 'process_binding_missing' : 'spawn_sync_binding_threw';
        expect(warnings.some((line) => line.includes(expectedReason))).toBe(true);
        // Defense-in-depth child_process wrapper must be cleanly restored after seal/close.
        expect([builtin.spawnSync, builtin.execFileSync, builtin.execSync]).toEqual(originalApis);
      } finally {
        warnSpy.mockRestore();
        if (originalDescriptor) {
          Object.defineProperty(proc, 'binding', originalDescriptor);
        }
      }
    },
  );

  it('#10.1 rolls back already-installed wrappers on partial-install failure and isolates per-wrapper restore errors', async () => {
    const { installChildProcessSyncFallback } = await import('../scripts/start-host.ts');

    // (a) Partial-install failure: spawnSync installs, execFileSync throws -> spawnSync MUST roll back!
    const origSpawn = vi.fn(() => ({ status: 0 }));
    const origExecFile = vi.fn(() => '');
    const origExec = vi.fn(() => '');
    const backingA: Record<string, unknown> = {
      spawnSync: origSpawn,
      execFileSync: origExecFile,
      execSync: origExec,
    };
    const proxyA = new Proxy(backingA, {
      defineProperty(target, prop, descriptor) {
        if (prop === 'execFileSync') throw new Error('Simulated mid-install defineProperty failure');
        return Reflect.defineProperty(target, prop, descriptor);
      },
    });
    const observedA: string[] = [];
    expect(installChildProcessSyncFallback(proxyA, (ch) => observedA.push(ch))).toBeUndefined();
    expect(backingA.spawnSync).toBe(origSpawn);
    expect(backingA.execFileSync).toBe(origExecFile);
    expect(backingA.execSync).toBe(origExec);

    // (b) Single throwing restore: execSync restore throws -> execFileSync and spawnSync MUST still restore!
    const backingB: Record<string, unknown> = {
      spawnSync: origSpawn,
      execFileSync: origExecFile,
      execSync: origExec,
    };
    let restoring = false;
    const proxyB = new Proxy(backingB, {
      defineProperty(target, prop, descriptor) {
        if (restoring && prop === 'execSync') throw new Error('Simulated restore failure on execSync');
        return Reflect.defineProperty(target, prop, descriptor);
      },
    });
    const observedB: string[] = [];
    const restoreB = installChildProcessSyncFallback(proxyB, (ch) => observedB.push(ch));
    expect(typeof restoreB).toBe('function');
    expect(backingB.spawnSync).not.toBe(origSpawn);
    expect(backingB.execFileSync).not.toBe(origExecFile);
    expect(backingB.execSync).not.toBe(origExec);
    (backingB.spawnSync as () => unknown)();
    expect(observedB).toEqual(['process-sync-fallback']);

    restoring = true;
    expect(() => restoreB!()).not.toThrow();
    expect(backingB.execFileSync).toBe(origExecFile);
    expect(backingB.spawnSync).toBe(origSpawn);
  });

  it('#10.1 rolls back partial startup observer setup and isolates throwing teardown/unsubscribe steps', async () => {
    const { observeIp01Startup } = await import('../scripts/start-host.ts');

    // (a) Partial-install failure inside observeIp01Startup: httpCreated.subscribe throws ->
    //     undici.unsubscribe, sync.unobserve, and processHook.disable MUST all run in reverse order.
    const rollbackLog: string[] = [];
    expect(() => observeIp01Startup({
      createHookImpl: (() => ({
        enable() { return this; },
        disable() { rollbackLog.push('processHook.disable'); return this; },
      })) as unknown as typeof import('node:async_hooks').createHook,
      observeSyncProcessesImpl: () => ({
        complete: true,
        unobserve: () => rollbackLog.push('sync.unobserve'),
      }),
      channelImpl: (name) => ({
        subscribe: () => {
          if (name === 'http.client.request.created') {
            throw new Error('Simulated diagnostics_channel subscribe failure');
          }
        },
        unsubscribe: () => rollbackLog.push(`unsubscribe:${name}`),
      }),
    })).toThrow(/Simulated diagnostics_channel subscribe failure/);
    expect(rollbackLog).toEqual([
      'unsubscribe:undici:request:create',
      'sync.unobserve',
      'processHook.disable',
    ]);

    // (b) Single throwing restore/unsubscribe during close(): throwing sync.unobserve and
    //     http.client.request.created unsubscribe MUST NOT abort remaining cleanups.
    const closeLog: string[] = [];
    const obs = observeIp01Startup({
      createHookImpl: (() => ({
        enable() { return this; },
        disable() { closeLog.push('processHook.disable'); return this; },
      })) as unknown as typeof import('node:async_hooks').createHook,
      observeSyncProcessesImpl: () => ({
        complete: true,
        unobserve: () => {
          closeLog.push('sync.unobserve');
          throw new Error('Simulated sync restore throw');
        },
      }),
      channelImpl: (name) => ({
        subscribe: () => {},
        unsubscribe: () => {
          closeLog.push(`unsubscribe:${name}`);
          if (name === 'http.client.request.created') {
            throw new Error('Simulated channel unsubscribe throw');
          }
        },
      }),
    });
    expect(() => obs.close()).not.toThrow();
    expect(closeLog).toEqual([
      'unsubscribe:http.client.request.start',
      'unsubscribe:http.client.request.created',
      'unsubscribe:undici:request:create',
      'sync.unobserve',
      'processHook.disable',
    ]);
  });

  it('#10.3 pins in-page reconnect role immutability on HttpCockpitAdapter even when lockedRole param is omitted', async () => {
    let serverRole: 'owner' | 'reviewer' = 'reviewer';
    const seenHeaders: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const { pathname } = new URL(String(input), 'http://127.0.0.1');
      if (pathname === health) return Response.json(summary);
      if (pathname === handshake) {
        seenHeaders.push(new Headers(init?.headers).get('x-opcorbit-disable-default-session') ?? '');
        return Response.json({
          ok: true, role: serverRole, canManage: serverRole === 'owner', ip01,
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    // Case A: reviewer -> owner mid-session escalation must fail closed even without explicit lockedRole argument.
    const reviewerAdapter = new HttpCockpitAdapter({ baseUrl: 'http://127.0.0.1', sessionToken: 'rev-tok', fetchImpl });
    expect((await reviewerAdapter.checkAccess({ ip01Expected: true })).kind).toBe('reviewer');
    serverRole = 'owner';
    const escalated = await reviewerAdapter.checkAccess({ ip01Expected: true, reconnect: true, sessionToken: '' });
    expect(escalated).toMatchObject({ kind: 'error', ip01: true });
    expect(seenHeaders.at(-1)).toBe('1');

    // Case B: owner -> reviewer mid-session drift must also fail closed within the same session.
    serverRole = 'owner';
    const ownerAdapter = new HttpCockpitAdapter({ baseUrl: 'http://127.0.0.1', sessionToken: 'own-tok', fetchImpl });
    expect((await ownerAdapter.checkAccess({ ip01Expected: true })).kind).toBe('owner');
    serverRole = 'reviewer';
    const drifted = await ownerAdapter.checkAccess({ ip01Expected: true, reconnect: true, sessionToken: 'rev-tok' });
    expect(drifted).toMatchObject({ kind: 'error', ip01: true });

    // Case C: full hard reload starts a brand-new adapter + cold-open handshake (reconnect: false) with clean server-verified role.
    serverRole = 'owner';
    const reloadedAdapter = new HttpCockpitAdapter({ baseUrl: 'http://127.0.0.1', sessionToken: 'own-tok', fetchImpl });
    expect((await reloadedAdapter.checkAccess({ ip01Expected: true, reconnect: false })).kind).toBe('owner');
  });

  it('#10.3 exposes explicit IP01_ROLE_LOCK_LIFECYCLE contract and pure evaluateIp01RoleLock helper in host-app', async () => {
    const { IP01_ROLE_LOCK_LIFECYCLE, evaluateIp01RoleLock } = await import('../src/host-app.tsx');

    expect(IP01_ROLE_LOCK_LIFECYCLE).toEqual({
      scope: 'in_memory_document_session',
      persistsAcrossHardReload: false,
      immutableAcrossInPageReconnects: true,
      storagePersistence: 'none',
    });

    // Fresh document mount (after full hard reload): latches initial verified role.
    expect(evaluateIp01RoleLock(null, 'reviewer')).toEqual({ ok: true, nextLockedRole: 'reviewer' });
    expect(evaluateIp01RoleLock(null, 'owner')).toEqual({ ok: true, nextLockedRole: 'owner' });
    // In-page reconnects with unchanged role succeed.
    expect(evaluateIp01RoleLock('reviewer', 'reviewer')).toEqual({ ok: true, nextLockedRole: 'reviewer' });
    expect(evaluateIp01RoleLock('owner', 'owner')).toEqual({ ok: true, nextLockedRole: 'owner' });
    // In-page reconnects with role change fail closed in both directions.
    expect(evaluateIp01RoleLock('reviewer', 'owner')).toEqual({
      ok: false, lockedRole: 'reviewer', observedRole: 'owner', reason: 'role_changed_during_session',
    });
    expect(evaluateIp01RoleLock('owner', 'reviewer')).toEqual({
      ok: false, lockedRole: 'owner', observedRole: 'reviewer', reason: 'role_changed_during_session',
    });

    // Pin that host-app never persists lockedRole in client-mutable Web Storage.
    const hostAppSource = fs.readFileSync(new URL('../src/host-app.tsx', import.meta.url), 'utf8');
    expect(hostAppSource).not.toMatch(/sessionStorage\.|localStorage\./);
  });

  it('PR #16 P1: preserves ordinary shell across reconnect, restores IP01 draft only for exact scope, and clears draft on revocation/role mismatch', async () => {
    const {
      shouldPreserveOrdinaryShellOnReconnect,
      resolveIp01ReconnectDraft,
    } = await import('../src/host-app.tsx');

    // Ordinary workspace stays mounted on offline->online reconnect unless IP01 is expected.
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'ordinary' }, false)).toBe(true);
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'ordinary' }, true)).toBe(false);
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'owner' }, false)).toBe(false);
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'reviewer' }, false)).toBe(false);
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'waiting', ip01: false }, false)).toBe(false);
    expect(shouldPreserveOrdinaryShellOnReconnect({ kind: 'error', ip01: false, message: 'err' }, false)).toBe(false);

    // IP01 in-memory draft restores ONLY when deploymentId, bootGeneration, role, actorId, projectId, botId, conversationId all match.
    const ownerScope = {
      deploymentId: 'preview-01',
      bootGeneration: 1,
      role: 'owner' as const,
      actorId: 'owner-1',
      projectId: 'proj-1',
      botId: 'bot_cos',
      conversationId: 'conv-1',
    };
    const snapshot = { scope: ownerScope, text: 'unsent ip01 owner draft' };
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope })).toBe('unsent ip01 owner draft');
    // Negative controls: any role/identity/scope change MUST return empty string (zero leakage).
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, role: 'reviewer' })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, deploymentId: 'preview-02' })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, bootGeneration: 2 })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, actorId: 'owner-2' })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, projectId: 'proj-2' })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, botId: 'bot_eng' })).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, { ...ownerScope, conversationId: 'conv-2' })).toBe('');
    expect(resolveIp01ReconnectDraft(null, ownerScope)).toBe('');
    expect(resolveIp01ReconnectDraft(snapshot, null)).toBe('');

    // Negative control on adapter: 401/403 revocation and lockedRole mismatch flag clearDraft: true,
    // whereas transient 503 does not wipe draft prematurely.
    const revoked = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: false }, { status: 401 }),
    });
    await expect(revoked.adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({
      kind: 'error', ip01: true, clearDraft: true,
    });

    const roleMismatch = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: true, role: 'owner', canManage: true, ip01 }),
    });
    await expect(roleMismatch.adapter.checkAccess({
      ip01Expected: true, reconnect: true, lockedRole: 'reviewer',
    })).resolves.toMatchObject({ kind: 'error', ip01: true, clearDraft: true });

    const transient503 = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: false }, { status: 503 }),
    });
    const transientResult = await transient503.adapter.checkAccess({ ip01Expected: true });
    expect(transientResult).toMatchObject({ kind: 'error', ip01: true });
    expect('clearDraft' in transientResult ? transientResult.clearDraft : undefined).toBeUndefined();
  });

  it('PR #16 R2 P1-1..P1-4: offline fail-closed helper, mandatory actorId binding, unconditional 401/403 wipe across all endpoints, and conversationId preservation on reconnect', async () => {
    const {
      shouldFailClosedOnOffline,
      shouldResetIp01DraftOnScopeChange,
      resolveIp01ReconnectDraft,
    } = await import('../src/host-app.tsx');

    // P1-1: IP01 must fail closed immediately on offline; ordinary mode stays mounted.
    expect(shouldFailClosedOnOffline(true)).toBe(true);
    expect(shouldFailClosedOnOffline(false)).toBe(false);

    // P1-2: actorId MUST be non-empty and verified; missing/null/empty actorId MUST NEVER restore draft!
    const validScope = {
      deploymentId: 'preview-01',
      bootGeneration: 1,
      role: 'owner' as const,
      actorId: 'owner-actor-1',
      projectId: 'proj-1',
      botId: 'bot_cos',
      conversationId: 'conv-A',
    };
    expect(resolveIp01ReconnectDraft({ scope: { ...validScope, actorId: null }, text: 'ghost' }, { ...validScope, actorId: null })).toBe('');
    expect(resolveIp01ReconnectDraft({ scope: { ...validScope, actorId: '' }, text: 'ghost' }, { ...validScope, actorId: '' })).toBe('');
    expect(resolveIp01ReconnectDraft({ scope: { ...validScope, actorId: '   ' }, text: 'ghost' }, { ...validScope, actorId: '   ' })).toBe('');
    expect(resolveIp01ReconnectDraft({ scope: validScope, text: 'valid' }, { ...validScope, actorId: 'owner-actor-2' })).toBe('');
    expect(resolveIp01ReconnectDraft({ scope: validScope, text: 'valid' }, { ...validScope })).toBe('valid');

    // P1-2: Bot/Conversation switch A -> B must reset draft snapshot so B -> A never resurrects ghost draft.
    expect(shouldResetIp01DraftOnScopeChange('scope-A', 'scope-B')).toBe(true);
    expect(shouldResetIp01DraftOnScopeChange('scope-A', 'scope-A')).toBe(false);
    expect(shouldResetIp01DraftOnScopeChange(null, 'scope-A')).toBe(false);

    // P1-2: checkIp01HostAccess returns verified actorId when verifyRole resolves with { role, actorId }.
    const { config, verifier, prepareIp01Host, checkIp01HostAccess } = await startupFixture();
    const host = await prepareIp01Host(config, verifier);
    stops.push(host.stop);
    const verifiedHandshake = await checkIp01HostAccess(
      host,
      false,
      async () => ({ role: 'owner', actorId: 'owner-verified-42' }),
    );
    expect(verifiedHandshake.status).toBe(200);
    expect(verifiedHandshake.body).toMatchObject({ role: 'owner', actorId: 'owner-verified-42' });

    // P1-3: Unconditional 401/403 clearDraft across health, empty-body handshake 403, status-events 403, and messages 403.
    for (const status of [401, 403] as const) {
      const healthFail = fixture({ [health]: new Response(null, { status }) });
      await expect(healthFail.adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({
        kind: 'error', ip01: true, clearDraft: true,
      });
    }
    const emptyHandshake403 = fixture({
      [health]: Response.json(summary),
      [handshake]: new Response(null, { status: 403 }),
    });
    await expect(emptyHandshake403.adapter.checkAccess({ ip01Expected: true })).resolves.toMatchObject({
      kind: 'error', ip01: true, clearDraft: true,
    });

    const statusEvents403 = fixture({
      [health]: Response.json(summary),
      [handshake]: Response.json({ ok: true, role: 'owner', canManage: true, actorId: 'owner-1', ip01 }),
      '/api/plane1/ip01/status-events': new Response(null, { status: 403 }),
    });
    const checkedOwner = await statusEvents403.adapter.checkAccess({ ip01Expected: true });
    expect(checkedOwner).toMatchObject({ kind: 'owner', actorId: 'owner-1' });
    let statusErr: unknown;
    try {
      await statusEvents403.adapter.watchIp01Status(new AbortController().signal, () => {});
    } catch (error) {
      statusErr = error;
    }
    expect((statusErr as { clearDraft?: boolean } | undefined)?.clearDraft).toBe(true);
    expect(statusEvents403.adapter.getState().lastRevocationReason).toBeTruthy();

    // P1-4: hydrateAll preserves active conversationId (historical conv-A) on reconnect instead of jumping to conv-B.
    const messageQueries: string[] = [];
    const fetchReconnect = vi.fn<typeof fetch>(async (input) => {
      const parsed = new URL(String(input), 'http://127.0.0.1');
      if (parsed.pathname === health) return Response.json(summary);
      if (parsed.pathname === handshake) {
        return Response.json({ ok: true, role: 'owner', canManage: true, actorId: 'owner-1', ip01 });
      }
      if (parsed.pathname === '/api/plane1/bots') {
        return Response.json({
          ok: true,
          bots: [{ id: 'bot_cos', name: 'CoS', slotIndex: 1, status: 'idle', unreadNeedsYouCount: 0 }],
          engines: [],
          defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
        });
      }
      if (parsed.pathname === '/api/plane1/worktrees') return Response.json({ ok: true, worktrees: [] });
      if (parsed.pathname === '/api/plane1/quota') {
        return Response.json({
          ok: true, buckets: [], singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
        });
      }
      if (parsed.pathname === '/api/plane1/decisions') return Response.json({ ok: true, decisions: [] });
      if (parsed.pathname.includes('/browser-ops/')) {
        return Response.json({
          ok: true,
          browserOps: {
            currentUrl: null, pageTitle: 'idle', status: 'idle', screenshotUrl: null,
            screenshotCapturedAt: null, actionTrace: [], pendingIrreversibleAction: null,
          },
        });
      }
      if (parsed.pathname === '/api/plane1/messages') {
        messageQueries.push(parsed.search);
        const convId = parsed.searchParams.get('conversationId') ?? 'conv-B';
        return Response.json({
          ok: true,
          botId: 'bot_cos',
          messages: [{ id: `msg-${convId}`, role: 'user', senderName: 'op', timestamp: new Date(0).toISOString(), content: `body-${convId}` }],
          sessions: [
            { id: 'conv-A', botId: 'bot_cos', title: 'Historical A', updatedAt: new Date(1000).toISOString(), status: 'idle' },
            { id: 'conv-B', botId: 'bot_cos', title: 'Latest B', updatedAt: new Date(2000).toISOString(), status: 'idle' },
          ],
          sourceScope: { projectId: 'proj-1', botId: 'bot_cos', conversationId: convId },
          sourceLinksByMessageId: [],
        });
      }
      throw new Error(`Unexpected request: ${parsed.pathname}`);
    });
    const convAdapter = new HttpCockpitAdapter({
      baseUrl: 'http://127.0.0.1', sessionToken: 'owner-tok', fetchImpl: fetchReconnect,
    });
    await convAdapter.checkAccess({ ip01Expected: true });
    await convAdapter.hydrateAll({ healthChecked: true });
    expect(convAdapter.getState().activeSourceScope?.conversationId).toBe('conv-B');
    await convAdapter.onSelectSession('conv-A');
    expect(convAdapter.getState().activeSourceScope?.conversationId).toBe('conv-A');

    // Simulate reconnect hydration: MUST request conversationId=conv-A and stay on conv-A!
    await convAdapter.checkAccess({ ip01Expected: true, reconnect: true });
    await convAdapter.hydrateAll({ healthChecked: true });
    expect(messageQueries.at(-1)).toContain('conversationId=conv-A');
    expect(convAdapter.getState().activeSourceScope?.conversationId).toBe('conv-A');
  });

  it('PR #16 R3 Fix 1 (no-PG): cold-cache empty TMPDIR/XDG_CACHE_HOME tsx startup loads runtime modules without false host_frozen while still freezing Worker injection', async () => {
    const { env } = await startupFixture();
    const coldTmp = fs.mkdtempSync(path.join(process.cwd(), '.web01-cold-tmp-'));
    const coldXdg = fs.mkdtempSync(path.join(process.cwd(), '.web01-cold-xdg-'));
    startupRoots.push(coldTmp, coldXdg);
    const workerRoot = fs.mkdtempSync(path.join(process.cwd(), '.web01-cold-worker-'));
    startupRoots.push(workerRoot);

    // 1) Authenticated cold-cache load with mock verifier: even if PG app tables are unreachable later,
    // preloading pools.ts + server.ts MUST happen BEFORE observeIp01Startup() so cold tsx/esbuild
    // compilation NEVER records host_frozen or loads plane1-automation-daemon.
    const cleanEntry = `
      import assert from 'node:assert/strict';
      import { startIp01Host } from './scripts/start-host.ts';
      const loaded = new Set();
      const origLoad = process.getActiveResourcesInfo;
      const env = {
        ...process.env,
        PLANE1_SESSION_TOKEN: 'synthetic-cold-cache-token-1234567890',
        IP01_TENANT_ID: 'cold-tenant',
        IP01_PROJECT_ID: 'cold-project',
        IP01_OWNER_ACTOR_ID: 'cold-owner',
      };
      let caughtError = null;
      let runtime = null;
      try {
        runtime = await startIp01Host(env, async ({ identity }) => {
          const { pgIdentity, ...node } = identity;
          return { evidence: { pgIdentity, nodes: [node] }, release: async () => {} };
        });
      } catch (error) {
        caughtError = error;
      }
      if (runtime) {
        const records = runtime.audit.records();
        await runtime.stop();
        assert.equal(records.some((r) => r.type === 'host_frozen'), false, 'Cold tsx cache must NOT falsely freeze host');
      } else {
        // Without a live PG server, pool.query fails AFTER clean preloading; verify audit log has ZERO host_frozen!
        const fs = await import('node:fs');
        const path = await import('node:path');
        const auditPath = path.join(env.IP01_ROOT, 'ip01-host-audit.jsonl');
        const freezePath = path.join(env.IP01_ROOT, 'ip01-audit-frozen');
        assert.equal(fs.existsSync(freezePath), false, 'Cold tsx cache must NOT create durable freeze marker');
        const lines = fs.existsSync(auditPath)
          ? fs.readFileSync(auditPath, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l))
          : [];
        assert.equal(lines.some((r) => r.type === 'host_frozen'), false, 'Cold tsx cache must NOT write host_frozen');
        assert.ok(caughtError, 'Expected PG connection error without live DB');
      }
    `;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', cleanEntry], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, ...env, TMPDIR: coldTmp, XDG_CACHE_HOME: coldXdg },
    });

    // 2) Negative control under brand-new empty TMPDIR: injecting a real Worker during startup MUST STILL freeze!
    const coldTmpNeg = fs.mkdtempSync(path.join(process.cwd(), '.web01-cold-tmp-neg-'));
    const coldXdgNeg = fs.mkdtempSync(path.join(process.cwd(), '.web01-cold-xdg-neg-'));
    startupRoots.push(coldTmpNeg, coldXdgNeg);
    const workerEntry = `
      import assert from 'node:assert/strict';
      import { Worker } from 'node:worker_threads';
      import { startIp01Host } from './scripts/start-host.ts';
      const runtime = await startIp01Host(process.env, async ({ identity }) => {
        const w = new Worker('import { parentPort } from "node:worker_threads"; parentPort?.postMessage("x");', { eval: true });
        await new Promise((resolve) => w.once('exit', resolve));
        const { pgIdentity, ...node } = identity;
        return { evidence: { pgIdentity, nodes: [node] }, release: async () => {} };
      });
      try {
        assert.equal(runtime.status().state, 'readonly_pending_verification');
        assert.equal(runtime.status().reason, 'audit_integrity_unverified');
        assert.equal(runtime.audit.records().some((r) => r.type === 'host_frozen' && r.reason === 'reconciliation_failed'), true);
      } finally {
        await runtime.stop();
      }
      // Restart on same IP01_ROOT must remain durably frozen and return HTTP 423!
      const restarted = await startIp01Host(process.env, async ({ identity }) => {
        const { pgIdentity, ...node } = identity;
        return { evidence: { pgIdentity, nodes: [node] }, release: async () => {} };
      });
      try {
        assert.equal(restarted.status().state, 'readonly_pending_verification');
        assert.equal(restarted.status().reason, 'audit_integrity_unverified');
        const res = await fetch(restarted.url + '/api/plane1/ip01/handshake', { headers: { connection: 'close' } });
        assert.equal(res.status, 423);
      } finally {
        await restarted.stop();
      }
    `;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerEntry], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, ...env, IP01_ROOT: workerRoot, TMPDIR: coldTmpNeg, XDG_CACHE_HOME: coldXdgNeg },
    });
  }, 90_000);

  it('PR #16 R3 Fix 2 (P1-3): stale in-flight ip01/view 401/403 while reconnect health is in flight unconditionally wipes draft across consecutive reconnects', async () => {
    const { resolveIp01ReconnectDraft } = await import('../src/host-app.tsx');
    for (const staleStatus of [401, 403] as const) {
      const staleView = deferredResponse();
      const reconnectHealth = deferredResponse();
      let healthCount = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const parsed = new URL(String(input), 'http://127.0.0.1');
        if (parsed.pathname === health) {
          healthCount += 1;
          if (healthCount === 2) return reconnectHealth.promise;
          return Response.json(summary);
        }
        if (parsed.pathname === handshake) {
          return Response.json({ ok: true, role: 'owner', canManage: true, actorId: 'owner-1', ip01 });
        }
        if (parsed.pathname === '/api/plane1/ip01/view') {
          return staleView.promise;
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      const adapter = new HttpCockpitAdapter({
        baseUrl: 'http://127.0.0.1',
        sessionToken: 'owner-tok',
        fetchImpl,
      });
      const revokedEpochs: number[] = [];
      const unsubscribe = adapter.subscribeDraftRevocation((epoch) => revokedEpochs.push(epoch));
      try {
        // Initial handshake (generation 1)
        expect(await adapter.checkAccess({ ip01Expected: true })).toMatchObject({ kind: 'owner', actorId: 'owner-1' });
        const scope = {
          deploymentId: ip01.deploymentId,
          bootGeneration: ip01.bootGeneration,
          role: 'owner' as const,
          actorId: 'owner-1',
          projectId: 'proj-1',
          botId: 'bot_cos',
          conversationId: 'conv-A',
        };
        const savedSnapshot = { scope, text: 'secret unsent draft', revocationEpoch: adapter.getDraftRevocationEpoch() };

        // Start in-flight ip01/view on generation 1
        const viewPromise = adapter.recordIp01View('diff').catch(() => {});

        // Start reconnect #1 (generation 2) with health held in flight
        const reconnect1Promise = adapter.checkAccess({ ip01Expected: true, reconnect: true });
        await vi.waitFor(() => expect(healthCount).toBe(2));

        // Now older in-flight ip01/view (generation 1) returns 401 ACCESS_LOST / 403 while health is still in flight!
        staleView.resolve(Response.json({ ok: false, code: 'ACCESS_LOST' }, { status: staleStatus }));
        await viewPromise;

        // MUST immediately bump draftRevocationEpoch and fire synchronous listener even though generation was superseded!
        expect(revokedEpochs.length).toBeGreaterThanOrEqual(1);
        expect(adapter.getDraftRevocationEpoch()).toBeGreaterThan(savedSnapshot.revocationEpoch);
        expect(resolveIp01ReconnectDraft(savedSnapshot, scope, adapter.getDraftRevocationEpoch())).toBe('');

        // Complete reconnect #1 AND reconnect #2 — pre-revocation draft MUST NEVER be restored!
        reconnectHealth.resolve(Response.json(summary));
        expect(await reconnect1Promise).toMatchObject({ kind: 'owner', actorId: 'owner-1' });
        expect(resolveIp01ReconnectDraft(savedSnapshot, scope, adapter.getDraftRevocationEpoch())).toBe('');

        expect(await adapter.checkAccess({ ip01Expected: true, reconnect: true })).toMatchObject({ kind: 'owner', actorId: 'owner-1' });
        expect(resolveIp01ReconnectDraft(savedSnapshot, scope, adapter.getDraftRevocationEpoch())).toBe('');
      } finally {
        unsubscribe();
      }
    }
  });

  it('PR #16 R3 Fix 3 (P2): messages 403 and decisions 401 during hydrateAll reject immediately with clearDraft and set lastRevocationReason instead of hanging', async () => {
    for (const [faultPath, faultStatus] of [
      ['/api/plane1/messages', 403],
      ['/api/plane1/decisions', 401],
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const parsed = new URL(String(input), 'http://127.0.0.1');
        if (parsed.pathname === health) return Response.json(summary);
        if (parsed.pathname === handshake) {
          return Response.json({ ok: true, role: 'owner', canManage: true, actorId: 'owner-1', ip01 });
        }
        if (parsed.pathname === faultPath) {
          return Response.json({ ok: false, code: 'ACCESS_LOST' }, { status: faultStatus });
        }
        if (parsed.pathname === '/api/plane1/bots') {
          return Response.json({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', slotIndex: 1, status: 'idle', unreadNeedsYouCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          });
        }
        if (parsed.pathname === '/api/plane1/worktrees') return Response.json({ ok: true, worktrees: [] });
        if (parsed.pathname === '/api/plane1/quota') {
          return Response.json({
            ok: true, buckets: [], singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
          });
        }
        if (parsed.pathname === '/api/plane1/decisions') return Response.json({ ok: true, decisions: [] });
        if (parsed.pathname.includes('/browser-ops/')) {
          return Response.json({
            ok: true,
            browserOps: {
              currentUrl: null, pageTitle: 'idle', status: 'idle', screenshotUrl: null,
              screenshotCapturedAt: null, actionTrace: [], pendingIrreversibleAction: null,
            },
          });
        }
        if (parsed.pathname === '/api/plane1/messages') {
          return Response.json({
            ok: true, botId: 'bot_cos', messages: [], sessions: [],
            sourceScope: { projectId: 'proj-1', botId: 'bot_cos', conversationId: 'conv-1' },
            sourceLinksByMessageId: [],
          });
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      const adapter = new HttpCockpitAdapter({
        baseUrl: 'http://127.0.0.1',
        sessionToken: 'owner-tok',
        fetchImpl,
      });
      await adapter.checkAccess({ ip01Expected: true });
      const epochBefore = adapter.getDraftRevocationEpoch();
      let caught: unknown = null;
      try {
        await adapter.hydrateAll({ healthChecked: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { clearDraft?: boolean }).clearDraft).toBe(true);
      expect(adapter.getDraftRevocationEpoch()).toBeGreaterThan(epochBefore);
      expect(adapter.getState().lastRevocationReason).toBeTruthy();
    }
  });

  it('PR #16 R4 Slow-Body P2: messages 403 and decisions 401 with 3050ms-stalled body fail closed in < 500ms without awaiting body', async () => {
    for (const [faultPath, faultStatus] of [
      ['/api/plane1/messages', 403],
      ['/api/plane1/decisions', 401],
    ] as const) {
      let bodyCanceled = false;
      let slowTimer: ReturnType<typeof setTimeout> | undefined;
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const parsed = new URL(String(input), 'http://127.0.0.1');
        if (parsed.pathname === health) return Response.json(summary);
        if (parsed.pathname === handshake) {
          return Response.json({ ok: true, role: 'owner', canManage: true, actorId: 'owner-1', ip01 });
        }
        if (parsed.pathname === faultPath) {
          const stalledStream = new ReadableStream<Uint8Array>({
            start(controller) {
              slowTimer = setTimeout(() => {
                try {
                  controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: false, code: 'ACCESS_LOST' })));
                  controller.close();
                } catch {
                  // Stream already canceled on header revocation.
                }
              }, 3050);
            },
            cancel() {
              bodyCanceled = true;
              if (slowTimer) clearTimeout(slowTimer);
            },
          });
          return new Response(stalledStream, {
            status: faultStatus,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (parsed.pathname === '/api/plane1/bots') {
          return Response.json({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', slotIndex: 1, status: 'idle', unreadNeedsYouCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          });
        }
        if (parsed.pathname === '/api/plane1/worktrees') return Response.json({ ok: true, worktrees: [] });
        if (parsed.pathname === '/api/plane1/quota') {
          return Response.json({
            ok: true, buckets: [], singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
          });
        }
        if (parsed.pathname === '/api/plane1/decisions') return Response.json({ ok: true, decisions: [] });
        if (parsed.pathname.includes('/browser-ops/')) {
          return Response.json({
            ok: true,
            browserOps: {
              currentUrl: null, pageTitle: 'idle', status: 'idle', screenshotUrl: null,
              screenshotCapturedAt: null, actionTrace: [], pendingIrreversibleAction: null,
            },
          });
        }
        if (parsed.pathname === '/api/plane1/messages') {
          return Response.json({
            ok: true, botId: 'bot_cos', messages: [], sessions: [],
            sourceScope: { projectId: 'proj-1', botId: 'bot_cos', conversationId: 'conv-1' },
            sourceLinksByMessageId: [],
          });
        }
        throw new Error(`Unexpected path: ${parsed.pathname}`);
      });

      const adapter = new HttpCockpitAdapter({
        baseUrl: 'http://127.0.0.1',
        sessionToken: 'owner-tok',
        fetchImpl,
      });
      await adapter.checkAccess({ ip01Expected: true });
      const epochBefore = adapter.getDraftRevocationEpoch();
      const startedAt = Date.now();
      let caught: unknown = null;
      try {
        await adapter.hydrateAll({ healthChecked: true });
      } catch (error) {
        caught = error;
      } finally {
        if (slowTimer) clearTimeout(slowTimer);
      }
      const elapsedMs = Date.now() - startedAt;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { clearDraft?: boolean }).clearDraft).toBe(true);
      expect(elapsedMs).toBeLessThan(500);
      expect(bodyCanceled).toBe(true);
      expect(adapter.getDraftRevocationEpoch()).toBeGreaterThan(epochBefore);
      expect(adapter.getState().lastRevocationReason).toBeTruthy();
    }
  });
});
