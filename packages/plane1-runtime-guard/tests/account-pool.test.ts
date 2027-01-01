import { describe, expect, it } from 'vitest';
import {
  AccountPool, AccountPoolError, FIVE_HOURS_MS, ONE_DAY_MS, ONE_WEEK_MS,
  SerialBucketContentionError, SerialBucketMutex,
  parseAgyUsageJson, parseCodexUsageOutput, parseGrokUsageOutput,
  type AccountPoolCode, type AccountScope, type PoolAccount, type PoolTarget,
  type PoolTurn, type QuotaBucketReading, type QuotaCollectionResult, type TurnPin,
} from '../src/index.ts';

const scope = { projectId: 'P', botId: 'X' };
const codex = { scope, driverId: 'codex', providerFamily: 'codex' } as const;
const grok = { scope, driverId: 'grok', providerFamily: 'grok' } as const;
const gemini = { scope, driverId: 'agy', providerFamily: 'gemini' } as const;
const third = { scope, driverId: 'agy', providerFamily: '3p' } as const;
const primary = { ...codex, accountId: 'first', bucketIds: ['codex-5h'] } as const;
const standby = { ...primary, accountId: 'second' };
const pair = { ...primary, bucketIds: ['codex-5h', 'codex-weekly'] } as const;
const serial = { ...third, accountId: 'serial', bucketIds: ['3p-5h'] } as const;
const iso = (time: number) => new Date(time).toISOString();
const turn = (target: PoolTarget = codex, runId = 'run'): PoolTurn => ({ ...target, runId });
const error = (code: AccountPoolCode) => expect.objectContaining({ code, silentDowngradePermitted: false });

// Compile-time negative controls, checked by the package's strict tsc invocation.
function contracts(pin: TurnPin, pool: AccountPool) {
  // @ts-expect-error At least one scope dimension is required.
  const empty: AccountScope = {};
  // @ts-expect-error Driver and family must agree.
  const wrong: PoolTarget = { ...third, driverId: 'grok' };
  // @ts-expect-error Required buckets cannot be empty.
  const none: PoolAccount = { ...primary, bucketIds: [] };
  // @ts-expect-error Every bucket must belong to the selected family.
  const mixed: PoolAccount = { ...primary, bucketIds: ['codex-weekly', '3p-5h'] };
  // @ts-expect-error A route must have an active account.
  pool.bind(scope, []);
  // @ts-expect-error A pin is immutable.
  pin.accountId = 'second';
  return [empty, wrong, none, mixed];
}

function reading(at: number, usedPercent = 8, fields: Partial<QuotaBucketReading> = {}): QuotaBucketReading {
  return {
    bucketId: 'codex-5h', providerFamily: 'codex', sourceCli: 'codex', window: '5h',
    collectedAt: iso(at), usedPercent, remainingPercent: 100 - usedPercent,
    windowDurationMs: FIVE_HOURS_MS, resetAt: iso(at + FIVE_HOURS_MS / 10), ...fields,
  };
}

const weekly = (at: number, used = 8) => reading(at, used, {
  bucketId: 'codex-weekly', window: 'weekly', windowDurationMs: ONE_WEEK_MS,
});
const thirdReading = (at: number, used = 8) => reading(at, used, {
  bucketId: '3p-5h', providerFamily: '3p', sourceCli: 'agy',
});
function batch(at: number, ...buckets: QuotaBucketReading[]): QuotaCollectionResult {
  return {
    collectedAt: iso(at), sourceCli: buckets[0]?.sourceCli ?? 'codex',
    status: 'ok', latencyMs: 1, degradedReason: null, buckets,
  };
}

function setup(maxTelemetryAgeMs?: number, serialMutex = new SerialBucketMutex()) {
  const time = { now: Date.now() };
  const pool = new AccountPool({ serialMutex, clock: () => time.now, maxTelemetryAgeMs });
  const send = (id: string, ...buckets: QuotaBucketReading[]) => pool.ingest(codex, id, batch(time.now, ...buckets));
  const take = (runId = 'run') => pool.acquireTurn(turn(codex, runId));
  return { time, pool, serialMutex, send, take };
}

describe('A01 · physical ownership and route isolation', () => {
  it('isolates concurrent and sequential pins, including delimiter collisions and single dimensions', async () => {
    const { pool, time } = setup();
    const scopes = [
      scope, { projectId: 'P' }, { botId: 'X' }, { projectId: 'P', botId: 'Y' },
      { projectId: 'Q', botId: 'X' }, { projectId: 'P:X', botId: 'Y' }, { projectId: 'P', botId: 'X:Y' },
    ];
    const turns = scopes.map((s, i) => {
      const target = { ...codex, scope: s };
      pool.bind(s, [{ ...primary, accountId: 'a' + i }, { ...standby, accountId: 'b' + i }]);
      for (const id of ['a' + i, 'b' + i]) pool.ingest(target, id, batch(time.now, reading(time.now)));
      return turn(target);
    });
    const leases = await Promise.all(turns.map(t => pool.acquireTurn(t)));
    pool.ingest(codex, 'a0', batch(++time.now, reading(time.now, 95)));
    for (const [i, lease] of leases.entries()) {
      expect(lease.pin.accountId).toBe('a' + i);
      const expected = (i === 0 ? 'b' : 'a') + i;
      expect(lease.release()).toMatchObject({ kind: i === 0 ? 'switched' : 'kept', accountId: expected });
      const next = await pool.acquireTurn(turns[i]!);
      expect(next.pin.accountId).toBe(expected);
      next.release();
    }
    const absent = { ...codex, scope: { projectId: 'other', botId: 'X' } };
    await expect(pool.acquireTurn(turn(absent))).rejects.toEqual(error('ERR_POOL_SCOPE'));
  });

  it('rejects cross-scope and cross-driver ownership for both primary and standby', () => {
    const { pool } = setup();
    pool.bind(scope, [primary, standby]);
    for (const accountId of ['first', 'second']) {
      expect(() => pool.bind({ botId: 'Y' }, [{ ...primary, accountId }])).toThrow(error('ERR_POOL_CONFLICT'));
      expect(() => pool.bind(scope, [serial, { ...serial, accountId }])).toThrow(error('ERR_POOL_CONFLICT'));
    }
    pool.bind({ botId: 'Y' }, [{ ...primary, accountId: 'serial' }]);
  });
});

describe('A02 · registry and collector boundaries', () => {
  it('CR1-F2 selects and registers the same account from a single accountId read', async () => {
    const { pool, send, time, take } = setup();
    let reads = 0;
    pool.bind(scope, [{ ...primary, get accountId() { return ++reads <= 2 ? 'first' : 'changed'; } }]);
    await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
    send('first', reading(time.now));
    expect((await take()).release()).toEqual({ kind: 'kept', accountId: 'first' });
    expect(reads).toBe(1);
  });

  it('CR1-F2 snapshots the array entry, bucketIds and its contents once before validation', async () => {
    const { pool, send, time, take } = setup();
    let entries = 0, lists = 0, ids = 0;
    const buckets = new Proxy(['codex-5h'] as ['codex-5h'], {
      get(target, key) {
        if (key === '0' && ++ids > 1) return '3p-5h';
        return Reflect.get(target, key);
      },
    });
    const account = new Proxy(primary, {
      get(target, key) {
        if (key === 'bucketIds') return ++lists === 1 ? buckets : ['3p-5h'];
        return Reflect.get(target, key);
      },
    });
    const accounts = new Proxy([account] as [PoolAccount], {
      get(target, key) {
        if (key === '0') entries++;
        return Reflect.get(target, key);
      },
    });
    pool.bind(scope, accounts);
    send('first', reading(time.now));
    expect((await take()).release().kind).toBe('kept');
    expect([entries, lists, ids]).toEqual([1, 1, 1]);
  });

  it('projects one agy batch into independent gemini and 3p routes for the same physical account', async () => {
    const { pool, time } = setup();
    const g = { ...gemini, accountId: 'shared', bucketIds: ['gemini-5h', 'gemini-weekly'] } as const;
    const p = { ...third, accountId: 'shared', bucketIds: ['3p-5h', '3p-weekly'] } as const;
    pool.bind(scope, [g, { ...g, accountId: 'spare' }]);
    pool.bind(scope, [p, { ...p, accountId: 'spare' }]);
    const raw = (used: number) => batch(time.now, ...parseAgyUsageJson(JSON.stringify({
      buckets: [...g.bucketIds, ...p.bucketIds].map(id => ({ id, used_percent: id === '3p-weekly' ? used : 8 })),
    }), new Date(time.now)));
    expect(raw(95).buckets).toHaveLength(4);
    for (const target of [gemini, third]) {
      pool.ingest(target, 'shared', raw(95));
      pool.ingest(target, 'spare', raw(8));
    }
    const pLease = await pool.acquireTurn(turn(third));
    const gLease = await pool.acquireTurn(turn(gemini));
    expect(pLease.pin.accountId).toBe('spare');
    expect(gLease.pin.accountId).toBe('shared');
    expect(gLease.release().kind).toBe('kept');
    pLease.release();
    for (const fault of ['percent', 'source', 'family', 'duplicate', 'future']) {
      time.now++;
      pool.ingest(gemini, 'shared', raw(8));
      expect((await pool.acquireTurn(turn(gemini))).release().kind).toBe('kept');
      time.now++;
      const good = raw(8).buckets;
      const sibling = thirdReading(time.now);
      const bad = fault === 'percent' ? { ...sibling, usedPercent: NaN }
        : fault === 'source' ? { ...sibling, sourceCli: 'codex' as const }
        : fault === 'family' ? reading(time.now, 8, { sourceCli: 'agy' })
        : fault === 'future' ? thirdReading(time.now + 1) : sibling;
      const siblings = fault === 'duplicate' ? good : good.filter(b => b.bucketId !== sibling.bucketId);
      expect(pool.ingest(gemini, 'shared', batch(time.now, ...siblings, bad))).toBeUndefined();
      await expect(pool.acquireTurn(turn(gemini))).rejects.toEqual(error('ERR_POOL_INVALID'));
    }
  });

  it('accepts codex and grok collector batches with an unrequested red daily bucket', async () => {
    const { pool, time } = setup();
    const raw = JSON.stringify({ primary: { used_percent: 8 }, secondary: { used_percent: 7 }, daily: { used_percent: 95 } });
    pool.bind(scope, [pair]);
    pool.bind(scope, [{ ...grok, accountId: 'other', bucketIds: ['grok-5h', 'grok-weekly'] }]);
    for (const [target, id, parse] of [[codex, 'first', parseCodexUsageOutput], [grok, 'other', parseGrokUsageOutput]] as const) {
      const { buckets } = parse(raw, new Date(time.now));
      expect(buckets).toHaveLength(3);
      pool.ingest(target, id, batch(time.now, ...buckets));
      expect((await pool.acquireTurn(turn(target))).release().kind).toBe('kept');
    }
  });

  it('never uses the healthy agy sibling family as a standby for 3p', async () => {
    const { pool, time } = setupSerial();
    pool.bind(scope, [{ ...gemini, accountId: 'serial', bucketIds: ['gemini-5h'] }]);
    const g = reading(time.now, 6, { sourceCli: 'agy', providerFamily: 'gemini', bucketId: 'gemini-5h' });
    pool.ingest(gemini, 'serial', batch(time.now, g));
    pool.ingest(third, 'serial', batch(++time.now, thirdReading(time.now, 90)));
    await expect(pool.acquireTurn(turn(third))).rejects.toEqual(error('ERR_POOL_NO_STANDBY'));
    expect((await pool.acquireTurn(turn(gemini))).release().kind).toBe('kept');
  });

  it('validates the entire binding before publishing it and copies caller-owned data', async () => {
    const { pool, time, send, take } = setup();
    for (const s of [{}, null, { projectId: '' }, { botId: null }, { botId: ' x' }, { botId: 'a\nb' }, { projectId: 1 }]) {
      expect(() => pool.bind(s as AccountScope, [primary])).toThrow(error('ERR_POOL_SCOPE'));
    }
    for (const [accounts, code] of [
      [[], 'ERR_POOL_ACCOUNT'], [[null], 'ERR_POOL_ACCOUNT'], [[{ ...primary, accountId: ' ' }], 'ERR_POOL_ACCOUNT'],
      [[primary, primary], 'ERR_POOL_CONFLICT'], [[primary, serial], 'ERR_POOL_ROUTE'],
      [[primary, { ...pair, accountId: 'second' }], 'ERR_POOL_ROUTE'],
      ...[[], ['codex-5h', 'codex-5h'], ['3p-5h'], ['codex-custom']].map(bucketIds =>
        [[{ ...primary, bucketIds }], 'ERR_POOL_ROUTE'] as const),
    ] as const) {
      expect(() => pool.bind(scope, accounts as unknown as [PoolAccount])).toThrow(error(code));
    }
    const input = { ...primary, bucketIds: ['codex-5h'] as ['codex-5h'] };
    pool.bind(scope, [input]);
    Object.assign(input, { accountId: 'changed' });
    input.bucketIds.pop();
    expect(() => pool.bind(scope, [standby])).toThrow(error('ERR_POOL_CONFLICT'));
    expect(() => pool.ingest(grok, 'first', batch(time.now))).toThrow(error('ERR_POOL_ROUTE'));
    expect(() => pool.ingest(codex, 'unknown', batch(time.now))).toThrow(error('ERR_POOL_ACCOUNT'));
    expect(() => pool.ingest({ ...third, driverId: 'codex' } as unknown as PoolTarget, 'first', batch(time.now)))
      .toThrow(error('ERR_POOL_ROUTE'));
    await expect(take()).rejects.toBeInstanceOf(AccountPoolError);
    await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
    const sample = reading(time.now);
    send('first', sample);
    Object.assign(sample, { usedPercent: 95, remainingPercent: 5 });
    expect((await take()).release()).toEqual({ kind: 'kept', accountId: 'first' });
  });
});

describe('A03 · eager latch, draining and last release', () => {
  it.each([false, true])('pins both runs after a decaying velocity breach, reverse=%s', async reverse => {
    const { pool, send, take, time } = setup();
    pool.bind(scope, [primary, standby]);
    const resetAt = iso(time.now + 1000 + FIVE_HOURS_MS * 0.8);
    send('first', reading(time.now, 34, { resetAt }));
    send('second', reading(time.now));
    const leases = await Promise.all([take('run-a'), take('run-b')]);
    const [first, last] = reverse ? [leases[1], leases[0]] : leases;
    send('first', reading(time.now += 1000, 35, { resetAt }));
    time.now += 1000; // pace is now 14.99pp
    await expect(take()).rejects.toEqual(error('ERR_POOL_DRAINING'));
    expect(first!.release()).toEqual({ kind: 'held', accountId: 'first' });
    expect(last!.pin.isHeld()).toBe(true);
    expect(last!.pin.accountId).toBe('first');
    await expect(take()).rejects.toEqual(error('ERR_POOL_DRAINING'));
    expect(last!.release()).toEqual({ kind: 'switched', accountId: 'second', trigger: 'block_velocity_valve' });
    expect((await take()).release()).toEqual({ kind: 'kept', accountId: 'second' });
  });

  it.each(['cooled', 'expired', 'quarantined'])('retains the stronger trigger when the primary is %s', async state => {
    const { pool, send, take, time } = setup();
    pool.bind(scope, [primary, standby]);
    send('first', reading(time.now));
    const lease = await take();
    send('first', reading(++time.now, 35, { resetAt: iso(time.now + FIVE_HOURS_MS * 0.8) }));
    send('first', reading(++time.now, 90));
    send('first', reading(++time.now, 35, { resetAt: iso(time.now + FIVE_HOURS_MS * 0.8) }));
    if (state === 'cooled') send('first', reading(++time.now));
    if (state === 'expired') time.now += 60_001;
    if (state === 'quarantined') pool.ingest(codex, 'first', batch(++time.now));
    send('second', reading(time.now));
    expect(lease.pin.isHeld()).toBe(true);
    expect(lease.release()).toEqual({ kind: 'switched', accountId: 'second', trigger: 'block_hard_cap' });
  });
});

describe('A04 · same-route selection and recovery', () => {
  it.each(['red', 'stale', 'missing', 'invalid'])('skips a %s standby at the boundary', async state => {
    const { pool, send, time, take } = setup();
    pool.bind(scope, [primary, standby, { ...primary, accountId: 'third' }, { ...primary, accountId: 'fourth' }]);
    send('first', reading(time.now));
    send('second', reading(time.now));
    const lease = await take();
    time.now += 60_000;
    if (state === 'red') send('second', reading(time.now, 95));
    if (state === 'missing') send('second');
    if (state === 'invalid') send('second', reading(time.now, NaN));
    send('third', reading(time.now));
    send('fourth', reading(time.now));
    send('first', reading(time.now, 90));
    expect(lease.release()).toEqual({ kind: 'switched', accountId: 'third', trigger: 'block_hard_cap' });
  });

  it.each(['active', 'standby', 'both'])('blocks without borrowing a healthy family, then recovers via %s', async recovery => {
    const { pool, send, time, take } = setup();
    pool.bind(scope, [primary, standby]);
    pool.bind(scope, [serial]);
    send('first', reading(time.now));
    const lease = await take();
    send('first', reading(++time.now, 90));
    const cooled = batch(++time.now, reading(time.now));
    pool.ingest(codex, 'first', cooled);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now)));
    const blocked = { code: 'ERR_POOL_NO_STANDBY', silentDowngradePermitted: false, trigger: 'block_hard_cap' };
    expect(lease.release()).toMatchObject({ kind: 'blocked', error: blocked });
    time.now += 1000;
    await expect(take()).rejects.toMatchObject(blocked);
    pool.ingest(codex, 'first', cooled);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now)));
    await expect(take()).rejects.toMatchObject(blocked);
    if (recovery !== 'standby') send('first', reading(time.now));
    if (recovery !== 'active') send('second', reading(time.now));
    const next = await take();
    expect(next.pin).toMatchObject({ accountId: recovery === 'active' ? 'first' : 'second', providerFamily: 'codex' });
    next.release();
  });

  it('requires healthy evidence on arrival, even if a new sample cools before retry', async () => {
    const { pool, send, take, time } = setup();
    pool.bind(scope, [primary]);
    send('first', reading(time.now, 95));
    await expect(take()).rejects.toEqual(error('ERR_POOL_NO_STANDBY'));
    send('first', reading(++time.now, 35, { resetAt: iso(time.now + FIVE_HOURS_MS * 0.8) }));
    time.now += 1000;
    await expect(take()).rejects.toEqual(error('ERR_POOL_NO_STANDBY'));
    send('first', reading(time.now));
    expect((await take()).release().kind).toBe('kept');
  });
});

describe('A05 · dual valves on active and standby', () => {
  it.each([
    ['hard cap', 89.99, 90, 90.01, 'block_hard_cap'],
    ['pace', 34.99, 35, 35.01, 'block_velocity_valve'],
    ['burst', 46.99, 47, 47.01, 'block_velocity_valve'],
  ] as const)('checks below, at and above the %s', async (valve, below, at, above, trigger) => {
    for (const id of ['first', 'second']) {
      for (const used of [below, at, above]) {
        const { pool, send, time, take } = setup();
        pool.bind(scope, [primary, standby]);
        const progress = valve === 'pace' ? 0.2 : valve === 'burst' ? 0.8 : 0.9;
        const resetAt = iso(time.now + FIVE_HOURS_MS * (1 - progress));
        if (valve === 'burst') {
          send(id, reading(time.now, 30, { resetAt }));
          time.now += 6 * 60_000;
        }
        send(id, reading(time.now, used, { resetAt }));
        if (id === 'second') send('first', reading(time.now, 90));
        if (used === below) {
          expect((await take()).release()).toEqual({ kind: 'kept', accountId: id });
        } else {
          await expect(take()).rejects.toMatchObject({
            code: 'ERR_POOL_NO_STANDBY', trigger: id === 'second' ? 'block_hard_cap' : trigger,
          });
        }
      }
    }
  });

  it.each([false, true])('treats absent reset and velocity evidence conservatively, sharp drop=%s', async drop => {
    for (const used of [14.99, 15, 89.99, 90]) {
      const { pool, send, time, take } = setup();
      pool.bind(scope, [primary]);
      if (drop) send('first', reading(time.now, 100, { resetAt: null }));
      send('first', reading(++time.now, used, { resetAt: null }));
      if (used < 15) expect((await take()).release().kind).toBe('kept');
      else if (used === 90) {
        await expect(take()).rejects.toMatchObject({ code: 'ERR_POOL_NO_STANDBY', trigger: 'block_hard_cap' });
      } else {
        await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
        send('first', reading(++time.now, used, { resetAt: null }));
        expect((await take()).release().kind).toBe('kept');
      }
    }
  });

  it('normalizes equivalent reset strings before they reach the burst history', async () => {
    const { pool, send, time, take } = setup();
    pool.bind(scope, [primary]);
    const resetAt = iso(time.now + 15_000);
    send('first', reading(time.now, 10, { resetAt }));
    send('first', reading(++time.now, 35, { resetAt: resetAt.replace('Z', '+00:00') }));
    await expect(take()).rejects.toMatchObject({ code: 'ERR_POOL_NO_STANDBY', trigger: 'block_velocity_valve' });
  });
});

describe('A06 · atomic observations', () => {
  it.each([2, 95])('CR1-F1 ignores a valid replay after rollover with current usage %i', async used => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [primary, standby]);
    const old = batch(time.now, reading(time.now, 8, { resetAt: iso(time.now + 5000) }));
    pool.ingest(codex, 'first', old);
    time.now += 10_000;
    send('first', reading(time.now, used));
    send('second', reading(time.now));
    time.now += 100;
    pool.ingest(codex, 'first', old);
    const lease = await take();
    expect(lease.pin.accountId).toBe(used === 95 ? 'second' : 'first');
    expect(lease.release().kind).toBe('kept');
  });

  it.each(['timeout', 'degraded', 'ok'] as const)('CR1-F1 orders overlapping %s polls by start time', async status => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [pair]);
    const slow = status === 'timeout' ? batch(time.now) : batch(time.now, reading(time.now));
    time.now += 2000;
    send('first', reading(time.now), weekly(time.now));
    time.now += 3000;
    pool.ingest(codex, 'first', { ...slow, status, latencyMs: 5000 });
    expect((await take()).release().kind).toBe('kept');
    pool.ingest(codex, 'first', { ...slow, status, collectedAt: iso(time.now) });
    await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
  });

  it('CR1-F1 keeps a newer quarantine on delayed failure and rejects stale buckets in a newer poll', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [primary]);
    const first = reading(time.now);
    send('first', first);
    time.now += 10;
    send('first', first);
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    pool.ingest(codex, 'first', { ...batch(time.now - 1), status: 'timeout' });
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    send('first', reading(++time.now));
    expect((await take()).release().kind).toBe('kept');
  });

  it('CR1-F1 never ignores an incomplete poll with a newer required observation', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [pair]);
    const start = time.now;
    send('first', reading(start), weekly(start));
    pool.ingest(codex, 'first', batch(start, reading(start)));
    expect((await take()).release().kind).toBe('kept');
    pool.ingest(codex, 'first', batch(start, reading(++time.now)));
    await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
  });

  it('CR1-F1 rejects expired fresh arrivals and structurally invalid old resets', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [primary]);
    const at = time.now;
    time.now += 100;
    send('first', reading(at, 8, { resetAt: iso(at + 50) }));
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    send('first', reading(++time.now));
    expect((await take()).release().kind).toBe('kept');
    pool.ingest(codex, 'first', batch(at, reading(at, 8, { resetAt: iso(at) })));
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
  });

  it('F1/F5 rejects a malformed or future batch without advancing the accepted watermark', async () => {
    const { pool, send, take, time } = setup();
    pool.bind(scope, [primary]);
    send('first', reading(time.now));
    const later = iso(time.now + ONE_WEEK_MS);
    for (const fault of [
      { collectedAt: later }, { collectedAt: NaN }, { collectedAt: 'bad ISO' },
      { buckets: [reading(time.now, 8, { collectedAt: later })] },
      { buckets: [reading(time.now, 8, { collectedAt: 'not a date' })] },
      { latencyMs: -1 }, { latencyMs: NaN }, { sourceCli: 'agy' }, { buckets: [null] },
      { buckets: null }, { buckets: [reading(time.now, 8, { bucketId: 'codex-daily' })] },
      ...[NaN, Infinity, -Infinity, -1, 101].map(used => ({ buckets: [reading(time.now, used)] })),
    ]) {
      const broken = { ...batch(++time.now, reading(time.now)), ...fault } as QuotaCollectionResult;
      expect(pool.ingest(codex, 'first', broken)).toBeUndefined();
      await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
      send('first', reading(++time.now));
      expect((await take()).release().kind).toBe('kept');
    }
    expect(pool.ingest(codex, 'first', null as unknown as QuotaCollectionResult)).toBeUndefined();
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
  });

  it('F5 requires the batch and every bucket to clear the latest quarantine', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [pair]);
    send('first', reading(time.now), weekly(time.now));
    for (const status of ['degraded', 'timeout', 'unavailable', 'ok'] as const) {
      time.now++;
      const result = status === 'ok' ? batch(time.now, reading(time.now))
        : batch(time.now, reading(time.now), weekly(time.now));
      expect(pool.ingest(codex, 'first', { ...result, status })).toBeUndefined();
      await expect(take()).rejects.toEqual(error('ERR_POOL_MISSING'));
    }
    const q = time.now;
    send('first', reading(++time.now), weekly(q));
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    pool.ingest(codex, 'first', batch(time.now, reading(++time.now), weekly(time.now)));
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    send('first', reading(time.now), weekly(time.now));
    expect((await take()).release().kind).toBe('kept');
  });

  it('F6 rejects mixed timestamps atomically and preserves the +25pp burst across replay', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [pair]);
    const start = time.now;
    const resetAt = iso(start + FIVE_HOURS_MS / 10);
    const old = batch(start, reading(start, 10, { resetAt }), weekly(start, 10));
    pool.ingest(codex, 'first', old);
    send('first', reading(++time.now, 60, { resetAt }), weekly(start, 10));
    pool.ingest(codex, 'first', old);
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    send('first', reading(++time.now, 35, { resetAt }), weekly(time.now, 10));
    pool.ingest(codex, 'first', old);
    await expect(take()).rejects.toMatchObject({ code: 'ERR_POOL_NO_STANDBY', trigger: 'block_velocity_valve' });
  });

  it('F6 ignores all-old samples and refuses a non-increasing batch even with new buckets', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [pair]);
    const start = time.now;
    send('first', reading(start), weekly(start));
    send('first', reading(start, 95), weekly(start - 1));
    expect((await take()).release().kind).toBe('kept');
    pool.ingest(codex, 'first', batch(start, reading(++time.now), weekly(time.now)));
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
  });

  it.each([
    ['5h', FIVE_HOURS_MS], ['daily', ONE_DAY_MS], ['weekly', ONE_WEEK_MS],
  ] as const)('F7 accepts only canonical %s windows and resets in (now, now + window]', async (window, duration) => {
    const { pool, send, time, take } = setup();
    const bucketId = `codex-${window}` as const;
    pool.bind(scope, [{ ...primary, bucketIds: [bucketId] }]);
    const input = (offset: number, windowDurationMs: number = duration) => reading(time.now, 8, {
      bucketId, window, windowDurationMs, resetAt: iso(time.now + offset),
    });
    for (const [offset, ms] of [[0, duration], [-1, duration], [duration + 1, duration],
      [1, duration - 1], [1, duration + 1], [1, duration * 100]] as const) {
      time.now++;
      send('first', input(offset, ms));
      await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    }
    time.now++;
    send('first', input(duration));
    expect((await take()).release().kind).toBe('kept');
    time.now += duration;
    await expect(take()).rejects.toEqual(error('ERR_POOL_STALE'));
  });

  it('F7 rechecks expiry and validates the percentage complement including tolerance', async () => {
    const { pool, send, time, take } = setup();
    pool.bind(scope, [primary]);
    for (const fields of [
      { remainingPercent: 92.021 }, { remainingPercent: Infinity }, { resetAt: 'not ISO' },
      { resetAt: iso(time.now + 1000).slice(0, -1) }, { resetAt: iso(time.now).replace(/-\d\d-\d\dT/, '-02-30T') },
    ]) {
      send('first', reading(++time.now, 8, fields));
      await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    }
    send('first', reading(++time.now, 8, { remainingPercent: 92.02, resetAt: iso(time.now + 1) }));
    const lease = await take();
    time.now++;
    expect(lease.release()).toMatchObject({ kind: 'blocked', error: { code: 'ERR_POOL_INVALID' } });
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
  });

  it.each([60_000, 200])('applies TTL %i independently to batch and bucket', async ttl => {
    for (const old of ['bucket', 'batch']) {
      const { pool, time, take } = setup(ttl === 60_000 ? undefined : ttl);
      pool.bind(scope, [primary]);
      const at = time.now - ttl + 1;
      pool.ingest(codex, 'first', batch(old === 'batch' ? at : time.now, reading(old === 'bucket' ? at : time.now)));
      expect((await take()).release().kind).toBe('kept');
      time.now++;
      await expect(take()).rejects.toEqual(error('ERR_POOL_STALE'));
    }
  });

  it('rechecks the upper window bound if the clock moves back after acceptance', async () => {
    const { pool, time, take } = setup();
    pool.bind(scope, [primary]);
    const at = time.now - 100;
    pool.ingest(codex, 'first', batch(at, reading(at, 8, { resetAt: iso(time.now + FIVE_HOURS_MS) })));
    // The reset is a full window from now, but 100ms too far from the observation.
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
    pool.ingest(codex, 'first', batch(time.now, reading(time.now, 8, { resetAt: iso(time.now + FIVE_HOURS_MS) })));
    expect((await take()).release().kind).toBe('kept');
    time.now--;
    await expect(take()).rejects.toEqual(error('ERR_POOL_INVALID'));
  });

  it('uses relative timestamps under the real default clock and the +400d preload', async () => {
    const pool = new AccountPool({ serialMutex: new SerialBucketMutex() });
    pool.bind(scope, [primary]);
    const now = Date.now();
    pool.ingest(codex, 'first', batch(now, reading(now)));
    const result = await pool.withTurn(turn(), async pin => pin.accountId);
    expect(result).toEqual({ value: 'first', boundary: { kind: 'kept', accountId: 'first' } });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function setupSerial(mutex?: SerialBucketMutex) {
  const env = setup(undefined, mutex);
  env.pool.bind(scope, [serial]);
  env.pool.ingest(third, 'serial', batch(env.time.now, thirdReading(env.time.now)));
  return env;
}

describe('A07 · shared 3p mutual exclusion', () => {
  const velocityLimit = (at: number) => batch(at, {
    ...thirdReading(at, 35), resetAt: iso(at + FIVE_HOURS_MS * 0.8),
  });

  it('CR2-R1 keeps an idle velocity block after cooling without new telemetry', async () => {
    const actions: string[] = [];
    const { pool, time } = setup(undefined, new SerialBucketMutex({ auditSink: e => { actions.push(e.action); } }));
    pool.bind(scope, [serial]);
    pool.ingest(third, 'serial', velocityLimit(time.now));
    const blocked = { code: 'ERR_POOL_NO_STANDBY', trigger: 'block_velocity_valve' };
    await expect(pool.acquireTurn(turn(third))).rejects.toMatchObject(blocked);
    time.now += 1000; // +15pp at collection has cooled to +14.99pp.
    await expect(pool.acquireTurn(turn(third))).rejects.toMatchObject(blocked);
    expect(actions).toEqual([]);
  });

  it('CR2-R1 requires a strictly newer sample that was healthy on arrival to clear a 3p block', async () => {
    const { pool, time } = setup();
    pool.bind(scope, [serial]);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now, 95)));
    const blocked = { code: 'ERR_POOL_NO_STANDBY', trigger: 'block_hard_cap' };
    await expect(pool.acquireTurn(turn(third))).rejects.toMatchObject(blocked);
    pool.ingest(third, 'serial', velocityLimit(++time.now));
    time.now += 1000;
    await expect(pool.acquireTurn(turn(third))).rejects.toMatchObject(blocked);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now)));
    expect((await pool.acquireTurn(turn(third))).release()).toEqual({ kind: 'kept', accountId: 'serial' });
  });

  it('CR2-R1 prefers a newly available spare when both 3p accounts recover', async () => {
    const { pool, time } = setup();
    pool.bind(scope, [serial, { ...serial, accountId: 'spare' }]);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now, 95)));
    await expect(pool.acquireTurn(turn(third))).rejects.toEqual(error('ERR_POOL_NO_STANDBY'));
    time.now++;
    for (const id of ['serial', 'spare']) pool.ingest(third, id, batch(time.now, thirdReading(time.now)));
    const lease = await pool.acquireTurn(turn(third));
    expect(lease.pin.accountId).toBe('spare');
    lease.release();
  });

  it('CR2-R1 drains a breach first observed after forceRelease until the last pin settles', async () => {
    const { pool, time, serialMutex } = setup();
    pool.bind(scope, [serial, { ...serial, accountId: 'spare' }]);
    const at = time.now;
    time.now += 1000;
    pool.ingest(third, 'serial', velocityLimit(at));
    pool.ingest(third, 'spare', batch(at, thirdReading(at)));
    const pinned = await pool.acquireTurn(turn(third));
    expect(serialMutex.forceRelease('run', 'revocation')).toBe(true);
    // Correct the clock back to collection time so the preview first sees +15pp while pinned.
    time.now = at;
    const next = turn(third, 'next');
    await expect(pool.acquireTurn(next)).rejects.toEqual(error('ERR_POOL_DRAINING'));
    time.now += 1000;
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now)));
    await expect(pool.acquireTurn(next)).rejects.toEqual(error('ERR_POOL_DRAINING'));
    expect(serialMutex.getState().locked).toBe(false);
    expect(pinned.release()).toEqual({ kind: 'switched', accountId: 'spare', trigger: 'block_velocity_valve' });
    expect((await pool.acquireTurn(next)).release()).toEqual({ kind: 'kept', accountId: 'spare' });
  });

  it.each(['missing', 'red', 'stale'])('CR1-F3 keeps the mutex available to a same-tick peer when %s', async state => {
    const { pool, time, serialMutex } = setupSerial();
    const other = { ...third, scope: { botId: 'Y' } };
    pool.bind(other.scope, [{ ...serial, accountId: 'other' }]);
    if (state !== 'missing') {
      const at = state === 'stale' ? time.now - 60_000 : time.now;
      pool.ingest(other, 'other', batch(at, thirdReading(at, state === 'red' ? 95 : 8)));
    }
    const [rejected, acquired] = await Promise.allSettled([
      pool.acquireTurn(turn(other, 'bad')), pool.acquireTurn(turn(third, 'good')),
    ]);
    const code = state === 'red' ? 'ERR_POOL_NO_STANDBY' : state === 'stale' ? 'ERR_POOL_STALE' : 'ERR_POOL_MISSING';
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code } });
    expect(acquired).toMatchObject({ status: 'fulfilled', value: { pin: { accountId: 'serial' } } });
    expect(serialMutex.getState().holderId).toBe('good');
    if (acquired.status === 'fulfilled') acquired.value.release();
    expect(serialMutex.getState().locked).toBe(false);
  });

  it('CR1-F3 previews a possible switch without moving the pointer before lock admission', async () => {
    const { pool, time } = setup();
    pool.bind(scope, [serial, { ...serial, accountId: 'spare' }]);
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now, 95)));
    pool.ingest(third, 'spare', batch(time.now, thirdReading(time.now)));
    const pending = pool.acquireTurn(turn(third));
    pool.ingest(third, 'serial', batch(++time.now, thirdReading(time.now)));
    expect((await pending).release()).toEqual({ kind: 'kept', accountId: 'serial' });
  });

  it('CR1-F3 rejects an invalid clock without any lock activity', async () => {
    const actions: string[] = [];
    const { pool, time } = setupSerial(new SerialBucketMutex({ auditSink: e => { actions.push(e.action); } }));
    time.now = NaN;
    await expect(pool.acquireTurn(turn(third))).rejects.toEqual(error('ERR_POOL_INVALID'));
    expect(actions).toEqual([]);
  });

  it('admits one owner across projects and bots and protects the successor from double release', async () => {
    const { pool, time, serialMutex, send, take } = setupSerial();
    const other = { ...third, scope: { projectId: 'Q', botId: 'Y' } };
    pool.bind(other.scope, [{ ...serial, accountId: 'other' }]);
    pool.ingest(other, 'other', batch(time.now, thirdReading(time.now)));
    pool.bind(scope, [primary]);
    send('first', reading(time.now));
    const pending = pool.acquireTurn(turn(third));
    const competing = pool.acquireTurn(turn(other, 'other'));
    const lease = await pending;
    await expect(competing).rejects.toBeInstanceOf(SerialBucketContentionError);
    await expect(competing).rejects.toMatchObject({ reason: 'busy_rejected', holderId: 'run' });
    await expect(pool.acquireTurn(turn(third))).rejects.toEqual(error('ERR_POOL_CONFLICT'));
    expect((await take()).release().kind).toBe('kept');
    expect(Object.isFrozen(lease.pin)).toBe(true);
    const first = lease.release();
    expect(Object.isFrozen(first)).toBe(true);
    const next = await pool.acquireTurn(turn(other));
    expect(lease.release()).toBe(first);
    expect(lease.pin.isHeld()).toBe(false);
    expect(next.pin.isHeld()).toBe(true);
    expect(serialMutex.getState()).toMatchObject({ locked: true, holderId: 'run', maxConcurrency: 1 });
    next.release();
    expect((await pool.acquireTurn(turn(third))).release().kind).toBe('kept');
    expect(serialMutex.getState().locked).toBe(false);
  });

  it('makes runId unique only while held on the same target', async () => {
    const { pool, time, send, take } = setup();
    pool.bind(scope, [primary]);
    send('first', reading(time.now));
    const first = await take();
    await expect(take()).rejects.toEqual(error('ERR_POOL_CONFLICT'));
    first.release();
    const next = await take();
    first.release();
    expect(next.pin.isHeld()).toBe(true);
    next.release();
  });
});

describe('A08 · admission and cleanup', () => {
  it('CR1-F4 uses one signal snapshot for admission and callback execution', async () => {
    const { pool, serialMutex } = setupSerial();
    const controller = new AbortController();
    let reads = 0;
    const request: PoolTurn = Object.defineProperty(Object.create(turn(third)), 'signal', {
      get: () => ++reads === 1 ? controller.signal : AbortSignal.abort(),
    });
    const result = await pool.withTurn(request, async pin => pin.accountId);
    expect(result.value).toBe('serial');
    expect(reads).toBe(1);
    expect(serialMutex.getState().locked).toBe(false);
  });

  it('validates options, runId and callback before attempting a lock', async () => {
    for (const maxTelemetryAgeMs of [0, -1, NaN, Infinity]) {
      expect(() => setup(maxTelemetryAgeMs)).toThrow(error('ERR_POOL_INVALID'));
    }
    for (const serialMutex of [null, {}, Object.assign(new SerialBucketMutex(), { acquire: null })]) {
      expect(() => new AccountPool({ serialMutex: serialMutex as SerialBucketMutex })).toThrow(error('ERR_POOL_INVALID'));
    }
    expect(() => new AccountPool({ serialMutex: new SerialBucketMutex(), clock: null as never }))
      .toThrow(error('ERR_POOL_INVALID'));
    const actions: string[] = [];
    const { pool } = setupSerial(new SerialBucketMutex({ auditSink: event => { actions.push(event.action); } }));
    for (const runId of ['ab', 'a b', 'bad\n', 'x'.repeat(129), 123]) {
      await expect(pool.acquireTurn(turn(third, runId as string))).rejects.toEqual(error('ERR_POOL_INVALID'));
    }
    await expect(pool.withTurn(turn(third), null as never)).rejects.toEqual(error('ERR_POOL_INVALID'));
    await expect(pool.acquireTurn({ ...turn(third), signal: {} as AbortSignal })).rejects.toEqual(error('ERR_POOL_INVALID'));
    const signal = AbortSignal.abort();
    await expect(pool.acquireTurn({ ...turn(third), signal })).rejects.toEqual(error('ERR_POOL_ABORTED'));
    expect(actions).toEqual([]);
    for (const id of ['a:_', 'x'.repeat(128)]) (await pool.acquireTurn(turn(third, id))).release();
    expect(actions).toEqual(['acquired', 'released', 'acquired', 'released']);
  });

  it('maps queue_aborted from the real mutex when cancelled at lock entry', async () => {
    const controller = new AbortController();
    class CancelAtEntry extends SerialBucketMutex {
      override acquire(options: Parameters<SerialBucketMutex['acquire']>[0]) {
        controller.abort();
        return super.acquire(options);
      }
    }
    const { pool, serialMutex } = setupSerial(new CancelAtEntry());
    await expect(pool.acquireTurn({ ...turn(third), signal: controller.signal })).rejects.toEqual(error('ERR_POOL_ABORTED'));
    expect(serialMutex.getState().locked).toBe(false);
  });

  it.each([
    ['cancel', 'ERR_POOL_ABORTED'], ['breach', 'ERR_POOL_NO_STANDBY'],
    ['lost', 'ERR_POOL_INVALID'], ['clock', 'ERR_POOL_INVALID'], ['stale', 'ERR_POOL_STALE'],
  ] as const)('rechecks %s after await and leaves no lock', async (change, code) => {
    const { pool, serialMutex, time } = setupSerial();
    const controller = new AbortController();
    const pending = pool.acquireTurn({ ...turn(third), signal: controller.signal });
    expect(serialMutex.getState().locked).toBe(true);
    if (change === 'cancel') controller.abort();
    if (change === 'breach') pool.ingest(third, 'serial', batch(++time.now, thirdReading(time.now, 95)));
    if (change === 'lost') serialMutex.forceRelease('run', 'revoke');
    if (change === 'clock') time.now = NaN;
    if (change === 'stale') time.now += 60_000;
    await expect(pending).rejects.toEqual(error(code));
    expect(serialMutex.getState().locked).toBe(false);
  });

  it('captures the request before awaiting and fails closed on a bad clock, even during release', async () => {
    const { pool, serialMutex, time } = setupSerial();
    const request = { ...turn(third) };
    const pending = pool.acquireTurn(request);
    Object.assign(request, turn(codex, 'other'));
    const lease = await pending;
    expect(lease.pin).toMatchObject({ driverId: 'agy', providerFamily: '3p', runId: 'run' });
    const now = time.now;
    time.now = Infinity;
    expect(lease.release()).toMatchObject({ kind: 'blocked', error: { code: 'ERR_POOL_INVALID' } });
    expect(serialMutex.getState().locked).toBe(false);
    pool.ingest(third, 'serial', batch(now, thirdReading(now)));
    time.now = now + 1;
    await expect(pool.acquireTurn(turn(third))).rejects.toEqual(error('ERR_POOL_INVALID'));
    pool.ingest(third, 'serial', batch(time.now, thirdReading(time.now)));
    expect((await pool.acquireTurn(turn(third))).release().kind).toBe('kept');
  });

  it('propagates both sync and async failures and keeps the lock until the callback settles', async () => {
    const { pool, serialMutex } = setupSerial();
    const failure = new Error('turn failed');
    await expect(pool.withTurn(turn(third), () => { throw failure; })).rejects.toBe(failure);
    expect(serialMutex.getState().locked).toBe(false);
    const started = deferred<TurnPin>();
    const done = deferred<void>();
    const controller = new AbortController();
    const pending = pool.withTurn({ ...turn(third), signal: controller.signal }, async pin => {
      started.resolve(pin);
      await done.promise;
    });
    const held = await started.promise;
    controller.abort();
    expect(held.isHeld()).toBe(true);
    await expect(pool.acquireTurn(turn(third, 'other'))).rejects.toMatchObject({ reason: 'busy_rejected' });
    done.reject(failure);
    await expect(pending).rejects.toBe(failure);
    expect(held.isHeld()).toBe(false);
    expect(serialMutex.getState().locked).toBe(false);
    expect((await pool.acquireTurn(turn(third))).release().kind).toBe('kept');
  });

  it('checks cancellation between admission and callback, then frees the runId', async () => {
    const { pool, send, time, take } = setup();
    pool.bind(scope, [primary]);
    send('first', reading(time.now));
    const controller = new AbortController();
    let started = false;
    const pending = pool.withTurn({ ...turn(), signal: controller.signal }, async () => { started = true; });
    controller.abort();
    await expect(pending).rejects.toEqual(error('ERR_POOL_ABORTED'));
    expect(started).toBe(false);
    expect((await take()).release().kind).toBe('kept');
  });
});
