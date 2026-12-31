/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Ip01AuditEvent } from '../src/ip01-host-audit.ts';
import type { Ip01Config, Ip01PgEvidence } from '../src/ip01-isolation.ts';

const roots: string[] = [];
const releases: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const release of releases.splice(0).reverse()) await release();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function environment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.ip01-test-'));
  roots.push(root);
  return {
    IP01_ROOT: root,
    IP01_PG: '123456789:ip01_test',
    IP01_PG_URL: 'postgresql://127.0.0.1/ip01_test',
    IP01_NODE: 'node-1',
    IP01_DEPLOYMENT_ID: 'preview-01',
    PLANE1_PORT: '4310',
    PLANE1_RUNTIME_URL: 'http://127.0.0.1:4310',
    ...overrides,
  };
}

async function api() {
  return import('../src/ip01-isolation.ts');
}

function pgEvidence({ identity }: Ip01Config): Ip01PgEvidence {
  const { pgIdentity, ...node } = identity;
  return { pgIdentity, nodes: [node] };
}

async function boot(env: NodeJS.ProcessEnv, evidence?: Ip01PgEvidence) {
  const { readIp01Config, prepareIp01Host } = await api();
  const config = readIp01Config(env, 'test-host');
  const release = vi.fn(async () => {});
  const verify = vi.fn(async () => ({
    evidence: evidence ?? pgEvidence(config),
    release,
  }));
  const host = await prepareIp01Host(config, verify);
  releases.push(() => host.stop());
  return { host, verify, release };
}

describe('IP01 Step 01 host isolation', () => {
  it('locks the offline channel before construction and records cold start with zero client calls', async () => {
    const { host } = await boot(environment());
    expect(host.status()).toMatchObject({ state: 'ready', bootGeneration: 1, channels: ['offline-stub'] });
    const construct = vi.fn(({ channels }) => {
      expect(Object.isFrozen(channels)).toBe(true);
      expect(channels).toEqual(['offline-stub']);
      return 'constructed';
    });
    expect(host.construct(construct)).toBe('constructed');
    expect(construct).toHaveBeenCalledOnce();
    expect(() => host.assertChannel(undefined)).toThrow();
    for (const name of ['agy', 'codex', 'grok', 'byok', 'n1x_vllm']) {
      expect(() => host.assertChannel(name)).toThrow();
    }
    expect(host.assertChannel('offline-stub')).toBe('offline-stub');
    const records = host.audit.records();
    expect(records.every((record) => record.mode === 'byos_internal_self_use'
      && record.retryInterceptionSupported === false
      && record.externalCustomerDeliveryBlocked === true && record.attemptId)).toBe(true);
    expect(records.filter((record) => record.type === 'call_observed')).toHaveLength(0);
    expect(records.find((record) => record.type === 'host_start')?.notice).toBe(
      '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
    );
  });

  it('captures deliberately extra mock calls at the observer and freezes subsequent actions', async () => {
    const { host } = await boot(environment());
    const group = host.beginGroup({
      attemptId: 'execute-1', expectedCalls: [{ channel: 'offline-stub', callId: 'one' }], expectedRejections: [],
    });
    group.observer.observeCall({ channel: 'offline-stub', callId: 'one' });
    expect(() => group.observer.observeCall({ channel: 'offline-stub', callId: 'extra' })).toThrow(/unexpected_call/);
    expect(host.audit.records().filter((record) => record.type === 'call_observed')).toHaveLength(2);
    expect(host.audit.report('execute-1')).toMatchObject({ integrity: 'failed' });
    expect(() => host.assertCanStart()).toThrow();
    await host.stop();
  });

  it('distinguishes observed zero from no observation record', async () => {
    const { host } = await boot(environment());
    expect(host.audit.report('unknown')).toMatchObject({ observedCalls: null, integrity: 'unrecorded' });
    const group = host.beginGroup({ attemptId: 'zero', expectedCalls: [], expectedRejections: [] });
    expect(host.audit.report('zero')).toMatchObject({ observedCalls: null, integrity: 'pending' });
    group.observer.close();
    expect(group.finish()).toMatchObject({ observedCalls: 0, integrity: 'verified' });
  });

  it('never treats a missing observation seal as an observed zero', async () => {
    const { host } = await boot(environment());
    const group = host.beginGroup({ attemptId: 'unattached', expectedCalls: [], expectedRejections: [] });
    expect(() => group.finish()).toThrow(/observer_unavailable/);
    expect(host.audit.report('unattached')).toMatchObject({ observedCalls: null, integrity: 'failed' });
    expect(() => host.assertCanStart()).toThrow();
  });

  it('detects complete rejection-group omission and keeps the freeze through restart', async () => {
    const env = environment();
    const { host } = await boot(env);
    const group = host.beginGroup({
      attemptId: 'denied-1', expectedCalls: [], expectedRejections: ['guard-1', 'guard-2'],
    });
    group.observer.close();
    expect(() => group.finish()).toThrow(/missing_rejection/);
    expect(host.audit.report('denied-1')).toMatchObject({ integrity: 'failed', observedCalls: 0 });
    expect(() => host.assertCanStart()).toThrow();
    await host.stop();
    const reopened = await boot(env);
    expect(reopened.host.status()).toMatchObject({ state: 'readonly_pending_verification' });
    expect(reopened.host.audit.report('denied-1')).toMatchObject({ integrity: 'failed' });
  });

  it('freezes on observer invalidation and preserves readback', async () => {
    const { host } = await boot(environment());
    const group = host.beginGroup({ attemptId: 'lost', expectedCalls: [], expectedRejections: [] });
    expect(() => group.observer.invalidate()).toThrow(/observer_unavailable/);
    expect(host.audit.report('lost')).toMatchObject({ integrity: 'failed', observedCalls: null });
    expect(() => host.assertCanStart()).toThrow();
  });

  it('writes all declared rejection records and verifies a complete group', async () => {
    const { host } = await boot(environment());
    const group = host.beginGroup({ attemptId: 'denied-all', expectedCalls: [], expectedRejections: ['one', 'two'] });
    group.recorder.recordRejection('one');
    group.recorder.recordRejection('two');
    group.observer.close();
    expect(group.finish()).toMatchObject({ integrity: 'verified', observedCalls: 0, recordedRejections: ['one', 'two'] });
  });

  it('freezes on an audit write failure and exposes the prior evidence after recovery', async () => {
    const env = environment();
    const { host } = await boot(env);
    const group = host.beginGroup({ attemptId: 'write-failed', expectedCalls: [], expectedRejections: ['denied'] });
    const failure = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw new Error('simulated EIO'); });
    expect(() => group.recorder.recordRejection('denied')).toThrow();
    failure.mockRestore();
    expect(() => host.assertCanStart()).toThrow();
    expect(host.audit.report('write-failed')).toMatchObject({ integrity: 'failed' });
    await host.stop();
    const reopened = await boot(env);
    expect(reopened.host.status().state).toBe('readonly_pending_verification');
  });

  it('refuses to construct without the dedicated audit file', async () => {
    const env = environment();
    const { IP01_AUDIT_FILE } = await import('../src/ip01-host-audit.ts');
    fs.mkdirSync(path.join(env.IP01_ROOT!, IP01_AUDIT_FILE));
    await expect(boot(env)).rejects.toThrow(/audit/i);
  });

  it('keeps the intact audit prefix available for verification after a torn write', async () => {
    const env = environment();
    const { host } = await boot(env);
    const { IP01_AUDIT_FILE } = await import('../src/ip01-host-audit.ts');
    const group = host.beginGroup({ attemptId: 'torn', expectedCalls: [], expectedRejections: ['denied'] });
    fs.appendFileSync(path.join(env.IP01_ROOT!, IP01_AUDIT_FILE), '{"partial"');
    group.observer.close();
    expect(() => group.finish()).toThrow(/audit_read_failed/);
    expect(host.audit.inspect()).toMatchObject({
      complete: false,
      records: [{ type: 'host_start' }, { type: 'group_open', attemptId: 'torn' }],
    });
    expect(() => host.assertCanStart()).toThrow();
    await host.stop();
  });

  it('keeps an established deployment read-only when its previous boot evidence is missing', async () => {
    const env = environment();
    const first = await boot(env);
    const { IP01_AUDIT_FILE } = await import('../src/ip01-host-audit.ts');
    await first.host.stop();
    fs.truncateSync(path.join(env.IP01_ROOT!, IP01_AUDIT_FILE), 0);
    const reopened = await boot(env);
    expect(reopened.host.status()).toMatchObject({
      state: 'readonly_pending_verification', reason: 'audit_integrity_unverified', bootGeneration: 1,
    });
  });

  it('keeps a same-path deployment substitution read-only and increments the original generation on restart', async () => {
    const env = environment();
    const first = await boot(env);
    expect(first.host.status().bootGeneration).toBe(1);
    await first.host.stop();
    const mismatched = await boot({ ...env, IP01_DEPLOYMENT_ID: 'substituted' });
    expect(mismatched.host.status()).toMatchObject({
      state: 'readonly_pending_verification', reason: 'deployment_identity_mismatch', bootGeneration: 1,
    });
    expect(() => mismatched.host.assertCanStart()).toThrow();
    expect(mismatched.host.construct(vi.fn())).toBeUndefined();
    await mismatched.host.stop();
    const original = await boot(env);
    expect(original.host.status()).toMatchObject({ state: 'ready', bootGeneration: 2 });
  });

  it('rejects wrong DB, an empty node table and a concurrent second host', async () => {
    const env = environment();
    const wrong = await boot(env, { pgIdentity: '999:other', nodes: [] });
    expect(wrong.host.status()).toMatchObject({ reason: 'wrong_pg_identity', state: 'readonly_pending_verification' });
    await wrong.host.stop();
    const empty = await boot(env, { pgIdentity: env.IP01_PG!, nodes: [] });
    expect(empty.host.status()).toMatchObject({ reason: 'node_identity_unverified', state: 'readonly_pending_verification' });
    await empty.host.stop();
    const first = await boot(env);
    expect(first.host.status().bootGeneration).toBe(1);
    const second = await boot(env);
    expect(second.verify).not.toHaveBeenCalled();
    expect(second.host.status()).toMatchObject({ reason: 'second_host', state: 'readonly_pending_verification' });
    expect(() => second.host.assertCanStart()).toThrow();
  });

  it('rejects temporary roots, mismatched ports and non-preview channels', async () => {
    const { readIp01Config } = await api();
    expect(() => readIp01Config(environment({ IP01_ROOT: '/tmp' }))).toThrow(/IP01_ROOT/);
    expect(() => readIp01Config(environment({ PLANE1_PORT: '4311' }))).toThrow(/PLANE1_RUNTIME_URL/);
    expect(() => readIp01Config(environment({ IP01_CHANNELS: 'offline-stub,agy' }))).toThrow(/IP01_CHANNELS/);
  });

  it('blocks a different physical host and freezes new work on loss of the PostgreSQL lease', async () => {
    const { readIp01Config, prepareIp01Host } = await api();
    const env = environment();
    const config = readIp01Config(env, 'test-host');
    const wrongHost = await prepareIp01Host(config, async () => ({
      evidence: pgEvidence(readIp01Config(env, 'other-host')),
      release: async () => {},
    }));
    releases.push(() => wrongHost.stop());
    expect(wrongHost.status()).toMatchObject({ reason: 'node_identity_unverified', state: 'readonly_pending_verification' });
    await wrongHost.stop();

    let loseLease!: () => void;
    const host = await prepareIp01Host(config, async () => ({
      evidence: pgEvidence(config),
      onLost(callback) { loseLease = callback; },
      release: async () => {},
    }));
    releases.push(() => host.stop());
    expect(host.status().state).toBe('ready');
    loseLease();
    expect(host.status()).toMatchObject({ reason: 'pg_unavailable', state: 'readonly_pending_verification' });
    expect(() => host.assertCanStart()).toThrow(/pg_unavailable/);
  });

  it('audits a live role check and reconciles the prelisted events with emitted and disk evidence', async () => {
    const env = environment();
    const { host } = await boot(env);
    const { checkIp01HostAccess } = await api();
    const { IP01_AUDIT_FILE, reconcileIp01HostAudit, IP01_INTERNAL_NOTICE } =
      await import('../src/ip01-host-audit.ts');
    const emitted: Ip01AuditEvent[] = [];
    const stopObserving = host.audit.observeEvents((record) => emitted.push(record));
    const { status, body } = await checkIp01HostAccess(host, true, async () => 'reviewer');
    stopObserving();
    expect({ status, body }).toMatchObject({ status: 200, body: { role: 'reviewer', canManage: false } });
    const { attemptId } = body;
    const raw = fs.readFileSync(path.join(env.IP01_ROOT!, IP01_AUDIT_FILE), 'utf8');
    const records: Ip01AuditEvent[] = raw.trimEnd().split('\n').map((line) => JSON.parse(line));
    const durable = { complete: raw.endsWith('\n'), records: records.slice(1) };
    expect(reconcileIp01HostAudit(
      [{ attemptId, calls: [], events: ['reconnect_checked', 'role_verified'] }],
      [{ attemptId, complete: true, calls: [] }], emitted, durable,
    )).toEqual([]);
    expect(emitted).toEqual([
      expect.objectContaining({ type: 'reconnect_checked', attemptId, bootGeneration: 1, notice: IP01_INTERNAL_NOTICE }),
      expect.objectContaining({ type: 'role_verified', role: 'reviewer', attemptId, bootGeneration: 1, notice: IP01_INTERNAL_NOTICE }),
    ]);
  });

  it.each(['write', 'observer'])('freezes a real handshake on %s failure and keeps readback and stop available', async (fault) => {
    const env = environment();
    const { host } = await boot(env);
    const { checkIp01HostAccess } = await api();
    const unplug = host.audit.observeEvents((event) => {
      if (event.type !== 'role_verified') return;
      if (fault === 'observer') throw new Error('synthetic observer fault');
      vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw new Error('synthetic audit EIO'); });
    });
    const attempt = await checkIp01HostAccess(host, false, async () => 'owner');
    unplug();
    vi.restoreAllMocks();
    expect(attempt).toMatchObject({ status: 423, body: { ip01: { state: 'readonly_pending_verification',
      reason: 'audit_integrity_unverified' } } });
    expect(() => host.assertCanStart()).toThrow(/audit_integrity_unverified/);
    const records = host.audit.records().filter((record) => record.attemptId === attempt.body.attemptId);
    expect(records.map(({ type }) => type)).toEqual(['cold_open_handshake', 'host_frozen', 'readonly_entered']);
    expect(records[1]).toMatchObject({ reason: fault === 'write' ? 'audit_write_failed' : 'observer_unavailable' });
    await host.stop();
    expect((await boot(env)).host.status()).toMatchObject({ state: 'readonly_pending_verification',
      reason: 'audit_integrity_unverified' });
  });

  it('releases the independent stop path and persists the freeze if the stop audit cannot be written', async () => {
    const env = environment();
    const { host, release } = await boot(env);
    const failure = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw new Error('synthetic stop EIO'); });
    await expect(host.stop()).rejects.toThrow(/audit_write_failed/);
    failure.mockRestore();
    expect(release).toHaveBeenCalledOnce();
    expect((await boot(env)).host.status()).toMatchObject({ state: 'readonly_pending_verification',
      reason: 'audit_integrity_unverified' });
  });

  it('P1-04 stays frozen after simultaneous EIO on stop, freeze marker and freeze journal', async () => {
    const env = environment();
    const { host, release } = await boot(env);
    const fail = () => { throw Object.assign(new Error('synthetic EIO'), { code: 'EIO' }); };
    const journal = vi.spyOn(fs, 'writeSync').mockImplementation(fail);
    const marker = vi.spyOn(fs, 'writeFileSync').mockImplementation(fail);
    await expect(host.stop()).rejects.toThrow(/audit_write_failed/);
    expect(journal).toHaveBeenCalledTimes(2);
    expect(marker).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    expect(release).toHaveBeenCalledOnce();
    expect(host.audit.records().map(({ type }) => type)).toEqual(['host_start']);
    expect(fs.existsSync(path.join(env.IP01_ROOT!, 'ip01-audit-frozen'))).toBe(false);
    expect((await boot(env)).host.status()).toMatchObject({ state: 'readonly_pending_verification',
      reason: 'audit_integrity_unverified', bootGeneration: 1 });
  });

  it('P1-06 rejects manifest rollback and never issues a duplicate ready generation', async () => {
    const env = environment();
    const first = (await boot(env)).host;
    const manifest = path.join(env.IP01_ROOT!, 'ip01-deployment.json');
    const backup = fs.readFileSync(manifest);
    await first.stop();
    const second = (await boot(env)).host;
    expect(second.status()).toMatchObject({ state: 'ready', bootGeneration: 2 });
    await second.stop();
    fs.writeFileSync(manifest, backup);
    const rolledBack = (await boot(env)).host;
    expect(rolledBack.status().state).toBe('readonly_pending_verification');
    expect(rolledBack.audit.records().flatMap((record) =>
      record.type === 'host_start' && record.state === 'ready' ? [record.bootGeneration] : [])).toEqual([1, 2]);
  });

  it.each([170009, 190000])('P1-06 rejects PostgreSQL major mismatches before taking a lease (%i)', async (pgVersion) => {
    const env = environment();
    const { readIp01Config, prepareIp01Host } = await api();
    const query = vi.fn(async () => ({ rows: [{ pgIdentity: env.IP01_PG, serverVersionNum: pgVersion }] }));
    vi.doMock('pg', () => ({ Client: class {
      connect = vi.fn(async () => {});
      end = vi.fn(async () => {});
      on = vi.fn();
      query = query;
    } }));
    try {
      const host = await prepareIp01Host(readIp01Config(env));
      releases.push(() => host.stop());
      expect(host.status()).toMatchObject({ state: 'readonly_pending_verification', reason: 'wrong_pg_identity' });
      expect(query).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('pg');
    }
  });

  it('P1-06 rejects a persistent root located under a canonicalized custom TMPDIR', async () => {
    const env = environment();
    const real = path.join(env.IP01_ROOT!, 'temporary');
    const alias = path.join(env.IP01_ROOT!, 'alias');
    const hostDir = path.join(real, 'host-data');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.symlinkSync(real, alias, 'dir');
    const { readIp01Config } = await api();
    expect(() => readIp01Config({ ...env, IP01_ROOT: hostDir, TMPDIR: alias })).toThrow(/temporary directory/);
  });

  it('P1-06 rejects repeated ready generations and out-of-sequence host events at recovery', async () => {
    const { IP01_AUDIT_FILE } = await import('../src/ip01-host-audit.ts');
    for (const defect of ['duplicate', 'future'] as const) {
      const env = environment();
      const { host } = await boot(env);
      await host.stop();
      const [start] = host.audit.records();
      const added = defect === 'duplicate' ? { ...start, attemptId: 'duplicate-ready' }
        : { ...start, type: 'role_verified', state: undefined, reason: undefined, role: 'owner',
          attemptId: 'future-role', bootGeneration: 2 };
      fs.appendFileSync(path.join(env.IP01_ROOT!, IP01_AUDIT_FILE), JSON.stringify(added) + '\n');
      expect((await boot(env)).host.status()).toMatchObject({ state: 'readonly_pending_verification',
        reason: 'audit_integrity_unverified', bootGeneration: 1 });
    }
  });

  it('P1-05 and P2-02 freeze persistently when a real attempt has no independent observation seal', async () => {
    const env = environment();
    const { host } = await boot(env);
    const { checkIp01HostAccess } = await api();
    const emitted: Ip01AuditEvent[] = [];
    const start = host.audit.records().length;
    host.audit.observeEvents((event) => emitted.push(event));
    const { body } = await checkIp01HostAccess(host, false, async () => 'owner');
    const errors = host.audit.verifyReconciliation(
      [{ attemptId: body.attemptId, calls: [], events: ['cold_open_handshake', { type: 'role_verified', role: 'owner' }] }],
      [{ attemptId: body.attemptId, complete: false, calls: [] }], emitted, start,
    );
    expect(errors).toContain(`${body.attemptId}:trace_incomplete`);
    expect(() => host.assertCanStart()).toThrow(/audit_integrity_unverified/);
    await host.stop();
    expect((await boot(env)).host.status()).toMatchObject({ state: 'readonly_pending_verification',
      bootGeneration: 1, reason: 'audit_integrity_unverified' });
  });

  it('detects one missing or duplicate rejection inside an otherwise present attempt', async () => {
    const { host } = await boot(environment());
    const group = host.beginGroup({ attemptId: 'missing-one', expectedCalls: [], expectedRejections: ['first', 'second'] });
    group.recorder.recordRejection('first');
    group.observer.close();
    expect(() => group.finish()).toThrow(/missing_rejection/);
    expect(host.audit.report('missing-one')).toMatchObject({ integrity: 'failed', recordedRejections: ['first'] });

    const duplicate = (await boot(environment())).host;
    const replay = duplicate.beginGroup({ attemptId: 'duplicate', expectedCalls: [], expectedRejections: ['first'] });
    replay.recorder.recordRejection('first');
    expect(() => replay.recorder.recordRejection('first')).toThrow(/unexpected_rejection/);
    expect(duplicate.status().state).toBe('readonly_pending_verification');
  });

  it('runs the isolated launcher on loopback and exposes read-only status without a web shell or call path', async () => {
    const { startIp01Host } = await import('../scripts/start-host.ts');
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const addr = probe.address();
    await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
    if (!addr || typeof addr === 'string') throw new Error('Expected a loopback port');
    const url = `http://127.0.0.1:${addr.port}`;
    const env = environment({ PLANE1_PORT: String(addr.port), PLANE1_RUNTIME_URL: url });
    const verify = vi.fn(async (config: Ip01Config) => ({ evidence: pgEvidence(config), release: async () => {} }));
    const request = (route: string, method = 'GET') =>
      fetch(url + route, { method, headers: { connection: 'close' } });
    await expect(startIp01Host({ ...env, OPCORBIT_BUILD_PROFILE: 'commercial' }, verify)).rejects.toThrow(/commercial/);
    expect(verify).not.toHaveBeenCalled();
    const ready = await startIp01Host(env, verify);
    releases.push(() => ready.stop());
    const health = await request('/api/plane1/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ state: 'ready', channels: ['offline-stub'], bootGeneration: 1 });
    expect((await request('/api/plane1/turns', 'POST')).status).toBe(405);
    expect((await request('/')).status).toBe(404);
    const second = await startIp01Host(env, verify);
    releases.push(() => second.stop());
    expect(second.listening).toBe(false);
    expect(second.status()).toMatchObject({ state: 'readonly_pending_verification', reason: 'second_host' });
    await second.stop();
    await ready.stop();

    const pending = await startIp01Host({ ...env, IP01_NODE: 'another-node' }, verify);
    releases.push(() => pending.stop());
    const pendingHealth = await request('/api/plane1/health');
    expect(await pendingHealth.json()).toMatchObject({ state: 'readonly_pending_verification', bootGeneration: 1 });
    expect((await request('/api/plane1/turns', 'POST')).status).toBe(423);
    expect(verify).toHaveBeenCalledOnce();
  });
});

describe('IP01 contracts and module boundary', () => {
  it('carries original wording through T1–T7 without collapsing attempts, revisions or seats', async () => {
    const { IP01_FIXTURES, encodeIp01RecoveryKey, parseIp01RecoveryKey, nextIp01Sequence } = await import('../src/ip01-contracts.ts');
    const { t1, t2, t3, t4, t5, t6, t7 } = IP01_FIXTURES;
    expect(t2.revisions[0].source).toEqual(t1);
    expect(IP01_FIXTURES.originalWording.slice(t1.startOffset, t1.endOffset)).toBe(IP01_FIXTURES.originalWording);
    expect(t2.revisions[1].operation).toEqual(t2.revisions[0].operation);
    expect(t3.source).toEqual(t1);
    expect(t4.revision).toEqual(t2.revisions[1]);
    expect(t5.attempts[0].decision).toEqual(t4);
    expect(t5.entries.map((entry) => entry.sequence)).toEqual([1, 2, 3]);
    expect(nextIp01Sequence(t5.attempts[0], t5.entries[2]).sequence).toBe(4);
    expect(t6.report.execution).toEqual(t5.attempts[1]);
    expect(t6.seats.map((seat) => seat.seat)).toEqual(['seat-1', 'seat-2']);
    expect(t6.seats.every((seat) => seat.round.report === t6.report)).toBe(true);
    expect(t7).toMatchObject({ report: t6.report, readOnly: true });
    const keys = [t1, t2.operation, ...t2.revisions, t3, t4, ...t5.attempts, ...t5.entries, t6.report, t6.round, ...t6.seats, t7];
    const encoded = keys.map(encodeIp01RecoveryKey);
    expect(new Set(encoded).size).toBe(encoded.length);
    expect(encoded.map(parseIp01RecoveryKey)).toEqual(keys);
    expect(() => parseIp01RecoveryKey('{"kind":"T7","readOnly":false}')).toThrow();
  });

  it('keeps IP01 ready and its journal separate when the live gateway dispatch fails with EPIPE', async () => {
    const { SignedInboundGateway } = await import('../../plane1-automation-daemon/src/gateway.ts');
    const { checkIp01HostAccess } = await api();
    const { host } = await boot(environment());
    const before = host.audit.records();
    const bearer = randomUUID();
    const dispatch = vi.fn(() => { throw Object.assign(new Error('synthetic pipe failure'), { code: 'EPIPE' }); });
    const gateway = new SignedInboundGateway({ port: 0, alertAuthMode: 'bearer', alertWebhookBearerToken: bearer,
      onVerifiedEvent: dispatch });
    const { baseUrl } = await gateway.start();
    releases.push(() => gateway.stop());
    const response = await fetch(`${baseUrl}/webhooks/alerts`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`,
        'x-alert-timestamp': String(Math.floor(Date.now() / 1000)) },
      body: JSON.stringify({ provider: 'flashduty', event_id: 'web01-gateway-test', severity: 'warning',
        title: 'Synthetic dispatch failure' }),
    });
    expect(response.status).toBe(500);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(gateway.getAuditEvents()).toContainEqual(expect.objectContaining({ reason: 'handler_execution_error' }));
    expect(host.audit.records()).toEqual(before);
    expect((await checkIp01HostAccess(host, false, async () => 'owner')).status).toBe(200);
    expect(host.status().state).toBe('ready');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps the IP01 import graph free of the inbound automation daemon and probes and selects IP01 before legacy load', () => {
    const source = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const launcher = source('../scripts/start-host.ts');
    const modules = ['contracts', 'isolation', 'host-audit'].map((file) => source(`../src/ip01-${file}.ts`));
    expect([...modules, launcher].join('\n')).not.toMatch(/daemon-runtime|plane1-automation-daemon|\bEPIPE\b/);
    expect(modules.join('\n')).not.toMatch(/node:child_process|\/server\.ts|quotaCliRunner|ByosDriver/);
    expect(launcher).toMatch(/await import\('\.\.\/src\/server\.ts'\)/);
    expect(launcher).toContain('prepareIp01Host');
    const runtime = source('../src/server.ts');
    expect(runtime).not.toMatch(/daemon-runtime|SignedInboundGateway|gateway\.ts|Plane1AutomationRuntime/);
    expect(runtime).toMatch(/import type \{[\s\S]*?SingleActiveLeaseCoordinator,[\s\S]*?\} from '..\/..\/plane1-automation-daemon\/src\/lease-coordinator.js'/);
    expect(runtime).toMatch(/if \(!this\.ip01 && !this\.legacyLeaseCoordinator\) \{[\s\S]*?await import/);
  });
});
