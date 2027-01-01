import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpCockpitAdapter } from '../src/http-cockpit-adapter.ts';

function deferred() {
  let resolve!: (value: Response) => void, reject!: (error: Error) => void;
  const promise = new Promise<Response>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function quota(usedPercent: number, refreshing = false, degraded = false) {
  const buckets = [{ channel: 'grok', label: 'Grok', usedPercent }];
  return Response.json({ ok: true, buckets, singleActiveOwnership: { active: false },
    snapshot: { buckets: [{ sourceCli: 'grok', providerFamily: 'grok', usedPercent }] },
    quotaRefresh: { state: degraded ? 'degraded' : refreshing ? 'refreshing' : 'ready',
      refreshing, stale: degraded, lastCompletedAt: null, collectorErrors: degraded ? { grok: 'fixture' } : {} } });
}

function harness(read: (n: number, signal: AbortSignal) => Response | Promise<Response>) {
  const paths: string[] = [], signals: AbortSignal[] = [];
  const adapter = new HttpCockpitAdapter({ baseUrl: '', sessionToken: '', fetchImpl: async (url, init) => {
    if (!String(url).includes('/quota')) return Response.json({ ok: true, bots: [], worktrees: [], decisions: [],
      engines: [], browserOps: {}, wb30LiveByosEnabled: true });
    signals.push(init?.signal as AbortSignal);
    return read(paths.push(String(url)), signals.at(-1)!);
  } });
  return { adapter, paths, signals, value: () => adapter.getState().quotas[0]?.usedPercent };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  const remaining = vi.getTimerCount();
  vi.useRealTimers();
  expect(remaining).toBe(0);
});

it('E03a publishes immediately, converges at 9s with no manual refresh, then stops', async () => {
  const { adapter, paths, value } = harness(n => quota(n === 10 ? 0 : 42, n < 10));
  const publish = vi.fn();
  adapter.subscribe(publish);
  const first = await adapter.hydrateAll();
  expect(first.wb30LiveByosEnabled).toBe(true);
  expect(paths).toHaveLength(1);
  expect(first.quotaRefresh?.refreshing).toBe(true);
  await vi.advanceTimersByTimeAsync(8999);
  expect(value()).toBe(42);
  await vi.advanceTimersByTimeAsync(1);
  expect(publish.mock.lastCall?.[0].quotaRefresh.state).toBe('ready');
  expect(value()).toBe(0);
  expect(paths).toEqual(Array(10).fill('/api/plane1/quota'));
});

it.each(['missing', 'degraded', 'ready', 'limit', 'deadline'])('E03 bounded independent hydration %s', async mode => {
  const { adapter, paths, signals } = harness(n => {
    if (mode === 'missing') return Response.json({ ok: true, buckets: [], singleActiveOwnership: { active: false } });
    if (mode === 'deadline' && n > 1) return new Promise<Response>(() => {});
    return quota(n, ['limit', 'deadline'].includes(mode), mode === 'degraded');
  });
  await adapter.hydrateAll();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(paths).toHaveLength(mode === 'limit' ? 13 : mode === 'deadline' ? 2 : 1);
  if (mode === 'deadline') expect(signals.at(-1)?.aborted).toBe(true);
});

it.each(['parent', 'unsubscribe', 'revoke', 'hydrate', 'manual', 'early'])('E03 cancels stale publishers on %s', async mode => {
  const hold = deferred();
  const { adapter, signals, value } = harness(n => n === (mode === 'early' ? 1 : 2) ? hold.promise : quota(n, n === 1));
  const parent = new AbortController();
  const off = adapter.subscribe(() => {});
  const initial = adapter.hydrateAll({ signal: parent.signal });
  if (mode !== 'early') {
    await initial;
    await vi.advanceTimersByTimeAsync(1000);
  }
  const old = signals.at(-1);
  if (mode === 'hydrate') await adapter.hydrateAll();
  else if (mode === 'manual') await adapter.refreshQuota();
  else if (mode === 'unsubscribe') off();
  else if (mode === 'revoke') adapter.onSessionRevoked('revoked');
  else parent.abort();
  expect(old?.aborted).toBe(true);
  const before = value();
  hold.resolve(quota(91, true));
  await initial;
  await vi.advanceTimersByTimeAsync(5000);
  expect(value()).toBe(before);
  if (mode === 'revoke') expect(adapter.getState().quotaRefresh).toBeUndefined();
});

it.each(['http', 'timeout', 'network'])('E03b reports a current manual %s failure without publishing it', async mode => {
  const { adapter, value } = harness(n => {
    if (n === 1) return quota(8, true);
    if (mode === 'http') return Response.json({ ok: true, refreshing: true }, { status: 503 });
    if (mode === 'network') throw Error('private sentinel');
    return new Promise<Response>(() => {});
  });
  await adapter.hydrateAll();
  const refresh = adapter.refreshQuota();
  const failed = mode === 'http' ? expect(refresh).resolves.toBeUndefined() : expect(refresh).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5000);
  await failed;
  expect(value()).toBe(8);
  expect(adapter.getState().errorMessage).toMatch(/配额/);
  expect(adapter.getState().errorMessage).not.toContain('sentinel');
});

it.each(['success', 'error', 'revoked'])('E03b ignores a late manual %s after handoff', async mode => {
  const hold = deferred();
  const { adapter, value } = harness(n => n === 1 ? hold.promise : quota(n, n === 2));
  const old = adapter.refreshQuota();
  if (mode === 'revoked') adapter.onSessionRevoked('revoked');
  else await adapter.hydrateAll();
  if (mode === 'error') hold.reject(Error('late'));
  else hold.resolve(quota(71));
  await old;
  await vi.advanceTimersByTimeAsync(1000);
  expect(value()).toBe(mode === 'revoked' ? undefined : 3);
  expect(adapter.getState().errorMessage).toBeNull();
});

it('E03 probes only fresh ordinary data and never takes over the background chain', async () => {
  const { paths, adapter, value } = harness(n => quota(n, n < 3));
  await adapter.hydrateAll();
  const result = await adapter.probeQuota(new AbortController().signal);
  expect(result.snapshot?.buckets[0]?.usedPercent).toBe(2);
  expect(value()).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(value()).toBe(3);
  expect(paths.every(p => !p.includes('?'))).toBe(true);
});
