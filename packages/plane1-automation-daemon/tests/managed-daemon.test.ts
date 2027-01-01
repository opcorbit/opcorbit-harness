import http, { type Server } from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CronParseError,
  CutoverApprovalRequiredError,
  GatewaySecurityError,
  ManagedDaemonConfigError,
  ManagedDaemonStateError,
  PLANE1,
  VirtualClock,
  createManagedAutomationDaemon,
  createSignedCutoverReceipt,
  loadManagedAutomationDaemonConfig,
  signGitHubPayload,
  type Clock,
  type ManagedAutomationDaemon,
  type TimerHandle,
} from '../src/index.js';

class SpyClock implements Clock {
  private readonly inner: VirtualClock;
  private readonly activeHandles = new Set<TimerHandle>();

  constructor(initialTimeMs: number = Date.now()) {
    this.inner = new VirtualClock(initialTimeMs);
  }

  get activeTimers(): number {
    return this.activeHandles.size;
  }

  now(): number {
    return this.inner.now();
  }

  setTimeout(fn: () => void, delayMs: number): TimerHandle {
    let handle!: TimerHandle;
    handle = this.inner.setTimeout(() => {
      this.activeHandles.delete(handle);
      fn();
    }, delayMs);
    this.activeHandles.add(handle);
    return handle;
  }

  clearTimeout(handle: TimerHandle): void {
    this.activeHandles.delete(handle);
    this.inner.clearTimeout(handle);
  }

  advanceBy(deltaMs: number): void {
    this.inner.advanceBy(deltaMs);
  }
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function occupyLoopbackPort(): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('occupied');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('Failed to bind test loopback server');
  }
  let closed = false;
  return {
    server,
    port: addr.port,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const CUTOVER_KEY = 'managed-daemon-test-cutover-signing-key-placeholder';
const activeDaemons: ManagedAutomationDaemon[] = [];
const activeClosers: Array<() => Promise<void>> = [];

function trackDaemon(daemon: ManagedAutomationDaemon): ManagedAutomationDaemon {
  activeDaemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop()!;
    await daemon.stop({ drainTimeoutMs: 50 }).catch(() => undefined);
  }
  while (activeClosers.length > 0) {
    const close = activeClosers.pop()!;
    await close().catch(() => undefined);
  }
});

describe('createManagedAutomationDaemon & loadManagedAutomationDaemonConfig (P6 PR-a)', () => {
  describe('Suite 1: Default-off fail-closed from empty env & precedence', () => {
    it('loads disabled fail-closed config from empty env with 0 ports and 0 active timers', async () => {
      const clock = new SpyClock(Date.now());
      const config = loadManagedAutomationDaemonConfig({ env: {} });
      expect(config.enabled).toBe(false);
      expect(config.plane).toBe(PLANE1);
      expect(config.gateway).toEqual({ enabled: false, host: '127.0.0.1', port: 0 });
      expect(config.scheduler).toEqual({});

      const daemon = trackDaemon(createManagedAutomationDaemon({ config, clock }));
      expect(daemon.enabled).toBe(false);
      expect('scheduler' in daemon).toBe(false);

      const initial = daemon.getHealthSnapshot();
      expect(initial.status).toBe('disabled');
      expect(initial.enabled).toBe(false);
      expect(initial.ok).toBe(true);
      expect(initial.startCount).toBe(0);
      expect(initial.gateway.listening).toBe(false);
      expect(Object.isFrozen(initial)).toBe(true);

      const afterStart = await daemon.start();
      expect(afterStart.status).toBe('disabled');
      expect(afterStart.startCount).toBe(0);
      expect(daemon.getBoundGatewayAddress()).toBeNull();
      expect(clock.activeTimers).toBe(0);

      const afterStop = await daemon.stop();
      expect(afterStop.status).toBe('disabled');
      expect(afterStop.stopCount).toBe(0);
      expect(clock.activeTimers).toBe(0);
    });

    it('defaults enabled=true programmatically and applies precedence overrides > env > configJson > defaults', () => {
      const programmatic = trackDaemon(createManagedAutomationDaemon({ clock: new SpyClock(Date.now()) }));
      expect(programmatic.enabled).toBe(true);
      expect(programmatic.getHealthSnapshot().status).toBe('stopped');

      const cfg = loadManagedAutomationDaemonConfig({
        configJson: JSON.stringify({
          enabled: false,
          holderId: 'from-json',
          tickIntervalMs: 5_000,
          drainTimeoutMs: 4_000,
          leaseTtlMs: 30_000,
          gateway: { enabled: false, port: 4100, alertAuthMode: 'hmac' },
        }),
        env: {
          OPCORBIT_AUTOMATION_DAEMON_ENABLED: '1',
          OPCORBIT_AUTOMATION_HOLDER_ID: 'from-env',
          OPCORBIT_AUTOMATION_TICK_INTERVAL_MS: '2000',
          OPCORBIT_AUTOMATION_DRAIN_TIMEOUT_MS: '3000',
          OPCORBIT_AUTOMATION_LEASE_TTL_MS: '45000',
          OPCORBIT_AUTOMATION_GATEWAY_ENABLED: 'true',
          OPCORBIT_AUTOMATION_GATEWAY_HOST: '127.0.0.1',
          OPCORBIT_AUTOMATION_GATEWAY_PORT: '4200',
          OPCORBIT_AUTOMATION_ALERT_AUTH_MODE: 'bearer',
        },
        overrides: {
          holderId: 'from-override',
          gateway: { port: 0 },
        },
      });
      expect(cfg.enabled).toBe(true);
      expect(cfg.holderId).toBe('from-override');
      expect(cfg.tickIntervalMs).toBe(2_000);
      expect(cfg.drainTimeoutMs).toBe(3_000);
      expect(cfg.leaseTtlMs).toBe(45_000);
      expect(cfg.gateway.enabled).toBe(true);
      expect(cfg.gateway.host).toBe('127.0.0.1');
      expect(cfg.gateway.port).toBe(0);
      expect(cfg.gateway.alertAuthMode).toBe('bearer');
    });
  });

  describe('Suite 2: Idempotent start/stop & restart cycle with zero timer/port leaks', () => {
    it('deduplicates concurrent start/stop calls and supports clean start->stop->start->stop with registered jobs', async () => {
      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          holderId: 'daemon-cycle-holder',
          clock,
          tickIntervalMs: 1_000,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          gateway: { enabled: true, host: '127.0.0.1', port: 0 },
          jobs: [
            {
              jobId: 'cycle-cron-job',
              plane: PLANE1,
              schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
            },
          ],
        }),
      );

      expect(daemon.getHealthSnapshot().registeredJobIds).toEqual(['cycle-cron-job']);

      const [s1, s2, s3] = await Promise.all([daemon.start(), daemon.start(), daemon.start()]);
      expect(s1.status).toBe('running');
      expect(s2.startCount).toBe(1);
      expect(s3.startCount).toBe(1);
      expect(s1.ok).toBe(true);
      expect(clock.activeTimers).toBe(1);
      const firstAddr = daemon.getBoundGatewayAddress();
      expect(firstAddr).not.toBeNull();
      expect(firstAddr!.host).toBe('127.0.0.1');
      expect(firstAddr!.port).toBeGreaterThan(0);

      const sRepeat = await daemon.start();
      expect(sRepeat.startCount).toBe(1);
      expect(clock.activeTimers).toBe(1);

      clock.advanceBy(5_000);
      const midSnap = daemon.getHealthSnapshot();
      expect(midSnap.uptimeMs).toBe(5_000);
      expect(midSnap.serverTimeIso).toBe(new Date(clock.now()).toISOString());

      const [st1, st2] = await Promise.all([daemon.stop(), daemon.stop()]);
      expect(st1.status).toBe('stopped');
      expect(st2.stopCount).toBe(1);
      expect(st1.gateway.listening).toBe(false);
      expect(daemon.getBoundGatewayAddress()).toBeNull();
      expect(clock.activeTimers).toBe(0);

      const stRepeat = await daemon.stop();
      expect(stRepeat.stopCount).toBe(1);

      // Restart cycle must NOT throw "Job already registered"
      const restarted = await daemon.start();
      expect(restarted.status).toBe('running');
      expect(restarted.startCount).toBe(2);
      expect(restarted.gateway.listening).toBe(true);
      expect(clock.activeTimers).toBe(1);

      const finalStop = await daemon.stop();
      expect(finalStop.status).toBe('stopped');
      expect(finalStop.stopCount).toBe(2);
      expect(finalStop.gateway.listening).toBe(false);
      expect(clock.activeTimers).toBe(0);
    });
  });

  describe('Suite 3: Graceful drain & bounded timeout drain with in-flight jobs', () => {
    it('drains an in-flight job cleanly through draining->stopped with 0 active timers', async () => {
      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      const started = createDeferred();
      const finish = createDeferred();

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          tickIntervalMs: 100,
          drainTimeoutMs: 500,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          onExecuteScheduled: async () => {
            started.resolve();
            await finish.promise;
          },
        }),
      );

      await daemon.registerJob({
        jobId: 'inflight-drain-job',
        plane: PLANE1,
        schedule: { kind: 'one_shot', runAt: new Date(baseMs + 50).toISOString() },
      });
      await daemon.leaseCoordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'inflight-drain-job',
        cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
          jobId: 'inflight-drain-job',
          approvedBy: 'ops-reviewer',
          nowMs: baseMs,
        }),
        reason: 'test cutover for drain',
      });

      await daemon.start();
      clock.advanceBy(100);
      await started.promise;

      const stopPromise = daemon.stop({ drainTimeoutMs: 300 });
      const duringDrain = daemon.getHealthSnapshot();
      expect(duringDrain.status).toBe('draining');
      expect(duringDrain.scheduler.activeRuns).toBe(1);

      finish.resolve();
      const stopped = await stopPromise;
      expect(stopped.status).toBe('stopped');
      expect(stopped.scheduler.activeRuns).toBe(0);
      expect(clock.activeTimers).toBe(0);
    });

    it('returns within bounded drainTimeoutMs when in-flight job hangs and leaves 0 timers after handler teardown', async () => {
      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      const started = createDeferred();
      const finish = createDeferred();
      const settled = createDeferred();

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          tickIntervalMs: 100,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          onExecuteScheduled: async () => {
            started.resolve();
            await finish.promise;
          },
          onLeaseOutcome: () => {
            settled.resolve();
          },
        }),
      );

      await daemon.registerJob({
        jobId: 'bounded-drain-job',
        plane: PLANE1,
        schedule: { kind: 'one_shot', runAt: new Date(baseMs + 50).toISOString() },
      });
      await daemon.leaseCoordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'bounded-drain-job',
        cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
          jobId: 'bounded-drain-job',
          approvedBy: 'ops-reviewer',
          nowMs: baseMs,
        }),
        reason: 'test bounded drain cutover',
      });

      await daemon.start();
      clock.advanceBy(100);
      await started.promise;

      const t0 = Date.now();
      const stopped = await daemon.stop({ drainTimeoutMs: 60 });
      const elapsed = Date.now() - t0;
      expect(stopped.status).toBe('stopped');
      expect(elapsed).toBeLessThan(1_000);
      const drainEvent = daemon.getSchedulerAuditEvents().find((e) => e.kind === 'daemon_draining');
      expect(drainEvent?.detail.drainTimeoutMs).toBe(60);

      // Teardown: resolve deferred handler before asserting activeTimers === 0
      finish.resolve();
      await settled.promise;
      expect(clock.activeTimers).toBe(0);
    });
  });

  describe('Suite 4: Unified partial-start rollback & recovery', () => {
    it('rolls back cleanly on real EADDRINUSE gateway collision and succeeds after freeing port', async () => {
      const occupied = await occupyLoopbackPort();
      activeClosers.push(occupied.close);
      const clock = new SpyClock(Date.now());

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          gateway: { enabled: true, host: '127.0.0.1', port: occupied.port },
          jobs: [
            {
              jobId: 'rollback-recovery-job',
              plane: PLANE1,
              schedule: { kind: 'cron', expression: '15 10 * * *', timezone: 'Asia/Shanghai' },
            },
          ],
        }),
      );

      await expect(daemon.start()).rejects.toThrow(/EADDRINUSE/);
      const failedSnap = daemon.getHealthSnapshot();
      expect(failedSnap.status).toBe('stopped');
      expect(failedSnap.startCount).toBe(0);
      expect(failedSnap.gateway.listening).toBe(false);
      expect(clock.activeTimers).toBe(0);

      await occupied.close();
      const recovered = await daemon.start();
      expect(recovered.status).toBe('running');
      expect(recovered.startCount).toBe(1);
      expect(recovered.gateway.listening).toBe(true);
      expect(daemon.getBoundGatewayAddress()?.port).toBe(occupied.port);

      await daemon.stop();
      expect(clock.activeTimers).toBe(0);
    });

    it('rolls back already-bound gateway when scheduler.start() fails and preserves CutoverApprovalRequiredError', async () => {
      const occupiedHealth = await occupyLoopbackPort();
      activeClosers.push(occupiedHealth.close);
      const clock = new SpyClock(Date.now());

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          gateway: { enabled: true, host: '127.0.0.1', port: 0 },
          scheduler: { healthServer: { host: '127.0.0.1', port: occupiedHealth.port } },
        }),
      );

      await expect(daemon.start()).rejects.toThrow(/EADDRINUSE/);
      expect(daemon.getBoundGatewayAddress()).toBeNull();
      expect(daemon.getHealthSnapshot().status).toBe('stopped');
      expect(daemon.getHealthSnapshot().startCount).toBe(0);
      expect(daemon.getHealthSnapshot().gateway.listening).toBe(false);
      expect(clock.activeTimers).toBe(0);

      await occupiedHealth.close();
      const recovered = await daemon.start();
      expect(recovered.status).toBe('running');
      expect(recovered.gateway.listening).toBe(true);
      await daemon.stop();
      expect(clock.activeTimers).toBe(0);

      // CutoverApprovalRequiredError in initial job sync rolls back cleanly; registerJob fails before scheduler registration
      const cutoverDaemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          gateway: { enabled: true, host: '127.0.0.1', port: 0 },
          jobs: [
            {
              jobId: 'unapproved-plane1-job',
              plane: PLANE1,
              schedule: { kind: 'cron', expression: '0 8 * * *', timezone: 'Asia/Shanghai' },
              initialOwnerPlane: 'ooh_plane1',
            },
          ],
        }),
      );
      await expect(cutoverDaemon.start()).rejects.toThrow(CutoverApprovalRequiredError);
      expect(cutoverDaemon.getHealthSnapshot().status).toBe('stopped');
      expect(cutoverDaemon.getHealthSnapshot().startCount).toBe(0);
      expect(cutoverDaemon.getBoundGatewayAddress()).toBeNull();
      expect(clock.activeTimers).toBe(0);

      const safeDaemon = trackDaemon(createManagedAutomationDaemon({ clock }));
      await expect(
        safeDaemon.registerJob(
          {
            jobId: 'denied-dynamic-job',
            plane: PLANE1,
            schedule: { kind: 'cron', expression: '0 8 * * *', timezone: 'Asia/Shanghai' },
          },
          { initialOwnerPlane: 'ooh_plane1' },
        ),
      ).rejects.toThrow(CutoverApprovalRequiredError);
      expect(safeDaemon.getHealthSnapshot().registeredJobIds).not.toContain('denied-dynamic-job');
    });
  });

  describe('Suite 5: stop() racing starting, start() during draining, and managed signal handlers', () => {
    it('handles stop() racing starting during gateway boot, during initial tick hang, and on start failure', async () => {
      const clock = new SpyClock(Date.now());
      const daemonOk = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          drainTimeoutMs: 10_000,
          gateway: { enabled: true, host: '127.0.0.1', port: 0 },
        }),
      );

      // stop() called while still in gateway.start() aborts cleanly before starting scheduler
      const startP = daemonOk.start();
      const stopP = daemonOk.stop({ drainTimeoutMs: 120 });
      const [startSnap, stopSnap] = await Promise.all([startP, stopP]);
      expect(startSnap.status).toBe('stopped');
      expect(stopSnap.status).toBe('stopped');
      expect(daemonOk.getHealthSnapshot().status).toBe('stopped');
      expect(daemonOk.getHealthSnapshot().startCount).toBe(0);
      expect(daemonOk.getBoundGatewayAddress()).toBeNull();
      expect(clock.activeTimers).toBe(0);

      // Regression #3: Due hanging job fired during start() initial tick -> stop({ drainTimeoutMs: 80 }) settles bounded
      const baseMs = Date.now();
      const tickClock = new SpyClock(baseMs);
      const tickStarted = createDeferred();
      const tickRelease = createDeferred();
      const tickSettled = createDeferred();
      const hangingStartDaemon = trackDaemon(
        createManagedAutomationDaemon({
          clock: tickClock,
          tickIntervalMs: 100,
          drainTimeoutMs: 10_000,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          gateway: { enabled: true, host: '127.0.0.1', port: 0 },
          onExecuteScheduled: async () => {
            tickStarted.resolve();
            await tickRelease.promise;
          },
          onLeaseOutcome: () => {
            tickSettled.resolve();
          },
        }),
      );
      await hangingStartDaemon.registerJob(
        {
          jobId: 'due-on-boot-job',
          plane: PLANE1,
          schedule: { kind: 'one_shot', runAt: new Date(baseMs).toISOString() },
        },
        {
          initialOwnerPlane: 'ooh_plane1',
          cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
            jobId: 'due-on-boot-job',
            approvedBy: 'ops-reviewer',
            nowMs: baseMs,
          }),
        },
      );

      const bootStartP = hangingStartDaemon.start();
      await tickStarted.promise;
      expect(hangingStartDaemon.getHealthSnapshot().status).toBe('starting');

      const t0 = Date.now();
      const boundedStopSnap = await hangingStartDaemon.stop({ drainTimeoutMs: 80 });
      expect(Date.now() - t0).toBeLessThan(500);
      expect(boundedStopSnap.status).toBe('stopped');
      expect(boundedStopSnap.startCount).toBe(0);
      expect(hangingStartDaemon.getBoundGatewayAddress()).toBeNull();
      const bootDrainAudit = hangingStartDaemon.getSchedulerAuditEvents().find((e) => e.kind === 'daemon_draining');
      expect(bootDrainAudit?.detail.drainTimeoutMs).toBe(80);

      tickRelease.resolve();
      const settledStartSnap = await bootStartP;
      await tickSettled.promise;
      expect(settledStartSnap.status).toBe('stopped');
      expect(hangingStartDaemon.getHealthSnapshot().status).toBe('stopped');
      expect(hangingStartDaemon.getHealthSnapshot().startCount).toBe(0);
      expect(tickClock.activeTimers).toBe(0);

      // Start fails while stop() is racing -> stop() resolves cleanly as 'stopped' without rejecting
      const occupied = await occupyLoopbackPort();
      activeClosers.push(occupied.close);
      const daemonFail = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          gateway: { enabled: true, host: '127.0.0.1', port: occupied.port },
        }),
      );
      const failStartP = daemonFail.start();
      const raceStopP = daemonFail.stop({ drainTimeoutMs: 120 });
      await expect(failStartP).rejects.toThrow(/EADDRINUSE/);
      const raceStopSnap = await raceStopP;
      expect(raceStopSnap.status).toBe('stopped');
      expect(raceStopSnap.startCount).toBe(0);
      expect(raceStopSnap.stopCount).toBe(0);
      expect(clock.activeTimers).toBe(0);
    });

    it('rejects start() during draining with ManagedDaemonStateError and leaks 0 signal listeners', async () => {
      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      const started = createDeferred();
      const finish = createDeferred();

      const beforeSigterm = process.listenerCount('SIGTERM');
      const beforeSigint = process.listenerCount('SIGINT');

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          tickIntervalMs: 100,
          installSignalHandlers: true,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          onExecuteScheduled: async () => {
            started.resolve();
            await finish.promise;
          },
        }),
      );

      await daemon.registerJob({
        jobId: 'draining-reject-job',
        plane: PLANE1,
        schedule: { kind: 'one_shot', runAt: new Date(baseMs + 50).toISOString() },
      });
      await daemon.leaseCoordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'draining-reject-job',
        cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
          jobId: 'draining-reject-job',
          approvedBy: 'ops-reviewer',
          nowMs: baseMs,
        }),
        reason: 'test draining start rejection',
      });

      await daemon.start();
      // Only managed daemon attaches 1 listener per signal (inner scheduler forced false)
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);

      clock.advanceBy(100);
      await started.promise;

      const stopP = daemon.stop({ drainTimeoutMs: 300 });
      await expect(daemon.start()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ManagedDaemonStateError &&
          err.code === 'MANAGED_DAEMON_STATE_ERROR' &&
          err.reason === 'DAEMON_DRAINING',
      );

      finish.resolve();
      await stopP;
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
      expect(clock.activeTimers).toBe(0);

      await expect(daemon.stop({ drainTimeoutMs: -1 })).rejects.toThrow(ManagedDaemonConfigError);
      await expect(daemon.stop({ drainTimeoutMs: 12.5 })).rejects.toThrow(ManagedDaemonConfigError);
      await expect(daemon.stop({ drainTimeoutMs: Number.NaN })).rejects.toThrow(ManagedDaemonConfigError);
    });

    it('isolates throwing audit observer during SIGTERM shutdown with 0 unhandledRejections and 0 leaked health server/listeners', async () => {
      const clock = new SpyClock(Date.now());
      const beforeSigterm = process.listenerCount('SIGTERM');
      const beforeSigint = process.listenerCount('SIGINT');
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const daemon = trackDaemon(
          createManagedAutomationDaemon({
            clock,
            installSignalHandlers: true,
            scheduler: { healthServer: { host: '127.0.0.1', port: 0 } },
            onSchedulerAuditEvent: () => {
              throw new Error('observer telemetry failure');
            },
          }),
        );

        const running = await daemon.start();
        expect(running.status).toBe('running');
        const startedEvent = daemon.getSchedulerAuditEvents().find((e) => e.kind === 'daemon_started');
        const boundHealthPort = startedEvent?.detail.healthPort as number;
        expect(boundHealthPort).toBeGreaterThan(0);

        process.emit('SIGTERM');
        const deadline = Date.now() + 2_000;
        while (daemon.getHealthSnapshot().status !== 'stopped' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }

        const snap = daemon.getHealthSnapshot();
        expect(snap.status).toBe('stopped');
        expect(snap.scheduler.status).toBe('stopped');
        expect(unhandled).toHaveLength(0);
        expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
        expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
        expect(clock.activeTimers).toBe(0);

        // Verify healthServer port was actually released (can re-bind cleanly)
        const probe = http.createServer();
        await new Promise<void>((resolve, reject) => {
          probe.once('error', reject);
          probe.listen(boundHealthPort, '127.0.0.1', () => {
            probe.off('error', reject);
            resolve();
          });
        });
        await new Promise<void>((resolve) => probe.close(() => resolve()));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('Suite 6: Config fail-closed, prototype pollution defense & secret redaction', () => {
    const SENTINELS = [
      ['test', 'gh', 'mask', 'aa'].join('-'),
      ['test', 'hmac', 'mask', 'bb'].join('-'),
      ['test', 'bearer', 'mask', 'cc'].join('-'),
      ['test', 'cutover', 'mask', 'dddd'].join('-'),
    ];

    it('rejects non-127.0.0.1 hosts with GatewaySecurityError and invalid config/null/pollution with ManagedDaemonConfigError', () => {
      expect(() =>
        loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_GATEWAY_HOST: '0.0.0.0' } }),
      ).toThrow(GatewaySecurityError);
      expect(() =>
        loadManagedAutomationDaemonConfig({ configJson: JSON.stringify({ gateway: { host: 'localhost' } }) }),
      ).toThrow(GatewaySecurityError);
      expect(() =>
        loadManagedAutomationDaemonConfig({
          overrides: { scheduler: { healthServer: { host: '::1', port: 0 } } },
        }),
      ).toThrow(GatewaySecurityError);

      // Empty string env HOLDER_ID normalizes to default; whitespace-only still rejects
      const emptyHolderCfg = loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_HOLDER_ID: '' } });
      expect(emptyHolderCfg.holderId).toBe('plane1-managed-daemon');

      // Cyclic object in overrides must not stack-overflow assertSafeKeys
      const cyclic: Record<string, unknown> = { holderId: 'cyclic-safe' };
      cyclic.self = cyclic;
      expect(loadManagedAutomationDaemonConfig({ overrides: cyclic }).holderId).toBe('cyclic-safe');

      const badCases: Array<() => unknown> = [
        () => loadManagedAutomationDaemonConfig({ configJson: `{"gateway":{"githubWebhookSecret":"${SENTINELS[0]}", broken}` }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_CONFIG_JSON: `{"gateway":{"alertWebhookHmacSecret":"${SENTINELS[1]}", bad}` } }),
        () => loadManagedAutomationDaemonConfig({ configJson: '[1,2,3]' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"__proto__":{"polluted":true}}' }),
        () => loadManagedAutomationDaemonConfig({ overrides: JSON.parse('{"__proto__":{"polluted":true}}') }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"gateway":{"constructor":{"polluted":true}}}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"scheduler":{"prototype":{"polluted":true}}}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: `{"gateway":{"port":70000,"githubWebhookSecret":"${SENTINELS[0]}"}}` }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"plane":"plane2"}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"enabled":null}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"holderId":null}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"tickIntervalMs":null}' }),
        () => loadManagedAutomationDaemonConfig({ configJson: '{"gateway":{"enabled":null}}' }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_DAEMON_ENABLED: 'maybe' } }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_TICK_INTERVAL_MS: '50' } }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_DRAIN_TIMEOUT_MS: '-1' } }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_LEASE_TTL_MS: '500' } }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_HOLDER_ID: '   ' } }),
        () => loadManagedAutomationDaemonConfig({ env: { OPCORBIT_AUTOMATION_ALERT_AUTH_MODE: 'none' } }),
      ];

      for (const fn of badCases) {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ManagedDaemonConfigError);
        const msg = (caught as Error).message;
        for (const secret of SENTINELS) {
          expect(msg).not.toContain(secret);
        }
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('never leaks configured secrets/tokens in health snapshots and preserves CutoverApprovalRequiredError', async () => {
      const clock = new SpyClock(Date.now());
      const cfg = loadManagedAutomationDaemonConfig({
        env: {
          OPCORBIT_AUTOMATION_DAEMON_ENABLED: 'true',
          OPCORBIT_AUTOMATION_GATEWAY_ENABLED: 'true',
          OPCORBIT_AUTOMATION_GATEWAY_HOST: '127.0.0.1',
          OPCORBIT_AUTOMATION_GATEWAY_PORT: '0',
          OPCORBIT_AUTOMATION_GITHUB_WEBHOOK_SECRET: SENTINELS[0],
          OPCORBIT_AUTOMATION_ALERT_HMAC_SECRET: SENTINELS[1],
          OPCORBIT_AUTOMATION_ALERT_BEARER_TOKEN: SENTINELS[2],
          OPCORBIT_AUTOMATION_ALERT_AUTH_MODE: 'hmac_and_bearer',
        },
      });
      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          config: cfg,
          clock,
          cutoverReceiptSigningSecret: SENTINELS[3],
        }),
      );
      await daemon.registerJob({
        jobId: 'cutover-guarded-job',
        plane: PLANE1,
        schedule: { kind: 'cron', expression: '0 8 * * *', timezone: 'Asia/Shanghai' },
      });

      const snap = await daemon.start();
      const serialized = JSON.stringify(snap);
      for (const secret of SENTINELS) {
        expect(serialized).not.toContain(secret);
      }

      await expect(
        daemon.leaseCoordinator.cutoverJobToPlane1({
          plane: PLANE1,
          jobId: 'cutover-guarded-job',
          reason: 'unauthorized cutover attempt',
        }),
      ).rejects.toThrow(CutoverApprovalRequiredError);

      await daemon.stop();
      expect(clock.activeTimers).toBe(0);
    });
  });

  describe('Suite 7: R1 Regressions — schedule pre-validation, concurrent registerJob, draining webhook admission & bounded gateway stop', () => {
    it('validates cron/timezone/one_shot BEFORE leaseCoordinator write so cutover receipt stays unconsumed, and rejects concurrent duplicate registerJob', async () => {
      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
        }),
      );
      const receipt = createSignedCutoverReceipt(CUTOVER_KEY, {
        jobId: 'validated-before-lease-job',
        approvedBy: 'ops-reviewer',
        nowMs: baseMs,
      });

      await expect(
        daemon.registerJob(
          {
            jobId: 'validated-before-lease-job',
            plane: PLANE1,
            schedule: { kind: 'cron', expression: 'invalid cron', timezone: 'Asia/Shanghai' },
          },
          { initialOwnerPlane: 'ooh_plane1', cutoverApprovalReceipt: receipt },
        ),
      ).rejects.toThrow(CronParseError);
      expect(await daemon.leaseCoordinator.getJob('validated-before-lease-job')).toBeNull();

      await expect(
        daemon.registerJob(
          {
            jobId: 'validated-before-lease-job',
            plane: PLANE1,
            schedule: { kind: 'cron', expression: '0 8 * * *', timezone: 'Mars/Olympus' },
          },
          { initialOwnerPlane: 'ooh_plane1', cutoverApprovalReceipt: receipt },
        ),
      ).rejects.toThrow();
      expect(await daemon.leaseCoordinator.getJob('validated-before-lease-job')).toBeNull();

      await expect(
        daemon.registerJob(
          {
            jobId: 'validated-before-lease-job',
            plane: PLANE1,
            schedule: { kind: 'one_shot', runAt: 'not-an-iso-timestamp' },
          },
          { initialOwnerPlane: 'ooh_plane1', cutoverApprovalReceipt: receipt },
        ),
      ).rejects.toThrow(ManagedDaemonConfigError);
      expect(await daemon.leaseCoordinator.getJob('validated-before-lease-job')).toBeNull();

      // Same single-use receipt MUST still work on corrected registration!
      await daemon.registerJob(
        {
          jobId: 'validated-before-lease-job',
          plane: PLANE1,
          schedule: { kind: 'one_shot', runAt: new Date(baseMs + 60_000).toISOString() },
        },
        { initialOwnerPlane: 'ooh_plane1', cutoverApprovalReceipt: receipt },
      );
      expect((await daemon.leaseCoordinator.getJob('validated-before-lease-job'))?.ownerPlane).toBe('ooh_plane1');

      // Concurrent duplicate registerJob rejects second call immediately
      const concurrentJob = {
        jobId: 'concurrent-dup-job',
        plane: PLANE1,
        schedule: { kind: 'cron' as const, expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      };
      const results = await Promise.allSettled([
        daemon.registerJob(concurrentJob),
        daemon.registerJob(concurrentJob),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    });

    it('rejects live signed HTTP webhook during draining with zero lease runs and bounds stop() against hung in-flight webhook', async () => {
      const baseMs = Date.now();
      const webhookSecret = ['test', 'webhook', 'mask', 'ee'].join('-');

      // Part A: Live signed HTTP webhook completing body during draining is rejected without starting lease work
      const clockA = new SpyClock(baseMs);
      const jobStarted = createDeferred();
      const jobRelease = createDeferred();
      let drainingWebhookExecs = 0;

      const daemonA = trackDaemon(
        createManagedAutomationDaemon({
          clock: clockA,
          tickIntervalMs: 100,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          gateway: { enabled: true, host: '127.0.0.1', port: 0, githubWebhookSecret: webhookSecret },
          onExecuteScheduled: async () => {
            jobStarted.resolve();
            await jobRelease.promise;
          },
          onExecuteWebhook: () => {
            drainingWebhookExecs += 1;
          },
        }),
      );
      await daemonA.registerJob(
        {
          jobId: 'hold-draining-job',
          plane: PLANE1,
          schedule: { kind: 'one_shot', runAt: new Date(baseMs + 50).toISOString() },
        },
        {
          initialOwnerPlane: 'ooh_plane1',
          cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
            jobId: 'hold-draining-job',
            approvedBy: 'ops-reviewer',
            nowMs: baseMs,
          }),
        },
      );
      await daemonA.leaseCoordinator.registerJob({
        plane: PLANE1,
        jobId: 'webhook:github.pr_merged',
        displayName: 'PR Merged Webhook',
        scheduleKind: 'webhook',
        initialOwnerPlane: 'ooh_plane1',
        cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
          jobId: 'webhook:github.pr_merged',
          approvedBy: 'ops-reviewer',
          nowMs: baseMs,
        }),
      });

      await daemonA.start();
      const addrA = daemonA.getBoundGatewayAddress()!;
      clockA.advanceBy(100);
      await jobStarted.promise;

      const bodyA = JSON.stringify({
        action: 'closed',
        repository: { full_name: 'opcorbit/example-repo' },
        pull_request: { number: 35, merged: true, merged_at: new Date(clockA.now()).toISOString() },
      });
      const sigA = signGitHubPayload(webhookSecret, bodyA);
      const splitIdx = Math.floor(bodyA.length / 2);

      const responseStatusP = new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: addrA.host,
            port: addrA.port,
            method: 'POST',
            path: '/webhooks/github',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(bodyA),
              'x-github-event': 'pull_request',
              'x-github-delivery': 'drain-reject-delivery-1',
              'x-hub-signature-256': sigA,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.write(bodyA.slice(0, splitIdx), () => {
          setTimeout(() => {
            const stopP = daemonA.stop({ drainTimeoutMs: 400 });
            expect(daemonA.getHealthSnapshot().status).toBe('draining');
            req.end(bodyA.slice(splitIdx));
            void stopP.catch(() => undefined);
          }, 15);
        });
      });

      const statusDuringDrain = await responseStatusP;
      expect(statusDuringDrain).toBe(500);
      expect(drainingWebhookExecs).toBe(0);
      expect(await daemonA.leaseCoordinator.listRuns('webhook:github.pr_merged')).toHaveLength(0);

      jobRelease.resolve();
      await daemonA.stop({ drainTimeoutMs: 400 });
      expect(clockA.activeTimers).toBe(0);

      // Part B: Hung in-flight webhook does NOT make stop({ drainTimeoutMs: 80 }) exceed drain timeout
      const clockB = new SpyClock(baseMs);
      const whStarted = createDeferred();
      const whRelease = createDeferred();
      const whSettled = createDeferred();

      const daemonB = trackDaemon(
        createManagedAutomationDaemon({
          clock: clockB,
          drainTimeoutMs: 10_000,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          gateway: { enabled: true, host: '127.0.0.1', port: 0, githubWebhookSecret: webhookSecret },
          onExecuteWebhook: async () => {
            whStarted.resolve();
            await whRelease.promise;
          },
          onLeaseOutcome: () => {
            whSettled.resolve();
          },
        }),
      );
      await daemonB.leaseCoordinator.registerJob({
        plane: PLANE1,
        jobId: 'webhook:github.pr_merged',
        displayName: 'Hung PR Merged Webhook',
        scheduleKind: 'webhook',
        initialOwnerPlane: 'ooh_plane1',
        cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
          jobId: 'webhook:github.pr_merged',
          approvedBy: 'ops-reviewer',
          nowMs: baseMs,
        }),
      });

      await daemonB.start();
      const addrB = daemonB.getBoundGatewayAddress()!;
      const bodyB = JSON.stringify({
        action: 'closed',
        repository: { full_name: 'opcorbit/example-repo' },
        pull_request: { number: 36, merged: true, merged_at: new Date(clockB.now()).toISOString() },
      });
      const fetchP = fetch(`${addrB.baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'hung-webhook-delivery-1',
          'x-hub-signature-256': signGitHubPayload(webhookSecret, bodyB),
        },
        body: bodyB,
      });

      await whStarted.promise;
      const t0 = Date.now();
      const stoppedB = await daemonB.stop({ drainTimeoutMs: 80 });
      expect(Date.now() - t0).toBeLessThan(500);
      expect(stoppedB.status).toBe('stopped');
      expect(stoppedB.gateway.listening).toBe(false);
      expect(daemonB.getBoundGatewayAddress()).toBeNull();

      whRelease.resolve();
      await fetchP;
      await whSettled.promise;
      expect(clockB.activeTimers).toBe(0);
    });

    it('R2-S1-1 & Bugbot #5111640357: aborting start() during healthServer bind dispatches 0 jobs, releases fixed port for restart, and bounds stop() against hung health connections', async () => {
      // Obtain a free ephemeral loopback port and release it to use as a deterministic fixed healthServer port
      const probe = await occupyLoopbackPort();
      const fixedHealthPort = probe.port;
      await probe.close();

      const baseMs = Date.now();
      const clock = new SpyClock(baseMs);
      let executedCount = 0;

      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          tickIntervalMs: 100,
          cutoverReceiptSigningSecret: CUTOVER_KEY,
          scheduler: { healthServer: { host: '127.0.0.1', port: fixedHealthPort } },
          onExecuteScheduled: () => {
            executedCount += 1;
          },
        }),
      );

      // Register & cut over a due one_shot job BEFORE start() so start() enters scheduler.start() immediately
      // without suspending in syncLeaseJob, hitting startHealthServer() while stop() races!
      await daemon.registerJob(
        {
          jobId: 'health-bind-race-job',
          plane: PLANE1,
          schedule: { kind: 'one_shot', runAt: new Date(baseMs).toISOString() },
        },
        {
          initialOwnerPlane: 'ooh_plane1',
          cutoverApprovalReceipt: createSignedCutoverReceipt(CUTOVER_KEY, {
            jobId: 'health-bind-race-job',
            approvedBy: 'ops-reviewer',
            nowMs: baseMs,
          }),
        },
      );

      // Advance microtasks until scheduler.start() has entered startHealthServer() (scheduler.status === 'running'
      // BEFORE daemon_started fires), then deterministically race stop({ drainTimeoutMs: 50 })!
      const startP = daemon.start();
      while (daemon.getHealthSnapshot().scheduler.status !== 'running') {
        await Promise.resolve();
      }
      expect(daemon.getHealthSnapshot().status).toBe('starting');
      expect(daemon.getSchedulerAuditEvents().some((e) => e.kind === 'daemon_started')).toBe(false);
      const stopSnap = await daemon.stop({ drainTimeoutMs: 50 });
      const startSnap = await startP;

      expect(stopSnap.status).toBe('stopped');
      expect(startSnap.status).toBe('stopped');
      expect(daemon.getHealthSnapshot().status).toBe('stopped');
      expect(daemon.getHealthSnapshot().startCount).toBe(0);
      expect(daemon.getSchedulerAuditEvents().some((e) => e.kind === 'daemon_started')).toBe(true);
      expect(daemon.getSchedulerAuditEvents().some((e) => e.kind === 'daemon_draining')).toBe(true);
      expect(executedCount).toBe(0);
      expect(clock.activeTimers).toBe(0);

      // Subsequent start() on the SAME fixed healthServer port succeeds with zero EADDRINUSE and runs the due job cleanly
      const restarted = await daemon.start();
      expect(restarted.status).toBe('running');
      expect(restarted.startCount).toBe(1);
      expect(executedCount).toBe(1);

      await daemon.stop({ drainTimeoutMs: 50 });
      expect(clock.activeTimers).toBe(0);
    });

    it('R3-S1-1 & Bugbot #5111711857: half-open health socket triggers bounded stop timeout, blocks split-brain restart with DAEMON_DRAINING, and recovers after socket closes', async () => {
      const clock = new SpyClock(Date.now());
      const daemon = trackDaemon(
        createManagedAutomationDaemon({
          clock,
          scheduler: { healthServer: { host: '127.0.0.1', port: 0 } },
        }),
      );

      const running = await daemon.start();
      expect(running.status).toBe('running');
      const startedEv = daemon.getSchedulerAuditEvents().find((e) => e.kind === 'daemon_started');
      const healthPort = startedEv?.detail.healthPort as number;
      expect(healthPort).toBeGreaterThan(0);

      // Open a genuine in-flight half-open TCP HTTP request (missing terminating CRLF) so Node 24 closeIdleConnections cannot close it
      const halfOpen = net.createConnection({ host: '127.0.0.1', port: healthPort });
      activeClosers.push(async () => {
        halfOpen.destroy();
      });
      await new Promise<void>((resolve, reject) => {
        halfOpen.once('error', reject);
        halfOpen.once('connect', () => {
          halfOpen.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n', () => {
            setTimeout(resolve, 20);
          });
        });
      });

      const t0 = Date.now();
      const timedOutStop = await daemon.stop({ drainTimeoutMs: 60 });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(90);
      expect(elapsed).toBeLessThan(500);
      expect(timedOutStop.status).toBe('stopped');
      expect(timedOutStop.scheduler.status).toBe('draining');

      // While the half-open socket keeps scheduler.stop() in flight, start() MUST fail closed with DAEMON_DRAINING
      await expect(daemon.start()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ManagedDaemonStateError &&
          err.code === 'MANAGED_DAEMON_STATE_ERROR' &&
          err.reason === 'DAEMON_DRAINING',
      );

      // Destroy half-open socket and wait cleanly for underlying scheduler.stop() to settle
      halfOpen.destroy();
      const deadline = Date.now() + 2_000;
      while (daemon.getHealthSnapshot().scheduler.status !== 'stopped' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await Promise.resolve();
      expect(daemon.getHealthSnapshot().scheduler.status).toBe('stopped');

      // Restart now succeeds cleanly and subsequent stop closes the new health port with 0 active timers
      const recovered = await daemon.start();
      expect(recovered.status).toBe('running');
      expect(recovered.scheduler.status).toBe('running');
      expect(recovered.ok).toBe(true);
      const startedEvents = daemon.getSchedulerAuditEvents().filter((e) => e.kind === 'daemon_started');
      const recoveredPort = startedEvents[startedEvents.length - 1]?.detail.healthPort as number;
      expect(recoveredPort).toBeGreaterThan(0);

      const finalStop = await daemon.stop({ drainTimeoutMs: 60 });
      expect(finalStop.status).toBe('stopped');
      expect(finalStop.scheduler.status).toBe('stopped');
      expect(clock.activeTimers).toBe(0);

      // Confirm recovered health port is closed (can bind immediately with zero EADDRINUSE)
      const probe = http.createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(recoveredPort, '127.0.0.1', () => {
          probe.off('error', reject);
          resolve();
        });
      });
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    });
  });
});
