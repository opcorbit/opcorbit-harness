/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('keeps the IP01 import graph free of the inbound automation daemon and probes and selects IP01 before legacy load', () => {
    const source = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const launcher = source('../scripts/start-host.ts');
    const modules = ['contracts', 'isolation', 'host-audit'].map((file) => source(`../src/ip01-${file}.ts`));
    expect([...modules, launcher].join('\n')).not.toMatch(/daemon-runtime|plane1-automation-daemon|\bEPIPE\b/);
    expect(modules.join('\n')).not.toMatch(/node:child_process|\/server\.ts|quotaCliRunner|ByosDriver/);
    expect(launcher).toMatch(/await import\('\.\.\/src\/server\.ts'\)/);
    expect(launcher).toContain('prepareIp01Host');
  });
});
