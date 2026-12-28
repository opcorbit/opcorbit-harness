import { afterEach, describe, expect, it } from 'vitest';
import {
  AutomationSchedulerDaemon,
  CronParseError,
  PLANE1,
  TemplateSanitizationError,
  VirtualClock,
  enumerateCronSlots,
  findLatestCronSlot,
  generateCloudflareTunnelTemplate,
  generateLaunchdPlist,
  generateTailscaleFunnelTemplate,
  getZonedDateTimeParts,
  parseCronExpression,
  type ScheduledJobInvocation,
} from '../src/index.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const activeDaemons: AutomationSchedulerDaemon[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop()!;
    await daemon.stop({ drainTimeoutMs: 500 });
  }
});

describe('R3-01 AutomationSchedulerDaemon & Cron Engine', () => {
  it('runs 2 daily Asia/Shanghai cron jobs + 1 one_shot over 14 virtual days with 5 simulated sleep/wake cycles (missed=0, duplicate=0)', async () => {
    // 2026-12-01 00:00:00 Asia/Shanghai (UTC+8)
    const startMs = Date.parse('2026-12-01T00:00:00+08:00');
    const endMs = Date.parse('2026-12-14T23:59:00+08:00');
    const clock = new VirtualClock(startMs);

    const invocations: ScheduledJobInvocation[] = [];
    const daemon = new AutomationSchedulerDaemon({
      clock,
      tickIntervalMs: MINUTE_MS,
      sleepDetectionThresholdMs: 5 * MINUTE_MS,
      defaultGraceWindowMs: MINUTE_MS,
      onDispatch: (invocation) => {
        invocations.push(invocation);
      },
    });

    daemon.registerJob({
      jobId: 'daily-morning-brief',
      plane: PLANE1,
      schedule: {
        kind: 'cron',
        expression: '30 8 * * *',
        timezone: 'Asia/Shanghai',
      },
      misfirePolicy: 'coalesce_once',
    });

    daemon.registerJob({
      jobId: 'daily-evening-digest',
      plane: PLANE1,
      schedule: {
        kind: 'cron',
        expression: '0 21 * * *',
        timezone: 'Asia/Shanghai',
      },
      misfirePolicy: 'coalesce_once',
    });

    daemon.registerJob({
      jobId: 'one-shot-release-check',
      plane: PLANE1,
      schedule: {
        kind: 'one_shot',
        runAt: '2026-12-06T14:00:00+08:00',
      },
      misfirePolicy: 'coalesce_once',
    });

    // 5 simulated sleep/wake windows spanning morning cron, evening cron, and the one_shot slot
    const sleepWindows: ReadonlyArray<{ startIso: string; durationMs: number }> = [
      // Sleep 1: straddles Day 2 morning 08:30
      { startIso: '2026-12-02T07:00:00+08:00', durationMs: 4 * HOUR_MS },
      // Sleep 2: straddles Day 4 evening 21:00
      { startIso: '2026-12-04T20:00:00+08:00', durationMs: 3 * HOUR_MS },
      // Sleep 3: straddles Day 6 one_shot 14:00
      { startIso: '2026-12-06T12:30:00+08:00', durationMs: 4 * HOUR_MS },
      // Sleep 4: straddles Day 9 morning 08:30 (long 8h lid-closed sleep)
      { startIso: '2026-12-09T02:00:00+08:00', durationMs: 8 * HOUR_MS },
      // Sleep 5: straddles Day 13 evening 21:00 (overnight 9h sleep waking at 05:30 before Day 14 08:30)
      { startIso: '2026-12-13T20:30:00+08:00', durationMs: 9 * HOUR_MS },
    ];

    const sleepStarts = new Map<number, number>(
      sleepWindows.map((w) => [Date.parse(w.startIso), w.durationMs]),
    );

    // Initial tick at Day 1 00:00
    await daemon.tick();

    let sleepWakeCount = 0;
    while (clock.now() < endMs) {
      const sleepDuration = sleepStarts.get(clock.now());
      if (sleepDuration !== undefined) {
        clock.simulateSleep(sleepDuration);
        sleepWakeCount += 1;
        await daemon.notifyWake();
        // Extra duplicate wake notification at identical timestamp must NOT double-trigger
        await daemon.notifyWake();
        continue;
      }

      // Advance by 1 minute normally
      clock.advanceBy(MINUTE_MS);
      await daemon.tick();
    }

    expect(sleepWakeCount).toBe(5);

    const morningRuns = invocations.filter(
      (inv) => inv.jobId === 'daily-morning-brief',
    );
    const eveningRuns = invocations.filter(
      (inv) => inv.jobId === 'daily-evening-digest',
    );
    const oneShotRuns = invocations.filter(
      (inv) => inv.jobId === 'one-shot-release-check',
    );

    // Exact expected counts: 14 daily morning + 14 daily evening + 1 one_shot = 29
    expect(morningRuns).toHaveLength(14);
    expect(eveningRuns).toHaveLength(14);
    expect(oneShotRuns).toHaveLength(1);
    expect(invocations).toHaveLength(29);

    // Verify 0 duplicate idempotency keys across all 29 dispatches
    const uniqueKeys = new Set(invocations.map((inv) => inv.idempotencyKey));
    expect(uniqueKeys.size).toBe(29);

    // Verify every single Asia/Shanghai calendar date Dec 01..Dec 14 fired at exact local clock
    const morningLocalKeys = morningRuns.map(
      (inv) => getZonedDateTimeParts(inv.scheduledSlotMs, 'Asia/Shanghai').wallClockKey,
    );
    const eveningLocalKeys = eveningRuns.map(
      (inv) => getZonedDateTimeParts(inv.scheduledSlotMs, 'Asia/Shanghai').wallClockKey,
    );
    for (let day = 1; day <= 14; day += 1) {
      const dd = String(day).padStart(2, '0');
      expect(morningLocalKeys).toContain(`2026-12-${dd}T08:30`);
      expect(eveningLocalKeys).toContain(`2026-12-${dd}T21:00`);
    }

    // Verify wake_catchup triggered on the exact sleep-straddled runs
    expect(oneShotRuns[0]!.triggerSource).toBe('wake_catchup');
    expect(
      getZonedDateTimeParts(oneShotRuns[0]!.scheduledSlotMs, 'Asia/Shanghai')
        .wallClockKey,
    ).toBe('2026-12-06T14:00');
    expect(
      morningRuns.filter((inv) => inv.triggerSource === 'wake_catchup'),
    ).toHaveLength(2);
    expect(
      eveningRuns.filter((inv) => inv.triggerSource === 'wake_catchup'),
    ).toHaveLength(2);

    // Verify 5 wake_detected audit events were recorded
    const wakeEvents = daemon
      .getAuditEvents()
      .filter((event) => event.kind === 'wake_detected');
    expect(wakeEvents).toHaveLength(5);

    // Verify one_shot is permanently marked completed
    const status = daemon.getHealthStatus();
    const oneShotSummary = status.jobs.find(
      (j) => j.jobId === 'one-shot-release-check',
    );
    expect(oneShotSummary?.completed).toBe(true);
    expect(oneShotSummary?.nextScheduledSlotIso).toBeNull();
  });

  it('prevents catch-up storms via coalesce_once when multiple slots pass during sleep', async () => {
    const startMs = Date.parse('2026-12-10T00:05:00+08:00');
    const clock = new VirtualClock(startMs);
    const invocations: ScheduledJobInvocation[] = [];

    const daemon = new AutomationSchedulerDaemon({
      clock,
      defaultGraceWindowMs: MINUTE_MS,
      onDispatch: (inv) => {
        invocations.push(inv);
      },
    });

    daemon.registerJob({
      jobId: 'hourly-health-check',
      plane: PLANE1,
      schedule: {
        kind: 'cron',
        expression: '0 * * * *',
        timezone: 'Asia/Shanghai',
      },
      misfirePolicy: 'coalesce_once',
    });

    await daemon.tick();
    // Sleep 5 hours across 01:00, 02:00, 03:00, 04:00, 05:00 (5 missed slots)
    clock.simulateSleep(5 * HOUR_MS + 10 * MINUTE_MS);
    await daemon.notifyWake();

    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.triggerSource).toBe('wake_catchup');
    expect(invocations[0]!.coalescedCount).toBe(4);
    expect(
      getZonedDateTimeParts(invocations[0]!.scheduledSlotMs, 'Asia/Shanghai')
        .wallClockKey,
    ).toBe('2026-12-10T05:00');

    const coalescedAudits = daemon
      .getAuditEvents()
      .filter((e) => e.kind === 'misfire_coalesced');
    expect(coalescedAudits).toHaveLength(1);
  });

  it('honors misfirePolicy=skip for both cron and one_shot jobs', async () => {
    const clock = new VirtualClock('2026-12-10T08:00:00+08:00');
    const invocations: ScheduledJobInvocation[] = [];

    const daemon = new AutomationSchedulerDaemon({
      clock,
      defaultGraceWindowMs: MINUTE_MS,
      onDispatch: (inv) => {
        invocations.push(inv);
      },
    });

    daemon.registerJob({
      jobId: 'skip-cron',
      plane: PLANE1,
      schedule: {
        kind: 'cron',
        expression: '30 8 * * *',
        timezone: 'Asia/Shanghai',
      },
      misfirePolicy: 'skip',
    });

    daemon.registerJob({
      jobId: 'skip-one-shot',
      plane: PLANE1,
      schedule: {
        kind: 'one_shot',
        runAt: '2026-12-10T08:45:00+08:00',
      },
      misfirePolicy: 'skip',
    });

    await daemon.tick();
    // Sleep 2 hours past both 08:30 and 08:45
    clock.simulateSleep(2 * HOUR_MS);
    await daemon.notifyWake();

    expect(invocations).toHaveLength(0);
    const skipped = daemon
      .getAuditEvents()
      .filter((e) => e.kind === 'slot_skipped_misfire');
    expect(skipped).toHaveLength(2);
  });

  it('deduplicates DST fall-back wall-clock slots in arbitrary IANA timezones and rejects malformed cron', () => {
    // 2026-11-01 is US DST fall-back in America/New_York (01:30 occurs twice in UTC)
    const parsed = parseCronExpression('30 1 * * *');
    const afterMs = Date.parse('2026-11-01T04:00:00Z'); // 00:00 EDT
    const upToMs = Date.parse('2026-11-01T08:00:00Z'); // 03:00 EST
    const slots = enumerateCronSlots(parsed, 'America/New_York', afterMs, upToMs);

    // Must schedule strictly ONCE despite the repeated 01:30 wall-clock minute
    expect(slots).toHaveLength(1);
    expect(
      getZonedDateTimeParts(slots[0]!, 'America/New_York').wallClockKey,
    ).toBe('2026-11-01T01:30');

    expect(() => parseCronExpression('* * * *')).toThrow(CronParseError);
    expect(() => parseCronExpression('60 * * * *')).toThrow(CronParseError);
    expect(() => parseCronExpression('*/0 * * * *')).toThrow(CronParseError);
    expect(() => parseCronExpression('10-5 * * * *')).toThrow(CronParseError);
  });

  it('preserves state across daemon restarts with zero duplicate replay', async () => {
    const clock = new VirtualClock('2026-12-10T08:29:00+08:00');
    const invocations: ScheduledJobInvocation[] = [];

    const makeDaemon = () =>
      new AutomationSchedulerDaemon({
        clock,
        onDispatch: (inv) => {
          invocations.push(inv);
        },
      });

    const d1 = makeDaemon();
    d1.registerJob({
      jobId: 'persisted-daily',
      plane: PLANE1,
      schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
    });
    await d1.tick();
    clock.advanceBy(MINUTE_MS);
    await d1.tick();
    expect(invocations).toHaveLength(1);

    const snapshot = d1.exportState();

    // Restart into a fresh daemon instance at the exact same timestamp
    const d2 = makeDaemon();
    d2.registerJob({
      jobId: 'persisted-daily',
      plane: PLANE1,
      schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
    });
    d2.restoreState(snapshot);
    await d2.tick();
    expect(invocations).toHaveLength(1);
  });

  it('serves loopback /healthz & /readyz HTTP probes and drains active runs on graceful stop()', async () => {
    let releaseRun!: () => void;
    let runStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      runStarted = resolve;
    });
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const clock = new VirtualClock('2026-12-10T08:29:00+08:00');
    let runFinished = false;

    const daemon = new AutomationSchedulerDaemon({
      clock,
      tickIntervalMs: 60_000,
      healthServer: { host: '127.0.0.1', port: 0 },
      onDispatch: async () => {
        runStarted();
        await runGate;
        runFinished = true;
      },
    });
    activeDaemons.push(daemon);

    daemon.registerJob({
      jobId: 'drain-test-job',
      plane: PLANE1,
      schedule: { kind: 'cron', expression: '30 8 * * *', timezone: 'Asia/Shanghai' },
    });

    await daemon.start();
    const port = daemon.getBoundHealthPort();
    expect(port).toBeTypeOf('number');

    const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status: string; plane: string };
    expect(healthJson.status).toBe('running');
    expect(healthJson.plane).toBe(PLANE1);

    // Trigger an in-flight job, initiate graceful stop(), confirm /readyz becomes 503 while draining
    clock.advanceBy(MINUTE_MS);
    const tickPromise = daemon.tick();
    await startedPromise;

    const stopPromise = daemon.stop({ drainTimeoutMs: 5_000 });
    const readyWhileDraining = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyWhileDraining.status).toBe(503);
    expect(runFinished).toBe(false);

    releaseRun();
    await Promise.all([tickPromise, stopPromise]);
    expect(runFinished).toBe(true);
    expect(daemon.getHealthStatus().status).toBe('stopped');
  });

  it('generates sanitized launchd plist, Tailscale Funnel, and Cloudflare Tunnel templates and blocks leaks', () => {
    const plist = generateLaunchdPlist();
    expect(plist).toContain('<string>com.opcorbit.plane1.automation-daemon</string>');
    expect(plist).toContain('<key>TZ</key>\n    <string>Asia/Shanghai</string>');
    expect(plist).toContain('<key>OPCORBIT_GATEWAY_HOST</key>\n    <string>127.0.0.1</string>');
    expect(plist).toContain('<key>ExitTimeOut</key>');
    expect(plist).not.toContain(['', 'Users', ''].join('/'));

    const tsConfig = generateTailscaleFunnelTemplate({ localGatewayPort: 18411 });
    expect(tsConfig).toContain('http://127.0.0.1:18411/webhooks');
    expect(tsConfig).toContain('"bindInvariant": "127.0.0.1"');

    const cfConfig = generateCloudflareTunnelTemplate({ localGatewayPort: 18411 });
    expect(cfConfig).toContain('service: http://127.0.0.1:18411');
    expect(cfConfig).toContain('service: http_status:404');

    // Sanitization guardrails reject personal paths, private IPs, and secret env vars
    const samplePersonalPath = ['', 'Users', 'example', 'repo'].join('/');
    const sampleLanIp = [192, 168, 1, 50].join('.');
    const sampleCgnatIp = [100, 64, 10, 2].join('.');

    expect(() =>
      generateLaunchdPlist({ workingDirectory: samplePersonalPath }),
    ).toThrow(TemplateSanitizationError);
    expect(() =>
      generateLaunchdPlist({
        extraEnv: { GITHUB_WEBHOOK_SECRET: 'should-fail' },
      }),
    ).toThrow(TemplateSanitizationError);
    expect(() =>
      generateTailscaleFunnelTemplate({ publicHostname: sampleLanIp }),
    ).toThrow(TemplateSanitizationError);
    expect(() =>
      generateCloudflareTunnelTemplate({ publicHostname: sampleCgnatIp }),
    ).toThrow(TemplateSanitizationError);
  });

  it('matches Intl Asia/Shanghai calendar decomposition identically and manages SIGTERM/SIGINT listeners cleanly', async () => {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });

    const probeTimestamps = [
      '2026-01-01T00:00:00Z',
      '2026-02-28T16:30:00Z',
      '2026-06-15T15:59:00Z',
      '2026-12-31T16:00:00Z',
    ];
    for (const iso of probeTimestamps) {
      const ms = Date.parse(iso);
      const fast = getZonedDateTimeParts(ms, 'Asia/Shanghai');
      const parts = Object.fromEntries(
        formatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
      );
      const expectedHour = parts.hour === '24' ? '00' : parts.hour;
      expect(fast.wallClockKey).toBe(
        `${parts.year}-${parts.month}-${parts.day}T${expectedHour}:${parts.minute}`,
      );
    }

    // Verify Sunday alias equivalence: 0, 7, and SUN all match 2026-12-27 (Sunday)
    const sundayMs = Date.parse('2026-12-27T08:00:00+08:00');
    for (const expr of ['0 8 * * 0', '0 8 * * 7', '0 8 * * SUN']) {
      const slots = enumerateCronSlots(
        parseCronExpression(expr),
        'Asia/Shanghai',
        sundayMs - MINUTE_MS,
        sundayMs,
      );
      expect(slots).toEqual([sundayMs]);
    }

    const sigtermBefore = process.listenerCount('SIGTERM');
    const sigintBefore = process.listenerCount('SIGINT');
    const daemon = new AutomationSchedulerDaemon({
      clock: new VirtualClock('2026-12-28T00:00:00Z'),
      installSignalHandlers: true,
      onDispatch: () => {},
    });
    activeDaemons.push(daemon);
    await daemon.start();
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);

    await daemon.stop();
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });

  it('[P1-2] resolves exact latest slot after 4-month sleep (2026-01-01 -> 2026-04-15) on per-minute cron without 100k truncation', async () => {
    const startMs = Date.parse('2026-01-01T00:00:00+08:00');
    const wakeMs = Date.parse('2026-04-15T12:34:00+08:00');
    const clock = new VirtualClock(startMs);
    const invocations: ScheduledJobInvocation[] = [];

    const daemon = new AutomationSchedulerDaemon({
      clock,
      defaultGraceWindowMs: MINUTE_MS,
      onDispatch: (inv) => {
        invocations.push(inv);
      },
    });

    daemon.registerJob({
      jobId: 'every-minute-heartbeat',
      plane: PLANE1,
      schedule: {
        kind: 'cron',
        expression: '* * * * *',
        timezone: 'Asia/Shanghai',
      },
      misfirePolicy: 'coalesce_once',
    });

    // Initial tick at 2026-01-01 00:00 Asia/Shanghai fires slot 0
    await daemon.tick();
    expect(invocations).toHaveLength(1);
    expect(
      getZonedDateTimeParts(invocations[0]!.scheduledSlotMs, 'Asia/Shanghai')
        .wallClockKey,
    ).toBe('2026-01-01T00:00');

    // Simulate continuous ~3.5 month sleep (>150,000 minute slots, far past 100,000 cap)
    clock.simulateSleep(wakeMs - startMs);
    await daemon.notifyWake();

    // Anti-storm coalesce_once fires strictly ONCE at the true latest slot <= wakeMs
    expect(invocations).toHaveLength(2);
    const catchup = invocations[1]!;
    expect(catchup.triggerSource).toBe('wake_catchup');
    expect(catchup.scheduledSlotMs).toBe(wakeMs);
    expect(
      getZonedDateTimeParts(catchup.scheduledSlotMs, 'Asia/Shanghai').wallClockKey,
    ).toBe('2026-04-15T12:34');

    // Total elapsed minutes strictly in (2026-01-01 00:00, 2026-04-15 12:34] = 150,514
    // => 1 executed latest slot + 150,513 coalesced earlier slots
    const expectedTotalSlots = Math.round((wakeMs - startMs) / MINUTE_MS);
    expect(expectedTotalSlots).toBe(150_514);
    expect(catchup.coalescedCount).toBe(expectedTotalSlots - 1);

    // Persisted cursor advanced to true latest slot (2026-04-15T12:34+08:00)
    const snapshot = daemon.exportState();
    expect(snapshot.jobs[0]!.lastScheduledSlotMs).toBe(wakeMs);

    // Verify findLatestCronSlot directly across DST spring-forward in America/New_York too
    const parsedMinute = parseCronExpression('* * * * *');
    const nyLatest = findLatestCronSlot(
      parsedMinute,
      'America/New_York',
      Date.parse('2026-01-01T05:00:00Z'),
      Date.parse('2026-04-15T16:34:45Z'),
    );
    expect(nyLatest).toBe(Date.parse('2026-04-15T16:34:00Z'));
  });
});
