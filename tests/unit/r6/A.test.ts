import type { SseEventFrame } from '@contracts/http-sse';
import { expect, it } from 'vitest';
import { ScopedCacheStore } from '../../../src/client-runtime/scoped-cache';
import {
  SseCursorTracker,
  type SseIngestOutcome,
} from '../../../src/client-runtime/sse-client';

type Position = readonly [seq: number, cursor: string | null];
const empty: Position = [0, null];
const cacheScope = { tenantId: 'tenant_synth', opportunityId: 'opp_synth' };
const secondScope = { tenantId: 'tenant_other', opportunityId: 'opp_other' };

function frame(seq: number, eventType: SseEventFrame['eventType'] = 'work.changed'): SseEventFrame {
  return {
    seq,
    cursor: `event-${seq}`,
    eventType,
    tenantId: cacheScope.tenantId,
    resourceId: cacheScope.opportunityId,
    resourceVersion: 1,
    policyEpoch: 1,
    controlEpoch: 1,
    authorizedVisibleCount: 1,
    projectionScope: 'caller_authorized_only',
    emittedAt: '2026-12-28T00:00:00.000Z',
  };
}

function applied(event: SseEventFrame): SseIngestOutcome {
  return { action: 'applied', frame: event, cursor: event.cursor };
}

function ignored(seq: number, lastSeq: number): SseIngestOutcome {
  return { action: 'ignored_duplicate_or_stale', seq, lastSeq };
}

function gap(expectedSeq: number, receivedSeq: number, lastCursor: string): SseIngestOutcome {
  return { action: 'gap_requires_snapshot_resync', expectedSeq, receivedSeq, lastCursor };
}

function position(tracker: SseCursorTracker): Position {
  return [tracker.currentSeq, tracker.currentCursor];
}

it('rejects the replay of applied seq 14 after seq 15 and a late snapshot at 12', () => {
  const tracker = new SseCursorTracker(new ScopedCacheStore());
  expect(tracker.ingestRaw(frame(13))).toEqual(applied(frame(13)));
  expect(tracker.ingestRaw(frame(14))).toEqual(applied(frame(14)));
  expect(tracker.ingestRaw(frame(15))).toEqual(applied(frame(15)));
  tracker.syncAfterSnapshot(12, 'late-snapshot');
  expect.soft(tracker.ingestRaw(frame(14))).toEqual(ignored(14, 15));
  expect.soft(tracker.ingestRaw(frame(13))).toEqual(ignored(13, 15));
  expect.soft(tracker.ingestRaw(frame(14))).toEqual(ignored(14, 15));
  expect.soft(position(tracker)).toEqual([15, 'event-15']);
});

it('preserves the accepted cursor for an equal snapshot, including an initial zero snapshot', () => {
  const tracker = new SseCursorTracker(new ScopedCacheStore());
  tracker.syncAfterSnapshot(0, 'initial-zero');
  expect(position(tracker)).toEqual([0, 'initial-zero']);
  tracker.syncAfterSnapshot(0, 'equal-zero');
  expect(position(tracker)).toEqual([0, 'initial-zero']);
  expect(tracker.ingestRaw(frame(1))).toEqual(applied(frame(1)));
  tracker.syncAfterSnapshot(1, 'equal-one');
  expect(position(tracker)).toEqual([1, 'event-1']);
});

it('ignores malformed snapshot sequence numbers in empty and active generations', () => {
  const tracker = new SseCursorTracker(new ScopedCacheStore());
  const invalid = [NaN, Infinity, -Infinity, -1, 15.5, Number.MAX_SAFE_INTEGER + 1];
  for (const seq of invalid) {
    tracker.syncAfterSnapshot(seq, 'bad-snapshot');
    expect.soft(position(tracker), `empty at ${seq}`).toEqual(empty);
    tracker.reset();
    expect(tracker.ingestRaw(frame(15))).toEqual(applied(frame(15)));
    tracker.syncAfterSnapshot(seq, 'bad-snapshot');
    expect.soft(position(tracker), `active at ${seq}`).toEqual([15, 'event-15']);
    expect.soft(tracker.ingestRaw(frame(16)), `next after ${seq}`).toEqual(applied(frame(16)));
    tracker.reset();
  }
});

it('ignores missing or empty snapshot cursors atomically', () => {
  const tracker = new SseCursorTracker(new ScopedCacheStore());
  tracker.syncAfterSnapshot(1, '');
  expect.soft(position(tracker)).toEqual(empty);
  tracker.syncAfterSnapshot(15, 'snapshot-15');
  tracker.syncAfterSnapshot(16, '');
  expect.soft(position(tracker)).toEqual([15, 'snapshot-15']);
  for (const invalidCursor of [null, undefined, 17]) {
    tracker.syncAfterSnapshot(17, invalidCursor as unknown as string);
    expect.soft(position(tracker)).toEqual([15, 'snapshot-15']);
  }
});

it('accepts the maximum safe sequence and rejects malformed frames without state changes', () => {
  const tracker = new SseCursorTracker(new ScopedCacheStore());
  const max = Number.MAX_SAFE_INTEGER;
  tracker.syncAfterSnapshot(max - 1, 'safe-snapshot');
  expect(position(tracker)).toEqual([max - 1, 'safe-snapshot']);
  expect(tracker.ingestRaw(frame(max))).toEqual(applied(frame(max)));
  expect(tracker.ingestRaw(frame(max))).toEqual(ignored(max, max));
  for (const seq of [NaN, Infinity, -1, 0, 1.5, max + 1]) {
    expect(() => tracker.ingestRaw(frame(seq))).toThrow();
    expect(position(tracker)).toEqual([max, `event-${max}`]);
  }
});

it('keeps forward snapshot recovery, low restart and immediate stale revocation working', () => {
  const cache = new ScopedCacheStore();
  const tracker = new SseCursorTracker(cache);
  cache.set(cacheScope, 'state', 'loaded');
  expect(tracker.ingestRaw(frame(15))).toEqual(applied(frame(15)));
  expect(tracker.ingestRaw(frame(18))).toEqual(gap(16, 18, 'event-15'));
  expect(position(tracker)).toEqual([15, 'event-15']);
  tracker.syncAfterSnapshot(17, 'ahead-snapshot');
  expect(position(tracker)).toEqual([17, 'ahead-snapshot']);
  expect(tracker.ingestRaw(frame(18))).toEqual(applied(frame(18)));
  tracker.reset();
  expect(position(tracker)).toEqual(empty);
  expect(cache.get(cacheScope, 'state')).toBe('loaded');
  tracker.syncAfterSnapshot(1, 'restart-snapshot');
  expect(position(tracker)).toEqual([1, 'restart-snapshot']);
  expect(tracker.ingestRaw(frame(2))).toEqual(applied(frame(2)));
  const revoked = frame(1, 'session.revoked');
  expect(tracker.ingestRaw(revoked)).toEqual({ action: 'revoked_cleared_screen', frame: revoked });
  expect(cache.size).toBe(0);
  expect(position(tracker)).toEqual(empty);
  expect(tracker.ingestRaw(frame(1))).toEqual(applied(frame(1)));
});

it('checks every deterministic interleaving against expected outcomes, cursor pairs and cache effects', () => {
  const seen = new Set<string>();
  let checked = 0;
  const starts = (['frame', 'snapshot'] as const).flatMap((bootstrap) =>
    [15, 14, 11, 0].flatMap((lateSeq) =>
      [true, false].map((staleFirst) => ({ bootstrap, lateSeq, staleFirst })),
    ),
  );
  const endings = [true, false].flatMap((revokeFirst) =>
    [-1, 0, 1, 4].map((revokeOffset) => ({ revokeFirst, revokeOffset })),
  );
  for (const { bootstrap, lateSeq, staleFirst } of starts) {
    for (const gapSeq of [20, 24]) {
      const recoveryPlans = [
        { seq: 15, replay: 'gap' },
        { seq: gapSeq - 1, replay: 'apply' },
        { seq: gapSeq, replay: 'ignore' },
        { seq: gapSeq + 1, replay: 'ignore' },
      ] as const;
      for (const recovery of recoveryPlans) {
        for (const { revokeFirst, revokeOffset } of endings) {
          const cache = new ScopedCacheStore();
          const tracker = new SseCursorTracker(cache);
          const observedClearSizes: number[] = [];
          cache.set(cacheScope, 'state', 'loaded');
          cache.set(secondScope, 'state', 'also loaded');
          cache.subscribeRevocation(() => observedClearSizes.push(cache.size));
          const trace: string[] = [];
          const label = () => trace.join(' → ');
          const check = (expected: Position) =>
            expect(position(tracker), label()).toEqual(expected);
          const push = (event: SseEventFrame, expected: SseIngestOutcome, after: Position) => {
            trace.push(`${event.eventType}:${event.seq}`);
            expect(tracker.ingestRaw(event), label()).toEqual(expected);
            check(after);
          };
          const snapshot = (seq: number, cursor: string, after: Position) => {
            trace.push(`snapshot:${seq}`);
            tracker.syncAfterSnapshot(seq, cursor);
            check(after);
          };
          const reset = () => {
            trace.push('reset');
            tracker.reset();
            check(empty);
          };

          if (bootstrap === 'frame') {
            push(frame(14), applied(frame(14)), [14, 'event-14']);
          } else {
            snapshot(14, 'bootstrap-14', [14, 'bootstrap-14']);
          }
          const at15 = [15, 'event-15'] as const;
          const pending = frame(gapSeq);
          push(frame(15), applied(frame(15)), at15);

          const offerLateSnapshot = () => {
            snapshot(lateSeq, 'late-snapshot', at15);
            push(frame(14), ignored(14, 15), at15);
          };
          if (staleFirst) offerLateSnapshot();
          push(pending, gap(16, gapSeq, 'event-15'), at15);
          if (!staleFirst) offerLateSnapshot();
          push(frame(15), ignored(15, 15), at15);

          const recoveryCursor = `recovery-${recovery.seq}`;
          const afterSnapshot: Position = recovery.replay === 'gap'
            ? at15
            : [recovery.seq, recoveryCursor];
          snapshot(recovery.seq, recoveryCursor, afterSnapshot);
          if (recovery.replay === 'gap') {
            push(pending, gap(16, gapSeq, 'event-15'), at15);
          } else if (recovery.replay === 'apply') {
            push(pending, applied(pending), [gapSeq, pending.cursor]);
          } else {
            push(pending, ignored(gapSeq, recovery.seq), afterSnapshot);
          }
          const next = frame(recovery.replay === 'apply' ? gapSeq + 1 : recovery.seq + 1);
          push(next, applied(next), [next.seq, next.cursor]);
          expect(cache.size, label()).toBe(2);
          expect(observedClearSizes, label()).toEqual([]);

          const revoke = (watermark: number) => {
            const event = frame(watermark + revokeOffset, 'session.revoked');
            push(event, { action: 'revoked_cleared_screen', frame: event }, empty);
            expect(cache.get(cacheScope, 'state'), label()).toBeUndefined();
            expect(cache.get(secondScope, 'state'), label()).toBeUndefined();
            expect(cache.generation, label()).toBe(1);
            expect(observedClearSizes, label()).toEqual([0]);
          };
          if (revokeFirst) {
            revoke(next.seq);
            snapshot(2, 'new-generation', [2, 'new-generation']);
            reset();
          } else {
            reset();
            expect(cache.size, label()).toBe(2);
            expect(cache.generation, label()).toBe(0);
            push(frame(2), applied(frame(2)), [2, 'event-2']);
            revoke(2);
          }
          push(frame(1), applied(frame(1)), [1, 'event-1']);

          const signature = label();
          expect(seen.has(signature), signature).toBe(false);
          seen.add(signature);
          checked += 1;
        }
      }
    }
  }
  expect(seen.size).toBe(checked);
  expect(checked).toBe(1024);
  console.log(`R6A_CASES=${checked}`);
});
