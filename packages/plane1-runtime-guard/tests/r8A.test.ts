import { describe, expect, it, vi } from 'vitest';
import {
  QuotaVelocityGuard,
  type CollectorHealthSnapshot,
} from '../src/quota-velocity-guard.ts';
import type { GuardAuditEvent, QuotaBucketReading, QuotaCollectionResult } from '../src/types.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const base = Date.parse('2026-12-28T12:00:00.000Z');
const windowMs = 5 * 60 * 60 * 1000;
const onePercent = windowMs / 100;
const iso = (time: number) => new Date(time).toISOString();

function reading(
  usedPercent: number,
  time: number,
  overrides: Partial<QuotaBucketReading> = {},
): Mutable<QuotaBucketReading> {
  return {
    bucketId: 'gemini-5h',
    providerFamily: 'gemini',
    sourceCli: 'agy',
    window: '5h',
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetAt: null,
    windowDurationMs: windowMs,
    collectedAt: iso(time),
    ...overrides,
  };
}

function collection(
  time: number,
  buckets: readonly QuotaBucketReading[] = [],
  overrides: Partial<QuotaCollectionResult> = {},
): Mutable<QuotaCollectionResult> {
  return {
    sourceCli: 'agy',
    status: 'ok',
    collectedAt: iso(time),
    latencyMs: 2,
    degradedReason: null,
    buckets,
    ...overrides,
  };
}

function deferredCollection() {
  let resolve!: (result: QuotaCollectionResult) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<QuotaCollectionResult>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const timeout = {
  status: 'timeout',
  latencyMs: 500,
  degradedReason: 'synthetic timeout',
} as const;

function dispatch(guard: QuotaVelocityGuard, nowMs = base, bucketId = 'gemini-5h') {
  return guard.evaluateDispatch({
    requestId: 'synthetic-dispatch',
    providerFamily: 'gemini',
    targetBucketIds: [bucketId],
    nowMs,
  });
}

describe('R8A quota observation ordering and ownership', () => {
  it('keeps a 95% hard block after a late 9% reading, even with a different reset', async () => {
    const guard = new QuotaVelocityGuard();
    const resetAt = iso(base + onePercent * 3);
    guard.recordReadings([reading(95, base, { resetAt })]);
    expect(dispatch(guard).decision).toBe('block_hard_cap');

    guard.recordReadings([reading(9, base - 1, { resetAt: iso(base + windowMs) })]);
    const { decision, serialLease } = await guard.evaluateAndAcquireDispatch({
      requestId: 'synthetic-dispatch',
      providerFamily: 'gemini',
      nowMs: base,
    });
    expect(decision).toMatchObject({
      allowed: false,
      decision: 'block_hard_cap',
      breachedBuckets: [{ usedPercent: 95, resetAt, collectedAt: iso(base) }],
      trafficLight: {
        overallLight: 'red',
        alerts: [expect.objectContaining({ code: 'HARD_CAP_90_BREACHED', bucketId: 'gemini-5h' })],
      },
    });
    expect(serialLease).toBeNull();
  });

  it('owns the accepted reading and keeps its timestamp for the next valid sample', () => {
    const guard = new QuotaVelocityGuard();
    const original = reading(95, base);
    guard.recordReadings([original]);
    Object.assign(original, {
      bucketId: 'codex-5h',
      providerFamily: 'codex',
      sourceCli: 'codex',
      usedPercent: 4,
      remainingPercent: 96,
      collectedAt: iso(base + windowMs),
      resetAt: iso(base + windowMs),
      windowDurationMs: 1,
    });

    expect(dispatch(guard)).toMatchObject({
      decision: 'block_hard_cap',
      breachedBuckets: [{
        bucketId: 'gemini-5h',
        providerFamily: 'gemini',
        sourceCli: 'agy',
        usedPercent: 95,
        remainingPercent: 5,
        collectedAt: iso(base),
        resetAt: null,
      }],
    });
    guard.recordReadings([reading(96, base + onePercent)]);
    expect(guard.getTrafficLightSnapshot(base + onePercent).buckets).toMatchObject([
      { bucketId: 'gemini-5h', usedPercent: 96, sampleBurstExcessPp: 0 },
    ]);
  });

  it('preserves the burst baseline through late, duplicate and malformed samples', () => {
    const guard = new QuotaVelocityGuard();
    const resetAt = iso(base + onePercent * 10);
    guard.recordReadings([reading(40, base, { resetAt }), reading(60, base + onePercent, { resetAt })]);
    expect(dispatch(guard, base + onePercent)).toMatchObject({
      decision: 'block_velocity_valve',
      breachedBuckets: [{ sampleBurstExcessPp: 19 }],
    });

    guard.recordReadings([
      reading(92, base + onePercent / 2, { resetAt }),
      reading(5, base + onePercent, { resetAt: iso(base + windowMs) }),
      reading(1, base, { collectedAt: 'invalid', resetAt }),
      reading(62, base + 2 * onePercent, { resetAt }),
    ]);
    expect(dispatch(guard, base + 2 * onePercent)).toMatchObject({
      decision: 'block_velocity_valve',
      breachedBuckets: [{
        usedPercent: 62,
        collectedAt: iso(base + 2 * onePercent),
        sampleBurstExcessPp: 20,
      }],
    });
  });

  it('compares timestamps by instant and keeps the first observation on a tie', () => {
    const guard = new QuotaVelocityGuard({ failClosedOnMissingTelemetry: true });
    guard.recordReadings([reading(4, base, { collectedAt: 'invalid' })]);
    expect(dispatch(guard).decision).toBe('block_no_bucket_telemetry');

    guard.recordReadings([
      reading(25, base),
      reading(96, base, { collectedAt: '2026-12-28T12:59:00.000+01:00' }),
      reading(97, base, { collectedAt: '2026-12-28T13:00:00.000+01:00' }),
    ]);
    expect(dispatch(guard)).toMatchObject({
      decision: 'allow',
      evaluatedBuckets: [{ usedPercent: 25, sampleBurstExcessPp: null, collectedAt: iso(base) }],
    });

    guard.recordReadings([reading(26, base, { collectedAt: '2026-12-28T11:03:00.000-01:00' })]);
    expect(dispatch(guard, base + onePercent)).toMatchObject({
      decision: 'allow',
      evaluatedBuckets: [{ usedPercent: 26, sampleBurstExcessPp: 0 }],
    });
  });

  it('allows recovery after a newer window and retains sharp-drop handling without reset metadata', () => {
    const guard = new QuotaVelocityGuard();
    const firstReset = base + onePercent * 5;
    const newTime = firstReset + onePercent;
    const newReset = iso(firstReset + windowMs);
    guard.recordReadings([
      reading(70, base - onePercent, { resetAt: iso(firstReset) }),
      reading(95, base, { resetAt: iso(firstReset) }),
    ]);
    expect(dispatch(guard).decision).toBe('block_hard_cap');

    guard.recordReadings([reading(5, newTime, { resetAt: newReset })]);
    expect(dispatch(guard, newTime)).toMatchObject({
      decision: 'allow',
      evaluatedBuckets: [{ usedPercent: 5, resetAt: newReset, sampleBurstExcessPp: null }],
    });
    guard.recordReadings([reading(23, newTime + onePercent)]);
    expect(dispatch(guard, newTime + onePercent)).toMatchObject({
      decision: 'block_velocity_valve',
      breachedBuckets: [{ sampleBurstExcessPp: 17 }],
    });
    guard.recordReadings([reading(9, newTime + 2 * onePercent)]);
    expect(dispatch(guard, newTime + 2 * onePercent)).toMatchObject({
      decision: 'allow',
      evaluatedBuckets: [{ usedPercent: 9, sampleBurstExcessPp: null }],
    });
  });

  it('uses the changed reset to clear history even when usage does not drop', () => {
    const guard = new QuotaVelocityGuard();
    const firstReset = base + onePercent;
    const newTime = firstReset + onePercent * 3;
    guard.recordReadings([
      reading(4, base, { resetAt: iso(firstReset) }),
      reading(7, newTime, { resetAt: iso(firstReset + windowMs) }),
    ]);
    expect(dispatch(guard, newTime)).toMatchObject({
      decision: 'allow',
      evaluatedBuckets: [{ usedPercent: 7, expectedPercent: 3, sampleBurstExcessPp: null }],
    });
  });

  it('orders collector health by CLI and bucket readings by bucket, with separate audit results', () => {
    const audits: GuardAuditEvent[] = [];
    const guard = new QuotaVelocityGuard({ auditSink: (event) => { audits.push(event); } });
    guard.ingestCollectionResult(collection(base, [reading(95, base)]));
    guard.ingestCollectionResult(collection(base - 1, [
      reading(9, base - 1),
      reading(12, base + 1, { bucketId: 'gemini-weekly', window: 'weekly' }),
    ], timeout));
    guard.ingestCollectionResult(collection(base - 2, [], {
      ...timeout, sourceCli: 'codex',
    }));
    guard.ingestCollectionResult(collection(base, [], timeout));
    guard.ingestCollectionResult(collection(base, [], { ...timeout, collectedAt: 'invalid' }));

    const snapshot = guard.getTrafficLightSnapshot(base + 1);
    expect(snapshot.collectors).toEqual([
      { sourceCli: 'agy', status: 'ok', collectedAt: iso(base), latencyMs: 2, degradedReason: null },
      { sourceCli: 'codex', collectedAt: iso(base - 2), ...timeout },
    ]);
    expect(snapshot.buckets).toMatchObject([
      { bucketId: 'gemini-5h', usedPercent: 95 },
      { bucketId: 'gemini-weekly', usedPercent: 12, collectedAt: iso(base + 1) },
    ]);
    expect(dispatch(guard, base + 1, 'gemini-weekly').decision).toBe('allow');
    expect(audits.map((event) => [event.action, event.details?.sourceCli]))
      .toEqual([['collector_degraded', 'codex']]);

    guard.ingestCollectionResult(collection(base + 1, [], timeout));
    guard.ingestCollectionResult(collection(base, []));
    expect(guard.getTrafficLightSnapshot(base + 1).collectors[0]).toMatchObject(timeout);
    guard.ingestCollectionResult(collection(base + 2, []));
    expect(guard.getTrafficLightSnapshot(base + 2).collectors[0]).toMatchObject({
      status: 'ok', degradedReason: null, collectedAt: iso(base + 2),
    });
  });

  it('detaches collector input and caller-visible health from later dispatch and alerts', () => {
    const guard = new QuotaVelocityGuard();
    const bucket = reading(9, base);
    const result = collection(base, [bucket]);
    guard.ingestCollectionResult(result);
    bucket.usedPercent = 99;
    result.collectedAt = iso(base - windowMs);
    Object.assign(result, timeout);
    const snapshot = guard.getTrafficLightSnapshot(base);
    expect(snapshot.buckets).toMatchObject([{ usedPercent: 9 }]);
    const exposed: Mutable<CollectorHealthSnapshot> = snapshot.collectors[0]!;
    Object.assign(exposed, timeout, { collectedAt: iso(base - windowMs) });

    guard.ingestCollectionResult(collection(base - 1, [], timeout));
    expect(dispatch(guard)).toMatchObject({
      decision: 'allow',
      trafficLight: {
        overallLight: 'green',
        alerts: [],
        collectors: [{
          sourceCli: 'agy', status: 'ok', collectedAt: iso(base), latencyMs: 2, degradedReason: null,
        }],
      },
    });
  });

  it('detaches even a mutated health output with no intervening collection', () => {
    const guard = new QuotaVelocityGuard();
    guard.ingestCollectionResult(collection(base, [], timeout));
    const exposed: Mutable<CollectorHealthSnapshot> =
      guard.getTrafficLightSnapshot(base).collectors[0]!;
    Object.assign(exposed, { status: 'ok', degradedReason: null, latencyMs: 0 });
    expect(guard.getTrafficLightSnapshot(base)).toMatchObject({
      overallLight: 'yellow',
      collectors: [timeout],
      alerts: [expect.objectContaining({ code: 'COLLECTOR_DEGRADED' })],
    });
  });

  it('orders overlapping refreshes and dates fallback failures to their poll start', async () => {
    const old = deferredCollection();
    const recent = deferredCollection();
    const oldest = deferredCollection();
    const queue = [oldest.promise, old.promise, recent.promise];
    const guard = new QuotaVelocityGuard({
      collectors: [{ sourceCli: 'agy', collect: () => queue.shift()! }],
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(base - 2);
      const rejecting = guard.refresh();
      vi.setSystemTime(base - 1);
      const slow = guard.refresh();
      vi.setSystemTime(base);
      const fast = guard.refresh();
      recent.resolve(collection(base, [reading(95, base)]));
      expect(await fast).toMatchObject({ overallLight: 'red', collectors: [{ status: 'ok' }] });

      const current = {
        overallLight: 'red',
        buckets: [{ usedPercent: 95, collectedAt: iso(base) }],
        collectors: [{ status: 'ok', collectedAt: iso(base) }],
      };
      vi.setSystemTime(base + 1);
      oldest.reject(new Error('synthetic poll failure'));
      expect.soft(await rejecting).toMatchObject(current);
      old.resolve(collection(base - 1, [reading(9, base - 1)], timeout));
      expect.soft(await slow).toMatchObject(current);
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches an independent decision and burst oracle over 1024 distinct synthetic histories', () => {
    const semanticInputs = new Set<string>();
    const mismatches: unknown[] = [];
    let mismatchCount = 0;
    const disturbances = [
      { gapPercent: 1, lateOffset: -onePercent, lateUsed: 9, badTime: false },
      { gapPercent: 2, lateOffset: onePercent, lateUsed: 99, badTime: false },
      { gapPercent: 4, lateOffset: 4 * onePercent, lateUsed: 6, badTime: false },
      { gapPercent: 7, lateOffset: 0, lateUsed: 98, badTime: true },
    ];

    for (let start = 40; start <= 70; start += 2) {
      for (let rise = 0; rise <= 30; rise += 2) {
        for (const { gapPercent, lateOffset, lateUsed, badTime } of disturbances) {
          const guard = new QuotaVelocityGuard();
          const latestTime = base + gapPercent * onePercent;
          const latestUsed = start + rise;
          const late = reading(lateUsed, base + lateOffset, {
            ...(badTime ? { collectedAt: 'invalid' } : {}),
            resetAt: iso(base + windowMs),
          });
          const signature = JSON.stringify([
            start, latestUsed, latestTime - base,
            late.usedPercent, badTime ? late.collectedAt : Date.parse(late.collectedAt) - base,
            Date.parse(late.resetAt!) - base,
          ]);
          semanticInputs.add(signature);
          guard.recordReadings([reading(start, base), reading(latestUsed, latestTime), late]);

          // With reset unknown, only the linear slope (gapPercent pp) offsets the observed rise.
          const excess = rise - gapPercent;
          const decision = latestUsed >= 90 ? 'block_hard_cap'
            : excess >= 15 ? 'block_velocity_valve' : 'allow';
          const light = decision !== 'allow' ? 'red'
            : latestUsed >= 75 || excess >= 10 ? 'yellow' : 'green';
          const expected = [latestUsed, iso(latestTime), excess, light, decision, decision === 'allow'];
          const observed = dispatch(guard, latestTime);
          const [bucket] = observed.evaluatedBuckets;
          const actual = [
            bucket?.usedPercent, bucket?.collectedAt, bucket?.sampleBurstExcessPp,
            bucket?.light, observed.decision, observed.allowed,
          ];
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            mismatchCount++;
            if (mismatches.length < 4) mismatches.push({ signature, expected, actual });
          }
        }
      }
    }

    expect(semanticInputs.size).toBe(1024);
    console.log(`R8A_CASES=${semanticInputs.size}`);
    expect({ mismatchCount, mismatches }).toEqual({ mismatchCount: 0, mismatches: [] });
  });
});
