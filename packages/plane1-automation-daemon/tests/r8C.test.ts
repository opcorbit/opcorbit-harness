import { describe, expect, it } from 'vitest';
import {
  AutomationSchedulerDaemon,
  type PersistedJobSnapshot,
  type ScheduledJobDefinition,
  type ScheduledJobInvocation,
  type SchedulerStateSnapshot,
} from '../src/scheduler.js';
import { PLANE1, VirtualClock, type MisfirePolicy } from '../src/types.js';

const minute = 60_000;
const epoch = Date.parse('2026-01-02T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function cron(expression = '* * * * *', jobId = 'cron'): ScheduledJobDefinition {
  return { jobId, plane: PLANE1, schedule: { kind: 'cron', expression, timezone: 'UTC' } };
}

function oneShot(runAt: number, jobId = 'one'): ScheduledJobDefinition {
  return { jobId, plane: PLANE1, schedule: { kind: 'one_shot', runAt: iso(runAt) } };
}

function fixture(at = epoch, options: { policy?: MisfirePolicy; grace?: number } = {}) {
  const clock = new VirtualClock(at);
  const calls: ScheduledJobInvocation[] = [];
  const daemon = new AutomationSchedulerDaemon({
    clock,
    defaultGraceWindowMs: options.grace,
    defaultMisfirePolicy: options.policy,
    onDispatch: (invocation) => { calls.push(invocation); },
  });
  return {
    daemon,
    calls,
    async tickAt(time: number) {
      clock.advanceBy(time - clock.now());
      await daemon.tick();
    },
  };
}

function job(snapshot: SchedulerStateSnapshot, jobId: string): PersistedJobSnapshot {
  const state = snapshot.jobs.find((entry) => entry.jobId === jobId);
  if (!state) {
    throw new Error(`No snapshot entry for ${jobId}`);
  }
  return state;
}

function observedRun({
  jobId, scheduledSlotMs, firedAtMs, triggerSource, idempotencyKey,
  coalescedCount, coalescedSlotIsos,
}: ScheduledJobInvocation) {
  return {
    jobId, scheduledSlotMs, firedAtMs, triggerSource, idempotencyKey,
    coalescedCount, coalescedSlotIsos,
  };
}

function expectedRun(
  jobId: 'cron' | 'one',
  slot: number,
  firedAt: number,
  triggerSource: ScheduledJobInvocation['triggerSource'],
  coalescedSlot?: number,
) {
  const kind = jobId === 'cron' ? 'cron' : 'one_shot';
  return {
    jobId,
    scheduledSlotMs: slot,
    firedAtMs: firedAt,
    triggerSource,
    idempotencyKey: `plane1:${kind}:${jobId}:${iso(slot)}`,
    coalescedCount: coalescedSlot === undefined ? 0 : 1,
    coalescedSlotIsos: coalescedSlot === undefined ? [] : [iso(coalescedSlot)],
  };
}

describe('R8C scheduler restart and restore', () => {
  it('control: dispatches only due slots and keeps equal ticks idempotent', async () => {
    const { daemon, calls, tickAt } = fixture(epoch + 1);
    daemon.registerJob(cron());
    daemon.registerJob(oneShot(epoch + minute));

    await daemon.tick();
    expect(calls).toEqual([]);
    await tickAt(epoch + minute);
    await daemon.tick();
    await tickAt(epoch + 2 * minute);

    expect(calls.map(observedRun)).toEqual([
      expectedRun('cron', epoch + minute, epoch + minute, 'cron'),
      expectedRun('one', epoch + minute, epoch + minute, 'one_shot'),
      expectedRun('cron', epoch + 2 * minute, epoch + 2 * minute, 'cron'),
    ]);
  });

  it('control: restores valid persisted state into a cold daemon and runs fresh slots', async () => {
    const source = fixture(epoch + 1);
    const definitions = [cron(), oneShot(epoch + minute), oneShot(epoch + 2 * minute, 'next')];
    for (const definition of definitions) {
      source.daemon.registerJob(definition);
    }
    await source.tickAt(epoch + minute);
    const snapshot = source.daemon.exportState();

    const restarted = fixture(epoch + minute);
    for (const definition of definitions) {
      restarted.daemon.registerJob(definition);
    }
    restarted.daemon.restoreState(snapshot);
    expect(restarted.daemon.exportState()).toEqual(snapshot);
    await restarted.daemon.start();
    await restarted.tickAt(epoch + 2 * minute);
    await restarted.daemon.stop();

    expect(restarted.calls.map(({ jobId, scheduledSlotMs }) => [jobId, scheduledSlotMs]))
      .toEqual([['cron', epoch + 2 * minute], ['next', epoch + 2 * minute]]);
  });

  it('regression: keeps completed one_shot jobs terminal after replaying an earlier snapshot', async () => {
    const { daemon, calls, tickAt } = fixture();
    const runAt = epoch + minute;
    daemon.registerJob(oneShot(runAt));
    const earlier = daemon.exportState();

    await tickAt(runAt);
    expect(calls.map(observedRun)).toEqual([expectedRun('one', runAt, runAt, 'one_shot')]);
    daemon.restoreState(earlier);
    await daemon.tick();
    await daemon.notifyWake();

    expect(calls.map(observedRun)).toEqual([expectedRun('one', runAt, runAt, 'one_shot')]);
    expect(job(daemon.exportState(), 'one')).toEqual({
      jobId: 'one',
      completed: true,
      completedAtMs: runAt,
      lastScheduledSlotMs: runAt,
      executedSlotKeys: [`plane1:one_shot:one:${iso(runAt)}`],
    });
  });

  it('regression: retains a skipped terminal one_shot and skipped cron cursor without execution keys', async () => {
    const { daemon, calls, tickAt } = fixture(epoch + 1, { policy: 'skip', grace: 0 });
    daemon.registerJob(cron());
    daemon.registerJob(oneShot(epoch + minute));
    const earlier = daemon.exportState();

    const late = epoch + minute + 1;
    await tickAt(late);
    const advanced = daemon.exportState();
    expect(advanced.jobs.map((state) => state.executedSlotKeys)).toEqual([[], []]);
    daemon.restoreState(earlier);
    await daemon.tick();
    expect(daemon.exportState()).toEqual(advanced);
    expect(daemon.getAuditEvents().filter(({ kind }) => kind === 'slot_skipped_misfire'))
      .toHaveLength(2);
    expect(calls).toEqual([]);

    await tickAt(epoch + 2 * minute);
    expect(calls.map(observedRun))
      .toEqual([expectedRun('cron', epoch + 2 * minute, epoch + 2 * minute, 'cron')]);
  });

  it('regression: unions execution keys from partial snapshots independently of cursors', async () => {
    const source = fixture(epoch + 1);
    source.daemon.registerJob(cron());
    const empty = source.daemon.exportState();
    await source.tickAt(epoch + minute);
    await source.tickAt(epoch + 2 * minute);
    const [firstKey, secondKey] = job(source.daemon.exportState(), 'cron').executedSlotKeys;
    if (!firstKey || !secondKey) {
      throw new Error('Expected two keys from the two executed cron slots');
    }

    const target = fixture(epoch + 1);
    target.daemon.registerJob(cron());
    for (const key of [firstKey, secondKey, secondKey]) {
      target.daemon.restoreState({
        ...empty,
        jobs: [{ ...job(empty, 'cron'), executedSlotKeys: [key] }],
      });
    }
    await target.tickAt(epoch + minute);
    await target.tickAt(epoch + 2 * minute);
    expect(target.calls).toEqual([]);
    expect(target.daemon.getAuditEvents().filter(({ kind }) => kind === 'slot_duplicate_suppressed'))
      .toHaveLength(2);
    expect(job(target.daemon.exportState(), 'cron').executedSlotKeys).toEqual([firstKey, secondKey]);

    await target.tickAt(epoch + 3 * minute);
    expect(target.calls.map(observedRun))
      .toEqual([expectedRun('cron', epoch + 3 * minute, epoch + 3 * minute, 'cron')]);
  });

  it('regression: keeps completion time and cursor on partial restore and accepts later cron progress', async () => {
    const target = fixture(epoch + 1);
    const source = fixture(epoch + 1);
    for (const { daemon } of [target, source]) {
      daemon.registerJob(cron());
      daemon.registerJob(oneShot(epoch + minute));
    }
    const second = epoch + 2 * minute;
    await target.tickAt(second);
    await source.tickAt(epoch + minute);
    await source.tickAt(epoch + 3 * minute);
    target.daemon.restoreState(source.daemon.exportState());

    const state = target.daemon.exportState();
    expect(job(state, 'one').completedAtMs).toBe(second);
    expect(job(state, 'one').lastScheduledSlotMs).toBe(epoch + minute);
    expect(job(state, 'cron').lastScheduledSlotMs).toBe(epoch + 3 * minute);
    expect(new Set(job(state, 'cron').executedSlotKeys))
      .toEqual(new Set([1, 2, 3].map((n) => `plane1:cron:cron:${iso(epoch + n * minute)}`)));
    await target.tickAt(epoch + 4 * minute);
    expect(target.calls.map(({ scheduledSlotMs }) => scheduledSlotMs))
      .toEqual([second, epoch + minute, epoch + 4 * minute]);
  });

  it('regression: ignores earlier explicit ticks and a lagging clock at startup, then resumes', async () => {
    const source = fixture();
    await source.tickAt(epoch + 2 * minute);
    const restoredTime = epoch + 2 * minute;

    const target = fixture();
    target.daemon.registerJob(oneShot(epoch + minute));
    target.daemon.restoreState(source.daemon.exportState());
    await target.daemon.start();
    await target.daemon.notifyWake(epoch + minute);
    const rolledBack = target.daemon.getHealthStatus().lastTickAtIso;
    const dispatchedEarly = target.calls.length;
    await target.tickAt(restoredTime);
    await target.daemon.stop();

    expect(rolledBack).toBe(iso(restoredTime));
    expect(dispatchedEarly).toBe(0);
    expect(target.calls.map(observedRun))
      .toEqual([expectedRun('one', epoch + minute, restoredTime, 'one_shot')]);
  });

  it('regression: preserves a claimed slot when a restore overlaps the in-flight callback', async () => {
    const clock = new VirtualClock(epoch);
    const calls: ScheduledJobInvocation[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const daemon = new AutomationSchedulerDaemon({
      clock,
      onDispatch(invocation) {
        calls.push(invocation);
        entered.resolve();
        return release.promise;
      },
    });
    daemon.registerJob(oneShot(epoch));
    const earlier = daemon.exportState();

    const pending = daemon.tick();
    await entered.promise;
    daemon.restoreState(earlier);
    const queued = daemon.tick();
    release.resolve();
    await Promise.all([pending, queued]);

    expect(calls.map(observedRun)).toEqual([expectedRun('one', epoch, epoch, 'one_shot')]);
  });

  it('regression: compares 1024 distinct deterministic restart scenarios with calendar expectations', async () => {
    const timings = [2, 3, 5, 10].flatMap((periodMinutes) =>
      [0, 1_000, 8_000, 20_000].flatMap((oneOffset) =>
        [0, 5_000, 15_000, 30_000].flatMap((lag) =>
          [0, 2_000, 10_000, 20_000].map((grace) => ({ periodMinutes, oneOffset, lag, grace })),
        ),
      ),
    );
    const policies: readonly MisfirePolicy[] = ['coalesce_once', 'skip'];
    const scenarios = timings.flatMap((timing) => policies.flatMap((policy) =>
      [false, true].map((prefix) => ({ ...timing, policy, prefix })),
    ));
    const unique = new Set<string>();
    const examples: unknown[] = [];
    let mismatches = 0;

    for (const { periodMinutes, oneOffset, lag, grace, policy, prefix } of scenarios) {
      const expression = `*/${periodMinutes} * * * *`;
      const period = periodMinutes * minute;
      const [first, second, third] = [epoch + period, epoch + 2 * period, epoch + 3 * period] as const;
      const runAt = second + oneOffset;
      const replayAt = second + lag;
      const { daemon, calls, tickAt } = fixture(epoch + minute, { policy, grace });
      daemon.registerJob(cron(expression));
      daemon.registerJob(oneShot(runAt));
      if (prefix) {
        await tickAt(first);
      }
      const earlier = daemon.exportState();
      const signature = JSON.stringify([expression, runAt, replayAt, grace, policy, earlier.lastTickAtMs]);
      unique.add(signature);

      await tickAt(replayAt);
      daemon.restoreState(earlier);
      const restoredTick = daemon.exportState().lastTickAtMs;
      await Promise.all([daemon.tick(), daemon.tick()]);
      await tickAt(third);
      daemon.restoreState(earlier);
      await daemon.tick();

      // The UTC schedules divide an hour evenly, so these slots follow directly
      // from the calendar inputs. Compute the callback trace without scheduler helpers.
      const expected = [];
      if (prefix) {
        expected.push(expectedRun('cron', first, first, 'cron'));
      }
      if (policy === 'coalesce_once') {
        const ordinary = prefix && lag <= grace;
        expected.push(expectedRun('cron', second, replayAt, ordinary ? 'cron' : 'wake_catchup',
          prefix ? undefined : first));
      } else if (lag <= grace) {
        expected.push(expectedRun('cron', second, replayAt, 'cron'));
      }
      const oneFiredAt = replayAt >= runAt ? replayAt : third;
      const oneOnTime = oneFiredAt - runAt <= grace;
      const oneRun = expectedRun('one', runAt, oneFiredAt, oneOnTime ? 'one_shot' : 'wake_catchup');
      if (oneFiredAt === replayAt && (oneOnTime || policy === 'coalesce_once')) {
        expected.push(oneRun);
      }
      expected.push(expectedRun('cron', third, third, 'cron'));
      if (oneFiredAt === third && (oneOnTime || policy === 'coalesce_once')) {
        expected.push(oneRun);
      }

      const state = daemon.exportState();
      const actual = {
        restoredTick,
        finalTick: state.lastTickAtMs,
        cronCursor: job(state, 'cron').lastScheduledSlotMs,
        oneCompleted: job(state, 'one').completed,
        oneCompletedAt: job(state, 'one').completedAtMs,
        calls: calls.map(observedRun),
      };
      const want = {
        restoredTick: replayAt,
        finalTick: third,
        cronCursor: third,
        oneCompleted: true,
        oneCompletedAt: oneFiredAt,
        calls: expected,
      };
      if (JSON.stringify(actual) !== JSON.stringify(want)) {
        mismatches++;
        if (examples.length < 2) {
          examples.push({ signature, actual, want });
        }
      }
    }

    expect(unique.size).toBe(scenarios.length);
    expect(unique.size).toBeGreaterThanOrEqual(1024);
    console.log(`R8C_CASES=${unique.size}`);
    expect(mismatches, JSON.stringify(examples, null, 2)).toBe(0);
  });
});
