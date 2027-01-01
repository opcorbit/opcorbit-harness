import { once } from 'node:events';
import { createConnection } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  AutomationSchedulerDaemon,
  InMemoryLeaseStore,
  PLANE1,
  Plane1AutomationRuntime,
  SingleActiveLeaseCoordinator,
  VirtualClock,
  createSignedCutoverReceipt,
  type ScheduledJobInvocation,
  type TimerHandle,
} from '../src/index.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

class TrackingClock extends VirtualClock {
  readonly activeTimers = new Set<TimerHandle>();

  override setTimeout(fn: () => void, delayMs: number): TimerHandle {
    const handle = super.setTimeout(() => {
      this.activeTimers.delete(handle);
      fn();
    }, delayMs);
    this.activeTimers.add(handle);
    return handle;
  }

  override clearTimeout(handle: TimerHandle): void {
    this.activeTimers.delete(handle);
    super.clearTimeout(handle);
  }
}

describe('scheduler sleep, skew and lifecycle', () => {
  it.each([
    {
      name: '400 days across local midnight',
      zone: 'Asia/Shanghai',
      expression: '0 0 * * *',
      start: '2026-10-30T15:30:00Z',
      sleepMs: 400 * DAY_MS + 2 * 60 * MINUTE_MS,
      wakeSlot: '2027-12-04T16:00:00.000Z',
      skippedSlots: 401,
      nextSlot: '2027-12-05T16:00:00.000Z',
    },
    {
      name: 'spring-forward skips the nonexistent 02:30',
      zone: 'America/New_York',
      expression: '30 2 * * *',
      start: '2026-03-07T05:00:00Z',
      sleepMs: 2 * DAY_MS + 3 * 60 * MINUTE_MS,
      wakeSlot: '2026-03-09T06:30:00.000Z',
      skippedSlots: 2,
      nextSlot: '2026-03-10T06:30:00.000Z',
    },
    {
      name: 'fall-back counts the repeated 01:30 once',
      zone: 'America/New_York',
      expression: '30 1 * * *',
      start: '2026-10-31T04:00:00Z',
      sleepMs: DAY_MS + 3 * 60 * MINUTE_MS,
      wakeSlot: '2026-11-01T05:30:00.000Z',
      skippedSlots: 2,
      nextSlot: '2026-11-02T06:30:00.000Z',
    },
    {
      name: 'fall-back with a 30-minute offset change',
      zone: 'Australia/Lord_Howe',
      expression: '45 1 * * *',
      start: '2026-04-03T13:00:00Z',
      sleepMs: DAY_MS + 3 * 60 * MINUTE_MS,
      wakeSlot: '2026-04-04T14:45:00.000Z',
      skippedSlots: 2,
      nextSlot: '2026-04-05T15:15:00.000Z',
    },
  ])('coalesces and skips across $name despite concurrent wake and stale ticks', async (scenario) => {
    const clock = new TrackingClock(scenario.start);
    const invocations: ScheduledJobInvocation[] = [];
    const scheduler = new AutomationSchedulerDaemon({
      clock,
      defaultGraceWindowMs: 10_000,
      onDispatch: (invocation) => { invocations.push(invocation); },
    });

    for (const policy of ['coalesce_once', 'skip'] as const) {
      scheduler.registerJob({
        plane: PLANE1,
        jobId: policy,
        misfirePolicy: policy,
        schedule: { kind: 'cron', expression: scenario.expression, timezone: scenario.zone },
      });
    }

    try {
      await scheduler.start();
      expect(clock.activeTimers.size).toBe(1);
      clock.simulateSleep(scenario.sleepMs);
      const wakeTime = clock.now();
      clock.flushDueTimers();
      await Promise.all([
        scheduler.notifyWake(),
        scheduler.tick(wakeTime - scenario.sleepMs),
        scheduler.notifyWake(),
        scheduler.tick(wakeTime - MINUTE_MS),
      ]);

      expect(invocations).toEqual([expect.objectContaining({
        jobId: 'coalesce_once',
        scheduledSlotIso: scenario.wakeSlot,
        coalescedCount: scenario.skippedSlots - 1,
        triggerSource: 'wake_catchup',
      })]);
      expect(scheduler.getAuditEvents().filter(({ kind }) => kind === 'wake_detected')).toHaveLength(1);
      expect(scheduler.getAuditEvents().filter(({ kind }) => kind === 'slot_skipped_misfire')).toEqual([
        expect.objectContaining({ jobId: 'skip', detail: expect.objectContaining({
          skippedCount: scenario.skippedSlots,
          latestSlotIso: scenario.wakeSlot,
        }) }),
      ]);

      const nextSlot = Date.parse(scenario.nextSlot);
      clock.simulateSleep(nextSlot - wakeTime);
      await Promise.all([scheduler.tick(), scheduler.notifyWake(nextSlot - 1), scheduler.tick()]);
      expect(invocations.slice(1)).toEqual(['coalesce_once', 'skip'].map((jobId) =>
        expect.objectContaining({ jobId, scheduledSlotIso: scenario.nextSlot, triggerSource: 'cron' })));
      expect(new Set(invocations.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    } finally {
      await scheduler.stop();
    }

    expect(clock.activeTimers.size).toBe(0);
    clock.advanceBy(DAY_MS);
    expect(invocations).toHaveLength(3);
  });

  it('joins all stops while a loopback health socket drains and immediately restarts once', async () => {
    const clock = new TrackingClock('2026-01-01T00:00:00Z');
    const scheduler = new AutomationSchedulerDaemon({
      clock,
      healthServer: { port: 0 },
      onDispatch: () => undefined,
    });
    let socket: ReturnType<typeof createConnection> | undefined;

    try {
      const starts = [scheduler.start(), scheduler.start(), scheduler.start()];
      expect.soft(starts[1]).toBe(starts[0]);
      await Promise.all(starts);
      const port = scheduler.getBoundHealthPort();
      if (port === null) throw new Error('Health server did not bind');
      expect(clock.activeTimers.size).toBe(1);

      socket = createConnection({ host: '127.0.0.1', port });
      await once(socket, 'connect');
      const response = once(socket, 'data');
      // The first response confirms the server received the write with the incomplete request behind it.
      socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\nGET /healthz HTTP/1.1\r\nHost: localhost\r\n');
      const [chunk] = await response;
      expect(String(chunk)).toMatch(/^HTTP\/1\.1 200 /);

      const firstStop = scheduler.stop();
      const secondStop = scheduler.stop();
      const joined = Promise.all([firstStop, secondStop]);
      expect.soft(secondStop).toBe(firstStop);
      await setImmediate();
      expect(scheduler.getHealthStatus().status).toBe('draining');
      await expect(scheduler.start()).rejects.toThrow('Cannot start scheduler while draining');
      expect(clock.activeTimers.size).toBe(0);

      const closed = once(socket, 'close');
      socket.destroy();
      await Promise.all([closed, joined]);
      expect(scheduler.getHealthStatus().status).toBe('stopped');

      await Promise.all([scheduler.start(), scheduler.start(), scheduler.start()]);
      expect(scheduler.getHealthStatus().status).toBe('running');
      expect(scheduler.getBoundHealthPort()).toBeGreaterThan(0);
      expect(clock.activeTimers.size).toBe(1);
    } finally {
      socket?.destroy();
      await scheduler.stop();
    }

    for (const kind of ['daemon_started', 'daemon_draining', 'daemon_stopped']) {
      expect(scheduler.getAuditEvents().filter((event) => event.kind === kind)).toHaveLength(2);
    }
    expect(clock.activeTimers.size).toBe(0);
  });

  it('drains a health bind still in progress and releases its listener', async () => {
    const clock = new TrackingClock('2026-01-01T00:00:00Z');
    const scheduler = new AutomationSchedulerDaemon({
      clock,
      healthServer: { port: 0 },
      onDispatch: () => undefined,
    });

    try {
      const healthBinding = scheduler.start();
      const stop = scheduler.stop();
      await Promise.all([healthBinding, stop]);
      expect(scheduler.getHealthStatus().status).toBe('stopped');
      expect(scheduler.getBoundHealthPort()).toBeNull();
      expect(clock.activeTimers.size).toBe(0);
      await scheduler.start();
      expect(scheduler.getBoundHealthPort()).toBeGreaterThan(0);
    } finally {
      await scheduler.stop();
    }

    expect(scheduler.getBoundHealthPort()).toBeNull();
    expect(clock.activeTimers.size).toBe(0);
  });
});

describe('delivery fault recovery through the runtime and lease store', () => {
  it('records rate-limit and timeout failures beside a successful job and recovers at the next slot', async () => {
    const clock = new TrackingClock('2026-01-01T00:00:00Z');
    const store = new InMemoryLeaseStore();
    const fixtureSigner = ['runtime', 'unit', 'fixture', 'cutover'].join('-');
    const coordinator = new SingleActiveLeaseCoordinator({ clock, store, cutoverReceiptSigningSecret: fixtureSigner });
    const calls: Array<{ job: string; slot: number }> = [];
    const outcomes: string[] = [];
    const initialSlot = clock.now();
    const faults: Readonly<Record<string, string>> = {
      'rate-limited': '429 Too Many Requests',
      'timed-out': 'ETIMEDOUT',
    };
    const timeoutMs = 25;
    const timeoutStarted = Promise.withResolvers<void>();
    const healthyFinished = Promise.withResolvers<void>();
    const healthyJob = 'healthy';
    const jobs = [...Object.keys(faults), healthyJob];
    const runtime = new Plane1AutomationRuntime({
      holderId: 'delivery-worker',
      leaseCoordinator: coordinator,
      schedulerOptions: { clock },
      onExecuteScheduled: async ({ jobId, scheduledSlotMs }) => {
        calls.push({ job: jobId, slot: scheduledSlotMs });
        const failure = scheduledSlotMs === initialSlot ? faults[jobId] : undefined;
        if (!failure) return;
        if (jobId === 'timed-out') {
          const timeout = new Promise<never>((_, reject) => {
            clock.setTimeout(() => reject(new Error(failure)), timeoutMs);
          });
          timeoutStarted.resolve();
          await timeout;
        }
        throw new Error(failure);
      },
      onLeaseOutcome: (jobId, result) => {
        outcomes.push(`${jobId}:${result.outcome}`);
        if (jobId === healthyJob) healthyFinished.resolve();
      },
    });
    for (const jobId of jobs) {
      await coordinator.registerJob({
        plane: PLANE1,
        jobId,
        displayName: jobId,
        scheduleKind: 'cron',
        cronExpression: '* * * * *',
        timezone: 'UTC',
        initialOwnerPlane: 'ooh_plane1',
        cutoverApprovalReceipt: createSignedCutoverReceipt(fixtureSigner, {
          jobId,
          approvedBy: 'fixture-reviewer',
          nowMs: clock.now(),
        }),
      });
      runtime.scheduler.registerJob({
        plane: PLANE1,
        jobId,
        schedule: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
      });
    }

    try {
      const start = runtime.start();
      await Promise.all([timeoutStarted.promise, healthyFinished.promise]);
      const reader = new SingleActiveLeaseCoordinator({ store, clock });
      expect(await reader.listRuns('timed-out')).toEqual([expect.objectContaining({ status: 'running' })]);
      expect(await reader.listRuns(healthyJob)).toEqual([expect.objectContaining({ status: 'succeeded' })]);
      clock.advanceBy(timeoutMs);
      await start;
      for (const job of jobs) {
        const failure = faults[job];
        expect(outcomes).toContain(`${job}:${failure ? 'failed' : 'succeeded'}`);
        expect(await reader.listRuns(job)).toEqual([expect.objectContaining({
          status: failure ? 'failed' : 'succeeded',
          errorMessage: failure ?? null,
        })]);
      }
      expect(calls).toHaveLength(3);

      clock.simulateSleep(MINUTE_MS - timeoutMs - 1);
      clock.flushDueTimers();
      await Promise.all([runtime.scheduler.tick(), runtime.scheduler.notifyWake()]);
      expect(calls).toHaveLength(3);
      expect(clock.activeTimers.size).toBe(1);

      clock.advanceBy(1);
      await runtime.scheduler.tick();
      expect(calls.slice(3)).toEqual(jobs.map((job) => ({ job, slot: initialSlot + MINUTE_MS })));
      for (const job of jobs) {
        const runs = await reader.listRuns(job);
        expect(runs).toHaveLength(2);
        expect(runs).toEqual(expect.arrayContaining([
          expect.objectContaining({ status: 'succeeded', errorMessage: null }),
          expect.objectContaining({ status: faults[job] ? 'failed' : 'succeeded', errorMessage: faults[job] ?? null }),
        ]));
        expect(new Set(runs.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
      }
    } finally {
      await runtime.stop();
    }

    expect(clock.activeTimers.size).toBe(0);
  });
});
