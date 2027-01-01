import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  assertValidTimeZone,
  getNextCronSlot,
  parseCronExpression,
  summarizeCronWindow,
  type ParsedCronExpression,
} from './cron.js';
import {
  PLANE1,
  assertPlane1,
  systemClock,
  type AutomationPlane,
  type Clock,
  type MisfirePolicy,
  type RunTriggerSource,
  type TimerHandle,
} from './types.js';

export type JobScheduleSpec =
  | {
      readonly kind: 'cron';
      readonly expression: string;
      readonly timezone: string;
    }
  | {
      readonly kind: 'one_shot';
      /** Strict ISO-8601 timestamp including explicit offset or Z. */
      readonly runAt: string;
    };

export interface ScheduledJobDefinition {
  readonly jobId: string;
  readonly plane: AutomationPlane;
  readonly displayName?: string;
  readonly schedule: JobScheduleSpec;
  readonly misfirePolicy?: MisfirePolicy;
  /**
   * Maximum lateness (ms) before a missed slot is treated as a misfire/sleep
   * catch-up rather than an on-time fire. Defaults to 60_000ms.
   */
  readonly graceWindowMs?: number;
  /**
   * Optional persisted cursor so daemon restarts never replay previously
   * scheduled slots.
   */
  readonly initialLastScheduledSlotMs?: number | null;
  readonly enabled?: boolean;
}

export interface ScheduledJobInvocation {
  readonly plane: AutomationPlane;
  readonly jobId: string;
  readonly scheduleKind: 'cron' | 'one_shot';
  readonly scheduledSlotMs: number;
  readonly scheduledSlotIso: string;
  readonly firedAtMs: number;
  readonly firedAtIso: string;
  readonly idempotencyKey: string;
  readonly triggerSource: Extract<RunTriggerSource, 'cron' | 'one_shot' | 'wake_catchup'>;
  readonly coalescedCount: number;
  readonly coalescedSlotIsos: readonly string[];
}

export type SchedulerAuditEventKind =
  | 'daemon_started'
  | 'daemon_draining'
  | 'daemon_stopped'
  | 'wake_detected'
  | 'slot_dispatched'
  | 'slot_dispatch_failed'
  | 'misfire_coalesced'
  | 'slot_skipped_misfire'
  | 'slot_duplicate_suppressed';

export interface SchedulerAuditEvent {
  readonly timestampMs: number;
  readonly timestampIso: string;
  readonly plane: AutomationPlane;
  readonly kind: SchedulerAuditEventKind;
  readonly jobId?: string;
  readonly detail: Record<string, unknown>;
}

export interface HealthServerConfig {
  /** Strictly loopback-only (`127.0.0.1`) to avoid public network exposure. */
  readonly host?: '127.0.0.1';
  readonly port: number;
}

export interface SchedulerDaemonOptions {
  readonly clock?: Clock;
  /** Polling tick interval in milliseconds (default 15_000ms). */
  readonly tickIntervalMs?: number;
  /**
   * Clock jump threshold above `tickIntervalMs` treated as OS sleep/wake
   * (default 60_000ms).
   */
  readonly sleepDetectionThresholdMs?: number;
  /** Default misfire policy when not set per job (default 'coalesce_once'). */
  readonly defaultMisfirePolicy?: MisfirePolicy;
  /** Default on-time grace window in ms (default 60_000ms). */
  readonly defaultGraceWindowMs?: number;
  /** Optional loopback HTTP health probe server (`/healthz`, `/readyz`). */
  readonly healthServer?: HealthServerConfig;
  /** Attach process SIGTERM/SIGINT graceful shutdown handlers on start(). */
  readonly installSignalHandlers?: boolean;
  /** Maximum time to wait for active runs during graceful stop() (default 10_000ms). */
  readonly drainTimeoutMs?: number;
  /** Invoked whenever a scheduled slot fires. */
  readonly onDispatch: (invocation: ScheduledJobInvocation) => Promise<void> | void;
  /** Optional sink for structured scheduler audit events. */
  readonly onAuditEvent?: (event: SchedulerAuditEvent) => void;
}

export interface PersistedJobSnapshot {
  readonly jobId: string;
  readonly lastScheduledSlotMs: number | null;
  readonly completed: boolean;
  readonly completedAtMs: number | null;
  readonly executedSlotKeys: readonly string[];
}

export interface SchedulerStateSnapshot {
  readonly plane: AutomationPlane;
  readonly savedAtMs: number;
  readonly lastTickAtMs: number | null;
  readonly jobs: readonly PersistedJobSnapshot[];
}

export interface JobStatusSummary {
  readonly jobId: string;
  readonly displayName: string;
  readonly scheduleKind: 'cron' | 'one_shot';
  readonly misfirePolicy: MisfirePolicy;
  readonly enabled: boolean;
  readonly completed: boolean;
  readonly lastScheduledSlotIso: string | null;
  readonly nextScheduledSlotIso: string | null;
}

export interface SchedulerHealthStatus {
  readonly status: 'running' | 'draining' | 'stopped';
  readonly plane: AutomationPlane;
  readonly startedAtIso: string | null;
  readonly lastTickAtIso: string | null;
  readonly uptimeMs: number;
  readonly activeRuns: number;
  readonly jobCount: number;
  readonly jobs: readonly JobStatusSummary[];
}

type JobCompletion =
  | { readonly completed: false; readonly completedAtMs: null }
  | { readonly completed: true; readonly completedAtMs: number | null };

interface InternalJobState {
  readonly jobId: string;
  readonly displayName: string;
  readonly scheduleKind: 'cron' | 'one_shot';
  readonly parsedCron?: ParsedCronExpression;
  readonly timezone?: string;
  readonly runAtMs?: number;
  readonly misfirePolicy: MisfirePolicy;
  readonly graceWindowMs: number;
  readonly registeredAtMs: number;
  enabled: boolean;
  lastScheduledSlotMs: number | null;
  completion: JobCompletion;
  readonly executedSlotKeys: Set<string>;
}

function latestKnownTimestamp(current: number | null, restored: number | null): number | null {
  if (current === null || restored === null) {
    return current ?? restored;
  }
  return Math.max(current, restored);
}

const ISO_WITH_TZ_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseStrictIsoTimestamp(iso: string): number {
  const trimmed = iso.trim();
  if (!ISO_WITH_TZ_REGEX.test(trimmed)) {
    throw new Error(
      `one_shot runAt must be an ISO-8601 timestamp with explicit timezone offset or Z, got "${iso}"`,
    );
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid one_shot runAt timestamp: "${iso}"`);
  }
  return parsed;
}

export function buildScheduledIdempotencyKey(
  scheduleKind: 'cron' | 'one_shot',
  jobId: string,
  scheduledSlotMs: number,
): string {
  return `${PLANE1}:${scheduleKind}:${jobId}:${new Date(scheduledSlotMs).toISOString()}`;
}

/**
 * R3-01 Standalone Node 24 Automation Scheduler Daemon.
 *
 * - Zero GUI dependencies (headless pure Node 24).
 * - Exact 5-field Cron evaluation in Asia/Shanghai (UTC+8) and arbitrary IANA timezones.
 * - One-shot scheduled timers with automatic completion marking.
 * - Wake-from-sleep catch-up with `coalesce_once` anti-storm deduplication or `skip`.
 * - Graceful SIGTERM drain + loopback-only `/healthz` and `/readyz` HTTP probes.
 */
export class AutomationSchedulerDaemon {
  private readonly clock: Clock;
  private readonly tickIntervalMs: number;
  private readonly sleepDetectionThresholdMs: number;
  private readonly defaultMisfirePolicy: MisfirePolicy;
  private readonly defaultGraceWindowMs: number;
  private readonly healthServerConfig?: HealthServerConfig;
  private readonly installSignalHandlers: boolean;
  private readonly drainTimeoutMs: number;
  private readonly onDispatch: (
    invocation: ScheduledJobInvocation,
  ) => Promise<void> | void;
  private readonly onAuditEvent?: (event: SchedulerAuditEvent) => void;

  private readonly jobs = new Map<string, InternalJobState>();
  private readonly auditEvents: SchedulerAuditEvent[] = [];
  private readonly activeRunPromises = new Set<Promise<void>>();

  private lifecycle: 'stopped' | 'running' | 'draining' = 'stopped';
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private healthStartPromise: Promise<void> | null = null;
  private healthStopPromise: Promise<void> | null = null;
  private runGeneration = 0;
  private startedAtMs: number | null = null;
  private lastTickAtMs: number | null = null;
  private tickTimer: TimerHandle | null = null;
  private tickChain: Promise<void> = Promise.resolve();
  private healthHttpServer: Server | null = null;
  private boundHealthPort: number | null = null;
  private sigtermListener: (() => void) | null = null;
  private sigintListener: (() => void) | null = null;

  constructor(options: SchedulerDaemonOptions) {
    this.clock = options.clock ?? systemClock;
    this.tickIntervalMs = Math.max(100, options.tickIntervalMs ?? 15_000);
    this.sleepDetectionThresholdMs = Math.max(
      1_000,
      options.sleepDetectionThresholdMs ?? 60_000,
    );
    this.defaultMisfirePolicy = options.defaultMisfirePolicy ?? 'coalesce_once';
    this.defaultGraceWindowMs = Math.max(
      0,
      options.defaultGraceWindowMs ?? 60_000,
    );
    if (options.healthServer) {
      if (
        options.healthServer.host !== undefined &&
        options.healthServer.host !== '127.0.0.1'
      ) {
        throw new Error(
          `Health server must bind exclusively to 127.0.0.1, got "${String(options.healthServer.host)}"`,
        );
      }
      this.healthServerConfig = options.healthServer;
    }
    this.installSignalHandlers = options.installSignalHandlers ?? false;
    this.drainTimeoutMs = Math.max(100, options.drainTimeoutMs ?? 10_000);
    this.onDispatch = options.onDispatch;
    this.onAuditEvent = options.onAuditEvent;
  }

  registerJob(definition: ScheduledJobDefinition): void {
    assertPlane1(definition.plane, `registerJob(${definition.jobId})`);
    const jobId = definition.jobId.trim();
    if (jobId.length === 0) {
      throw new Error('jobId must be a non-empty string');
    }
    if (this.jobs.has(jobId)) {
      throw new Error(`Duplicate jobId registered in scheduler: "${jobId}"`);
    }

    const misfirePolicy =
      definition.misfirePolicy ?? this.defaultMisfirePolicy;
    const graceWindowMs = Math.max(
      0,
      definition.graceWindowMs ?? this.defaultGraceWindowMs,
    );
    const registeredAtMs = this.clock.now();

    if (definition.schedule.kind === 'cron') {
      assertValidTimeZone(definition.schedule.timezone);
      const parsedCron = parseCronExpression(definition.schedule.expression);
      this.jobs.set(jobId, {
        jobId,
        displayName: definition.displayName ?? jobId,
        scheduleKind: 'cron',
        parsedCron,
        timezone: definition.schedule.timezone,
        misfirePolicy,
        graceWindowMs,
        registeredAtMs,
        enabled: definition.enabled ?? true,
        lastScheduledSlotMs: definition.initialLastScheduledSlotMs ?? null,
        completion: { completed: false, completedAtMs: null },
        executedSlotKeys: new Set<string>(),
      });
      return;
    }

    const runAtMs = parseStrictIsoTimestamp(definition.schedule.runAt);
    this.jobs.set(jobId, {
      jobId,
      displayName: definition.displayName ?? jobId,
      scheduleKind: 'one_shot',
      runAtMs,
      misfirePolicy,
      graceWindowMs,
      registeredAtMs,
      enabled: definition.enabled ?? true,
      lastScheduledSlotMs: definition.initialLastScheduledSlotMs ?? null,
      completion: { completed: false, completedAtMs: null },
      executedSlotKeys: new Set<string>(),
    });
  }

  setJobEnabled(jobId: string, enabled: boolean): void {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown jobId: "${jobId}"`);
    }
    job.enabled = enabled;
  }

  getAuditEvents(): readonly SchedulerAuditEvent[] {
    return [...this.auditEvents];
  }

  getBoundHealthPort(): number | null {
    return this.boundHealthPort;
  }

  getHealthStatus(): SchedulerHealthStatus {
    const nowMs = this.clock.now();
    const jobSummaries: JobStatusSummary[] = [];

    for (const job of this.jobs.values()) {
      let nextSlotMs: number | null = null;
      if (job.enabled && !job.completion.completed) {
        if (job.scheduleKind === 'cron' && job.parsedCron && job.timezone) {
          const cursor = job.lastScheduledSlotMs ?? nowMs;
          nextSlotMs = getNextCronSlot(job.parsedCron, job.timezone, cursor);
        } else if (job.scheduleKind === 'one_shot' && job.runAtMs !== undefined) {
          nextSlotMs = job.runAtMs;
        }
      }

      jobSummaries.push({
        jobId: job.jobId,
        displayName: job.displayName,
        scheduleKind: job.scheduleKind,
        misfirePolicy: job.misfirePolicy,
        enabled: job.enabled,
        completed: job.completion.completed,
        lastScheduledSlotIso:
          job.lastScheduledSlotMs !== null
            ? new Date(job.lastScheduledSlotMs).toISOString()
            : null,
        nextScheduledSlotIso:
          nextSlotMs !== null ? new Date(nextSlotMs).toISOString() : null,
      });
    }

    return {
      status: this.lifecycle,
      plane: PLANE1,
      startedAtIso:
        this.startedAtMs !== null
          ? new Date(this.startedAtMs).toISOString()
          : null,
      lastTickAtIso:
        this.lastTickAtMs !== null
          ? new Date(this.lastTickAtMs).toISOString()
          : null,
      uptimeMs:
        this.startedAtMs !== null && this.lifecycle !== 'stopped'
          ? Math.max(0, nowMs - this.startedAtMs)
          : 0,
      activeRuns: this.activeRunPromises.size,
      jobCount: this.jobs.size,
      jobs: jobSummaries,
    };
  }

  exportState(): SchedulerStateSnapshot {
    const jobs: PersistedJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      jobs.push({
        jobId: job.jobId,
        lastScheduledSlotMs: job.lastScheduledSlotMs,
        ...job.completion,
        executedSlotKeys: [...job.executedSlotKeys],
      });
    }
    return {
      plane: PLANE1,
      savedAtMs: this.clock.now(),
      lastTickAtMs: this.lastTickAtMs,
      jobs,
    };
  }

  restoreState(snapshot: SchedulerStateSnapshot): void {
    assertPlane1(snapshot.plane, 'restoreState');
    // A snapshot can carry progress missing from this daemon even if some of
    // its fields predate live progress. Merge each field independently.
    this.lastTickAtMs = latestKnownTimestamp(this.lastTickAtMs, snapshot.lastTickAtMs);
    for (const persisted of snapshot.jobs) {
      const job = this.jobs.get(persisted.jobId);
      if (!job) {
        continue;
      }
      job.lastScheduledSlotMs = latestKnownTimestamp(
        job.lastScheduledSlotMs,
        persisted.lastScheduledSlotMs,
      );
      if (job.scheduleKind === 'one_shot' && persisted.completed) {
        job.completion = {
          completed: true,
          completedAtMs: latestKnownTimestamp(
            job.completion.completedAtMs,
            persisted.completedAtMs,
          ),
        };
      }
      for (const key of persisted.executedSlotKeys) {
        job.executedSlotKeys.add(key);
      }
    }
  }

  start(): Promise<void> {
    if (this.lifecycle === 'draining' || this.stopPromise !== null) {
      return Promise.reject(new Error('Cannot start scheduler while draining'));
    }
    if (this.startPromise !== null) {
      return this.startPromise;
    }
    if (this.lifecycle === 'running') {
      return Promise.resolve();
    }
    this.lifecycle = 'running';
    this.startedAtMs = this.clock.now();
    this.lastTickAtMs = latestKnownTimestamp(this.lastTickAtMs, this.startedAtMs);
    const generation = ++this.runGeneration;

    const healthStartPromise = this.healthServerConfig
      ? this.startHealthServer(this.healthServerConfig)
      : null;
    this.healthStartPromise = healthStartPromise;
    const startPromise = this.finishStart(generation, healthStartPromise).finally(() => {
      if (this.startPromise === startPromise) {
        this.startPromise = null;
      }
    });
    this.startPromise = startPromise;
    return startPromise;
  }

  private async finishStart(
    generation: number,
    healthStartPromise: Promise<void> | null,
  ): Promise<void> {
    try {
      await healthStartPromise;
      if (this.healthStartPromise === healthStartPromise) {
        this.healthStartPromise = null;
      }
      if (this.lifecycle !== 'running' || generation !== this.runGeneration) {
        return;
      }

      if (this.installSignalHandlers) {
        this.attachSignalHandlers();
      }

      this.recordAudit('daemon_started', undefined, {
        jobCount: this.jobs.size,
        tickIntervalMs: this.tickIntervalMs,
        healthPort: this.boundHealthPort,
      });

      if (this.lifecycle !== 'running' || generation !== this.runGeneration) {
        return;
      }

      await this.tickForGeneration(generation);
      this.scheduleNextTick(generation);
    } catch (error) {
      if (generation === this.runGeneration && this.lifecycle === 'running') {
        this.clearTickTimer();
        this.detachSignalHandlers();
        if (this.healthStartPromise === healthStartPromise) {
          this.healthStartPromise = null;
        }
        try {
          await this.stopHealthServer();
        } finally {
          if (generation === this.runGeneration && this.lifecycle === 'running') {
            this.lifecycle = 'stopped';
          }
        }
      } else if (generation === this.runGeneration) {
        if (this.healthStartPromise === healthStartPromise) {
          this.healthStartPromise = null;
        }
      }
      throw error;
    }
  }

  /**
   * Explicitly notifies the daemon that the host woke from sleep/suspension
   * and triggers an immediate catch-up evaluation tick.
   */
  async notifyWake(nowMs?: number): Promise<void> {
    await this.tick(nowMs);
  }

  /**
   * Evaluates all registered jobs at `nowMs` (serialized single-flight so
   * concurrent ticks and wake callbacks can never double-dispatch a slot).
   */
  async tick(explicitNowMs?: number): Promise<void> {
    return this.enqueueTick(explicitNowMs);
  }

  private tickForGeneration(generation: number): Promise<void> {
    return this.enqueueTick(undefined, generation);
  }

  private enqueueTick(
    explicitNowMs?: number,
    expectedGeneration?: number,
  ): Promise<void> {
    const run = this.tickChain.then(() => {
      if (
        expectedGeneration !== undefined &&
        (this.lifecycle !== 'running' ||
          expectedGeneration !== this.runGeneration)
      ) {
        return;
      }
      return this.evaluateTick(explicitNowMs);
    });
    this.tickChain = run.catch(() => {
      // Keep the serialization chain healthy even if an internal callback failed.
    });
    return run;
  }

  stop(options?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    if (this.lifecycle === 'stopped') {
      return Promise.resolve();
    }

    const drainTimeoutMs = Math.max(
      50,
      options?.drainTimeoutMs ?? this.drainTimeoutMs,
    );
    this.lifecycle = 'draining';
    this.clearTickTimer();
    this.detachSignalHandlers();
    this.stopPromise = Promise.resolve().then(() => this.finishStop(drainTimeoutMs));
    return this.stopPromise;
  }

  private async finishStop(drainTimeoutMs: number): Promise<void> {
    let drainError: unknown;
    let hasDrainError = false;

    try {
      this.recordAudit('daemon_draining', undefined, {
        activeRuns: this.activeRunPromises.size,
        drainTimeoutMs,
      });

      if (this.activeRunPromises.size > 0) {
        await this.awaitActiveRunsWithTimeout(drainTimeoutMs);
      }
    } catch (error) {
      drainError = error;
      hasDrainError = true;
    } finally {
      const healthStart = this.healthStartPromise;
      await healthStart?.catch(() => undefined);
      if (this.healthStartPromise === healthStart) {
        this.healthStartPromise = null;
      }
      try {
        await this.stopHealthServer();
      } finally {
        this.lifecycle = 'stopped';
        this.startPromise = null;
        this.stopPromise = null;
      }
    }

    if (hasDrainError) {
      throw drainError;
    }

    this.recordAudit('daemon_stopped', undefined, {
      remainingActiveRuns: this.activeRunPromises.size,
    });
  }

  private scheduleNextTick(generation: number): void {
    if (this.lifecycle !== 'running' || generation !== this.runGeneration) {
      return;
    }
    this.clearTickTimer();
    this.tickTimer = this.clock.setTimeout(() => {
      this.tickTimer = null;
      void this.tickForGeneration(generation).finally(() => {
        this.scheduleNextTick(generation);
      });
    }, this.tickIntervalMs);
    this.tickTimer.unref?.();
  }

  private clearTickTimer(): void {
    if (this.tickTimer !== null) {
      this.clock.clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private async evaluateTick(explicitNowMs?: number): Promise<void> {
    if (this.lifecycle === 'draining') {
      return;
    }
    const nowMs = explicitNowMs ?? this.clock.now();
    const previousTickAtMs = this.lastTickAtMs;
    if (previousTickAtMs !== null && nowMs < previousTickAtMs) {
      return;
    }
    this.lastTickAtMs = nowMs;

    if (
      previousTickAtMs !== null &&
      nowMs - previousTickAtMs >
        this.tickIntervalMs + this.sleepDetectionThresholdMs
    ) {
      this.recordAudit('wake_detected', undefined, {
        previousTickIso: new Date(previousTickAtMs).toISOString(),
        currentTickIso: new Date(nowMs).toISOString(),
        sleepDurationMs: nowMs - previousTickAtMs,
      });
    }

    const dispatches: ScheduledJobInvocation[] = [];

    for (const job of this.jobs.values()) {
      if (!job.enabled || job.completion.completed) {
        continue;
      }

      if (job.scheduleKind === 'cron') {
        const invocation = this.evaluateCronJob(job, nowMs);
        if (invocation) {
          dispatches.push(invocation);
        }
      } else {
        const invocation = this.evaluateOneShotJob(job, nowMs);
        if (invocation) {
          dispatches.push(invocation);
        }
      }
    }

    if (dispatches.length === 0) {
      return;
    }

    await Promise.all(
      dispatches.map((invocation) => this.executeTrackedDispatch(invocation)),
    );
  }

  private evaluateCronJob(
    job: InternalJobState,
    nowMs: number,
  ): ScheduledJobInvocation | null {
    if (!job.parsedCron || !job.timezone) {
      return null;
    }

    const afterMs = job.lastScheduledSlotMs ?? job.registeredAtMs - 1;
    const summary = summarizeCronWindow(
      job.parsedCron,
      job.timezone,
      afterMs,
      nowMs,
    );
    if (summary.latestSlotMs === null) {
      return null;
    }

    const latestSlotMs = summary.latestSlotMs;
    const earlierCount = summary.earlierCount;
    const earlierSampleSlots = summary.earlierSampleSlots;
    job.lastScheduledSlotMs = latestSlotMs;

    const ageMs = nowMs - latestSlotMs;
    const isLatestOnTime = ageMs <= job.graceWindowMs;

    if (job.misfirePolicy === 'skip') {
      if (!isLatestOnTime) {
        this.recordAudit('slot_skipped_misfire', job.jobId, {
          skippedCount: earlierCount + 1,
          latestSlotIso: new Date(latestSlotMs).toISOString(),
          ageMs,
        });
        return null;
      }
      if (earlierCount > 0) {
        this.recordAudit('slot_skipped_misfire', job.jobId, {
          skippedCount: earlierCount,
          skippedSlotIsos: earlierSampleSlots.map((ms) =>
            new Date(ms).toISOString(),
          ),
        });
      }
      return this.prepareInvocation(job, latestSlotMs, nowMs, 'cron', 0, []);
    }

    // coalesce_once: execute at most ONE run (the exact latest slot <= nowMs) to prevent catch-up storms.
    if (earlierCount > 0) {
      this.recordAudit('misfire_coalesced', job.jobId, {
        coalescedCount: earlierCount,
        coalescedSlotIsos: earlierSampleSlots.map((ms) =>
          new Date(ms).toISOString(),
        ),
        executedSlotIso: new Date(latestSlotMs).toISOString(),
      });
    }

    const triggerSource: 'cron' | 'wake_catchup' =
      isLatestOnTime && earlierCount === 0 ? 'cron' : 'wake_catchup';

    return this.prepareInvocation(
      job,
      latestSlotMs,
      nowMs,
      triggerSource,
      earlierCount,
      earlierSampleSlots,
    );
  }

  private evaluateOneShotJob(
    job: InternalJobState,
    nowMs: number,
  ): ScheduledJobInvocation | null {
    if (job.runAtMs === undefined || nowMs < job.runAtMs) {
      return null;
    }

    const ageMs = nowMs - job.runAtMs;
    const isOnTime = ageMs <= job.graceWindowMs;

    job.completion = { completed: true, completedAtMs: nowMs };
    job.lastScheduledSlotMs = job.runAtMs;

    if (!isOnTime && job.misfirePolicy === 'skip') {
      this.recordAudit('slot_skipped_misfire', job.jobId, {
        skippedCount: 1,
        scheduledSlotIso: new Date(job.runAtMs).toISOString(),
        ageMs,
      });
      return null;
    }

    const triggerSource: 'one_shot' | 'wake_catchup' = isOnTime
      ? 'one_shot'
      : 'wake_catchup';

    return this.prepareInvocation(job, job.runAtMs, nowMs, triggerSource, 0, []);
  }

  private prepareInvocation(
    job: InternalJobState,
    scheduledSlotMs: number,
    firedAtMs: number,
    triggerSource: 'cron' | 'one_shot' | 'wake_catchup',
    coalescedCount: number,
    coalescedSampleSlots: readonly number[],
  ): ScheduledJobInvocation | null {
    const idempotencyKey = buildScheduledIdempotencyKey(
      job.scheduleKind,
      job.jobId,
      scheduledSlotMs,
    );

    if (job.executedSlotKeys.has(idempotencyKey)) {
      this.recordAudit('slot_duplicate_suppressed', job.jobId, {
        idempotencyKey,
        scheduledSlotIso: new Date(scheduledSlotMs).toISOString(),
      });
      return null;
    }
    job.executedSlotKeys.add(idempotencyKey);

    return {
      plane: PLANE1,
      jobId: job.jobId,
      scheduleKind: job.scheduleKind,
      scheduledSlotMs,
      scheduledSlotIso: new Date(scheduledSlotMs).toISOString(),
      firedAtMs,
      firedAtIso: new Date(firedAtMs).toISOString(),
      idempotencyKey,
      triggerSource,
      coalescedCount,
      coalescedSlotIsos: coalescedSampleSlots.map((ms) =>
        new Date(ms).toISOString(),
      ),
    };
  }

  private executeTrackedDispatch(
    invocation: ScheduledJobInvocation,
  ): Promise<void> {
    this.recordAudit('slot_dispatched', invocation.jobId, {
      idempotencyKey: invocation.idempotencyKey,
      scheduledSlotIso: invocation.scheduledSlotIso,
      triggerSource: invocation.triggerSource,
      coalescedCount: invocation.coalescedCount,
    });

    const promise = Promise.resolve()
      .then(() => this.onDispatch(invocation))
      .catch((error: unknown) => {
        this.recordAudit('slot_dispatch_failed', invocation.jobId, {
          idempotencyKey: invocation.idempotencyKey,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.activeRunPromises.delete(promise);
      });

    this.activeRunPromises.add(promise);
    return promise;
  }

  private async awaitActiveRunsWithTimeout(
    drainTimeoutMs: number,
  ): Promise<void> {
    const allRuns = Promise.allSettled([...this.activeRunPromises]);
    let timeoutHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutHandle = globalThis.setTimeout(resolve, drainTimeoutMs);
      timeoutHandle.unref?.();
    });
    try {
      await Promise.race([allRuns, timeoutPromise]);
    } finally {
      if (timeoutHandle !== null) {
        globalThis.clearTimeout(timeoutHandle);
      }
    }
  }

  private attachSignalHandlers(): void {
    this.detachSignalHandlers();
    this.sigtermListener = () => {
      void this.stop();
    };
    this.sigintListener = () => {
      void this.stop();
    };
    process.on('SIGTERM', this.sigtermListener);
    process.on('SIGINT', this.sigintListener);
  }

  private detachSignalHandlers(): void {
    if (this.sigtermListener) {
      process.off('SIGTERM', this.sigtermListener);
      this.sigtermListener = null;
    }
    if (this.sigintListener) {
      process.off('SIGINT', this.sigintListener);
      this.sigintListener = null;
    }
  }

  private async startHealthServer(config: HealthServerConfig): Promise<void> {
    const host = config.host ?? '127.0.0.1';
    const server = http.createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const urlPath = (req.url ?? '/').split('?')[0];
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'method_not_allowed' }));
          return;
        }
        if (urlPath === '/healthz') {
          const status = this.getHealthStatus();
          const code = status.status === 'stopped' ? 503 : 200;
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(status));
          return;
        }
        if (urlPath === '/readyz') {
          const status = this.getHealthStatus();
          const code = status.status === 'running' ? 200 : 503;
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(status));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      },
    );

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    this.healthHttpServer = server;
    this.boundHealthPort =
      address && typeof address === 'object' ? address.port : config.port;
  }

  private stopHealthServer(): Promise<void> {
    const server = this.healthHttpServer;
    this.healthHttpServer = null;
    this.boundHealthPort = null;
    if (!server) {
      return this.healthStopPromise ?? Promise.resolve();
    }
    const previousStop = this.healthStopPromise;
    const stopPromise = (async () => {
      if (previousStop) {
        await previousStop;
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    })().finally(() => {
      if (this.healthStopPromise === stopPromise) {
        this.healthStopPromise = null;
      }
    });
    this.healthStopPromise = stopPromise;
    return stopPromise;
  }

  private recordAudit(
    kind: SchedulerAuditEventKind,
    jobId: string | undefined,
    detail: Record<string, unknown>,
  ): void {
    const timestampMs = this.clock.now();
    const event: SchedulerAuditEvent = {
      timestampMs,
      timestampIso: new Date(timestampMs).toISOString(),
      plane: PLANE1,
      kind,
      ...(jobId !== undefined ? { jobId } : {}),
      detail,
    };
    this.auditEvents.push(event);
    this.onAuditEvent?.(event);
  }
}
