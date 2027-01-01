import { assertValidTimeZone, parseCronExpression } from './cron.js';
import { Plane1AutomationRuntime, type Plane1AutomationRuntimeOptions } from './daemon-runtime.js';
import type { AlertAuthMode, BoundGatewayAddress, GatewayAuditEvent, InboundDedupStore, SignedInboundGatewayOptions } from './gateway.js';
import { SingleActiveLeaseCoordinator, type CutoverApprovalReceipt, type LeaseStore } from './lease-coordinator.js';
import type { HealthServerConfig, ScheduledJobDefinition, SchedulerAuditEvent, SchedulerDaemonOptions, SchedulerHealthStatus } from './scheduler.js';
import { GatewaySecurityError, PLANE1, assertPlane1, systemClock, type AutomationPlane, type Clock, type MisfirePolicy, type OwnerPlane } from './types.js';

export type ManagedDaemonLifecycleStatus = 'disabled' | 'stopped' | 'starting' | 'running' | 'draining';
export type ManagedDaemonStateErrorReason = 'DAEMON_DRAINING';
export class ManagedDaemonConfigError extends Error {
  readonly code = 'MANAGED_DAEMON_CONFIG_ERROR' as const;
  constructor(readonly field: string, reason: string) { super(`Invalid managed daemon config (${field}): ${reason}`); this.name = 'ManagedDaemonConfigError'; }
}
export class ManagedDaemonStateError extends Error {
  readonly code = 'MANAGED_DAEMON_STATE_ERROR' as const;
  constructor(readonly reason: ManagedDaemonStateErrorReason, detail?: string) {
    super(detail ? `Managed daemon state error (${reason}): ${detail}` : `Managed daemon state error: ${reason}`); this.name = 'ManagedDaemonStateError';
  }
}
export type ManagedGatewayConfigInput = Partial<Omit<SignedInboundGatewayOptions, 'clock' | 'dedupStore' | 'onVerifiedEvent' | 'onAuditEvent'>> & { readonly enabled?: boolean };
export type ManagedGatewayConfig = ManagedGatewayConfigInput & { readonly enabled: boolean; readonly host: '127.0.0.1'; readonly port: number };
export type ManagedSchedulerConfigInput = Pick<SchedulerDaemonOptions, 'sleepDetectionThresholdMs' | 'defaultMisfirePolicy' | 'defaultGraceWindowMs'> & { readonly healthServer?: { readonly host?: string; readonly port: number } };
export type ManagedSchedulerConfig = Pick<SchedulerDaemonOptions, 'sleepDetectionThresholdMs' | 'defaultMisfirePolicy' | 'defaultGraceWindowMs' | 'healthServer'>;
export interface ManagedAutomationDaemonConfig {
  readonly plane: AutomationPlane; readonly enabled: boolean; readonly holderId: string;
  readonly tickIntervalMs: number; readonly drainTimeoutMs: number; readonly leaseTtlMs: number;
  readonly installSignalHandlers: boolean; readonly gateway: ManagedGatewayConfig; readonly scheduler: ManagedSchedulerConfig;
}
export type ManagedAutomationDaemonConfigInput = Partial<Omit<ManagedAutomationDaemonConfig, 'gateway' | 'scheduler'>> & { readonly gateway?: ManagedGatewayConfigInput; readonly scheduler?: ManagedSchedulerConfigInput };
export interface LoadManagedAutomationDaemonConfigOptions { readonly env?: Readonly<Record<string, string | undefined>>; readonly configJson?: string; readonly overrides?: Partial<ManagedAutomationDaemonConfigInput>; }
export interface ManagedJobRegistrationOptions { readonly initialOwnerPlane?: OwnerPlane; readonly cutoverApprovalReceipt?: CutoverApprovalReceipt; }
export type ManagedInitialJobDefinition = ScheduledJobDefinition & ManagedJobRegistrationOptions;
export interface CreateManagedAutomationDaemonOptions
  extends Partial<ManagedAutomationDaemonConfigInput>, Pick<Plane1AutomationRuntimeOptions, 'resolveWebhookJobId' | 'onExecuteWebhook' | 'onLeaseOutcome'> {
  readonly config?: Partial<ManagedAutomationDaemonConfigInput>; readonly clock?: Clock; readonly leaseCoordinator?: SingleActiveLeaseCoordinator;
  readonly leaseStore?: LeaseStore; readonly cutoverReceiptSigningSecret?: string; readonly dedupStore?: InboundDedupStore;
  readonly jobs?: readonly ManagedInitialJobDefinition[]; readonly onExecuteScheduled?: Plane1AutomationRuntimeOptions['onExecuteScheduled'];
  readonly onSchedulerAuditEvent?: (event: SchedulerAuditEvent) => void; readonly onGatewayAuditEvent?: (event: GatewayAuditEvent) => void;
}
export interface ManagedDaemonHealthSnapshot {
  readonly ok: boolean; readonly plane: AutomationPlane; readonly enabled: boolean; readonly status: ManagedDaemonLifecycleStatus; readonly holderId: string;
  readonly startedAtIso: string | null; readonly stoppedAtIso: string | null; readonly uptimeMs: number; readonly serverTimeIso: string;
  readonly scheduler: SchedulerHealthStatus; readonly gateway: { readonly enabled: boolean; readonly listening: boolean; readonly address: BoundGatewayAddress | null };
  readonly registeredJobIds: readonly string[]; readonly startCount: number; readonly stopCount: number;
}
export interface ManagedAutomationDaemon {
  readonly enabled: boolean; readonly holderId: string; readonly leaseCoordinator: SingleActiveLeaseCoordinator;
  start(): Promise<ManagedDaemonHealthSnapshot>; stop(options?: { readonly drainTimeoutMs?: number }): Promise<ManagedDaemonHealthSnapshot>;
  registerJob(job: ScheduledJobDefinition, options?: ManagedJobRegistrationOptions): Promise<void>;
  getHealthSnapshot(): ManagedDaemonHealthSnapshot; getBoundGatewayAddress(): BoundGatewayAddress | null;
  getSchedulerAuditEvents(): readonly SchedulerAuditEvent[]; getGatewayAuditEvents(): readonly GatewayAuditEvent[];
}

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const ALERT_MODES = new Set<AlertAuthMode>(['hmac', 'bearer', 'hmac_or_bearer', 'hmac_and_bearer']);
const MISFIRE_POLICIES = new Set<MisfirePolicy>(['coalesce_once', 'skip']);
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const def = <T>(v: unknown, fb: T): unknown => (v !== undefined ? v : fb);
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optRec = (v: unknown, f: string): Record<string, unknown> | undefined => { if (v === undefined) return undefined; if (!isRec(v)) throw new ManagedDaemonConfigError(f, 'must be an object'); return v; };
const safeObserver = <T>(cb?: (e: T) => void): ((e: T) => void) | undefined => (cb ? (e: T) => { try { cb(e); } catch { /* isolate */ } } : undefined);
const assertSafeKeys = (v: unknown, f: string, seen = new WeakSet<object>()): void => {
  if (typeof v !== 'object' || v === null || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) { v.forEach((x) => assertSafeKeys(x, f, seen)); return; }
  for (const k of Object.getOwnPropertyNames(v)) { if (FORBIDDEN.has(k)) throw new ManagedDaemonConfigError(f, 'contains forbidden prototype key'); assertSafeKeys((v as Record<string, unknown>)[k], f, seen); }
};
const parseSafeJson = (raw: string): Record<string, unknown> => {
  let parsed: unknown;
  try { parsed = JSON.parse(raw, (k, v: unknown) => { if (FORBIDDEN.has(k)) throw new ManagedDaemonConfigError('configJson', 'contains forbidden prototype key'); return v; }); }
  catch (err: unknown) { if (err instanceof ManagedDaemonConfigError) throw err; throw new ManagedDaemonConfigError('configJson', 'malformed JSON'); }
  if (!isRec(parsed)) throw new ManagedDaemonConfigError('configJson', 'root must be a JSON object');
  assertSafeKeys(parsed, 'configJson'); return parsed;
};
const envBool = (raw: string | undefined, f: string): boolean | undefined => {
  if (raw === undefined || raw === '') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return true; if (v === 'false' || v === '0') return false;
  throw new ManagedDaemonConfigError(f, 'must be true, false, 1, or 0');
};
const envInt = (raw: string | undefined, f: string): number | undefined => {
  if (raw === undefined || raw === '') return undefined;
  const t = raw.trim();
  if (!/^-?\d+$/.test(t) || !Number.isSafeInteger(Number(t))) throw new ManagedDaemonConfigError(f, 'must be a finite integer');
  return Number(t);
};
const checkInt = (v: unknown, f: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ManagedDaemonConfigError(f, max < Number.MAX_SAFE_INTEGER ? `must be integer in ${min}..${max}` : `must be integer >= ${min}`);
  return v;
};
const optInt = (v: unknown, f: string, min: number, max?: number): number | undefined => (v === undefined ? undefined : checkInt(v, f, min, max));
const checkBool = (v: unknown, f: string): boolean => { if (typeof v !== 'boolean') throw new ManagedDaemonConfigError(f, 'must be a boolean'); return v; };
const checkLoopback = (v: unknown, f: string): '127.0.0.1' => { if (v !== '127.0.0.1') throw new GatewaySecurityError(`${f} must bind exclusively to 127.0.0.1`); return '127.0.0.1'; };
const optStr = (v: unknown, f: string): string | undefined => { if (v === undefined) return undefined; if (typeof v !== 'string') throw new ManagedDaemonConfigError(f, 'must be a string'); return v.length > 0 ? v : undefined; };
const checkEnum = <T extends string>(v: unknown, set: ReadonlySet<T>, f: string): T | undefined => { if (v === undefined) return undefined; if (typeof v !== 'string' || !set.has(v as T)) throw new ManagedDaemonConfigError(f, `invalid ${f}`); return v as T; };
const validateSchedule = (job: ScheduledJobDefinition): void => {
  if (job.schedule.kind === 'cron') { assertValidTimeZone(job.schedule.timezone); parseCronExpression(job.schedule.expression); return; }
  if (job.schedule.kind !== 'one_shot' || typeof job.schedule.runAt !== 'string') throw new ManagedDaemonConfigError('schedule', 'invalid schedule');
  const t = job.schedule.runAt.trim();
  if (!ISO_TZ_RE.test(t) || !Number.isFinite(Date.parse(t))) throw new ManagedDaemonConfigError('schedule.runAt', 'must be ISO-8601 with explicit offset or Z');
};
const raceWithTimeout = async (promise: Promise<unknown>, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null; let timedOut = false;
  const guarded = promise.catch((e: unknown) => { if (!timedOut) throw e; });
  try { await Promise.race([guarded, new Promise<void>((r) => { timer = globalThis.setTimeout(() => { timedOut = true; r(); }, Math.max(0, timeoutMs)); timer.unref?.(); })]); }
  finally { if (timer !== null) globalThis.clearTimeout(timer); }
};
const mergeDefined = (f: string, ...parts: readonly (Record<string, unknown> | undefined)[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const part of parts) { if (!part) continue; assertSafeKeys(part, f); for (const [k, v] of Object.entries(part)) if (v !== undefined) out[k] = v; }
  return out;
};
const mergeLayers = (...layers: readonly (Record<string, unknown> | undefined)[]): Record<string, unknown> => {
  const m = mergeDefined('config', ...layers);
  m.gateway = mergeDefined('gateway', ...layers.map((l) => optRec(l?.gateway, 'gateway')));
  m.scheduler = mergeDefined('scheduler', ...layers.map((l) => optRec(l?.scheduler, 'scheduler')));
  return m;
};

function validateConfig(raw: Record<string, unknown>, defaultEnabled: boolean): ManagedAutomationDaemonConfig {
  assertSafeKeys(raw, 'config');
  try { assertPlane1(def(raw.plane, PLANE1), 'managed-daemon'); } catch { throw new ManagedDaemonConfigError('plane', 'must be "plane1"'); }
  const holderIdRaw = def(raw.holderId, 'plane1-managed-daemon');
  if (typeof holderIdRaw !== 'string' || holderIdRaw.trim().length === 0) throw new ManagedDaemonConfigError('holderId', 'must be a non-empty string');
  const rawGw = optRec(raw.gateway, 'gateway') ?? {}; const labels = rawGw.allowedGitHubIssueLabels;
  if (labels !== undefined && (!Array.isArray(labels) || labels.some((l) => typeof l !== 'string' || l.trim().length === 0))) throw new ManagedDaemonConfigError('gateway.allowedGitHubIssueLabels', 'must be non-empty string array');
  const gateway = mergeDefined('gateway', {
    enabled: checkBool(def(rawGw.enabled, false), 'gateway.enabled'), host: checkLoopback(def(rawGw.host, '127.0.0.1'), 'gateway.host'), port: checkInt(def(rawGw.port, 0), 'gateway.port', 0, 65535),
    githubWebhookSecret: optStr(rawGw.githubWebhookSecret, 'gateway.githubWebhookSecret'), allowedGitHubIssueLabels: labels !== undefined ? [...(labels as string[])] : undefined,
    alertWebhookHmacSecret: optStr(rawGw.alertWebhookHmacSecret, 'gateway.alertWebhookHmacSecret'), alertWebhookBearerToken: optStr(rawGw.alertWebhookBearerToken, 'gateway.alertWebhookBearerToken'),
    alertAuthMode: checkEnum(rawGw.alertAuthMode, ALERT_MODES, 'gateway.alertAuthMode'),
    replayWindowMs: optInt(rawGw.replayWindowMs, 'gateway.replayWindowMs', 1_000), dedupTtlMs: optInt(rawGw.dedupTtlMs, 'gateway.dedupTtlMs', 1_000), maxBodyBytes: optInt(rawGw.maxBodyBytes, 'gateway.maxBodyBytes', 1_024),
  }) as unknown as ManagedGatewayConfig;
  const rawSch = optRec(raw.scheduler, 'scheduler') ?? {}; const rawHs = optRec(rawSch.healthServer, 'scheduler.healthServer');
  const healthServer: HealthServerConfig | undefined = rawHs ? { host: checkLoopback(def(rawHs.host, '127.0.0.1'), 'scheduler.healthServer.host'), port: checkInt(rawHs.port, 'scheduler.healthServer.port', 0, 65535) } : undefined;
  const scheduler = mergeDefined('scheduler', {
    sleepDetectionThresholdMs: optInt(rawSch.sleepDetectionThresholdMs, 'scheduler.sleepDetectionThresholdMs', 1_000),
    defaultMisfirePolicy: checkEnum(rawSch.defaultMisfirePolicy, MISFIRE_POLICIES, 'scheduler.defaultMisfirePolicy'), defaultGraceWindowMs: optInt(rawSch.defaultGraceWindowMs, 'scheduler.defaultGraceWindowMs', 0), healthServer,
  }) as ManagedSchedulerConfig;
  return {
    plane: PLANE1, enabled: checkBool(def(raw.enabled, defaultEnabled), 'enabled'), holderId: holderIdRaw.trim(),
    tickIntervalMs: checkInt(def(raw.tickIntervalMs, 15_000), 'tickIntervalMs', 100), drainTimeoutMs: checkInt(def(raw.drainTimeoutMs, 10_000), 'drainTimeoutMs', 0),
    leaseTtlMs: checkInt(def(raw.leaseTtlMs, 60_000), 'leaseTtlMs', 1_000), installSignalHandlers: checkBool(def(raw.installSignalHandlers, false), 'installSignalHandlers'), gateway, scheduler,
  };
}

export function loadManagedAutomationDaemonConfig(options: LoadManagedAutomationDaemonConfigOptions = {}): ManagedAutomationDaemonConfig {
  const env = options.env ?? process.env;
  const rawJson = options.configJson !== undefined ? options.configJson : env.OPCORBIT_AUTOMATION_CONFIG_JSON || undefined;
  const envLayer: Record<string, unknown> = {
    enabled: envBool(env.OPCORBIT_AUTOMATION_DAEMON_ENABLED, 'enabled'), holderId: env.OPCORBIT_AUTOMATION_HOLDER_ID === '' ? undefined : env.OPCORBIT_AUTOMATION_HOLDER_ID,
    tickIntervalMs: envInt(env.OPCORBIT_AUTOMATION_TICK_INTERVAL_MS, 'tickIntervalMs'), drainTimeoutMs: envInt(env.OPCORBIT_AUTOMATION_DRAIN_TIMEOUT_MS, 'drainTimeoutMs'), leaseTtlMs: envInt(env.OPCORBIT_AUTOMATION_LEASE_TTL_MS, 'leaseTtlMs'),
    gateway: {
      enabled: envBool(env.OPCORBIT_AUTOMATION_GATEWAY_ENABLED, 'gateway.enabled'), host: env.OPCORBIT_AUTOMATION_GATEWAY_HOST || undefined, port: envInt(env.OPCORBIT_AUTOMATION_GATEWAY_PORT, 'gateway.port'),
      githubWebhookSecret: env.OPCORBIT_AUTOMATION_GITHUB_WEBHOOK_SECRET || undefined, alertWebhookHmacSecret: env.OPCORBIT_AUTOMATION_ALERT_HMAC_SECRET || undefined,
      alertWebhookBearerToken: env.OPCORBIT_AUTOMATION_ALERT_BEARER_TOKEN || undefined, alertAuthMode: env.OPCORBIT_AUTOMATION_ALERT_AUTH_MODE || undefined,
    },
  };
  return validateConfig(mergeLayers(rawJson !== undefined ? parseSafeJson(rawJson) : undefined, envLayer, options.overrides as Record<string, unknown> | undefined), false);
}

export function createManagedAutomationDaemon(options: CreateManagedAutomationDaemonOptions = {}): ManagedAutomationDaemon {
  const config = validateConfig(mergeLayers(options.config as Record<string, unknown> | undefined, {
    plane: options.plane, enabled: options.enabled, holderId: options.holderId, tickIntervalMs: options.tickIntervalMs,
    drainTimeoutMs: options.drainTimeoutMs, leaseTtlMs: options.leaseTtlMs, installSignalHandlers: options.installSignalHandlers, gateway: options.gateway, scheduler: options.scheduler,
  }), true);
  const clock = options.clock ?? systemClock;
  const leaseCoordinator = options.leaseCoordinator ?? new SingleActiveLeaseCoordinator({ clock, defaultLeaseTtlMs: config.leaseTtlMs, store: options.leaseStore, cutoverReceiptSigningSecret: options.cutoverReceiptSigningSecret });
  let status: ManagedDaemonLifecycleStatus = config.enabled ? 'stopped' : 'disabled';
  let startedAtMs: number | null = null; let stoppedAtMs: number | null = null; let startCount = 0; let stopCount = 0; let activeSchStops = 0;
  let startPromise: Promise<ManagedDaemonHealthSnapshot> | null = null; let stopPromise: Promise<ManagedDaemonHealthSnapshot> | null = null;
  let activeAttempt: { cancelled: boolean; schedulerReady: boolean; drainTriggered: boolean; jobsPaused: boolean; earlyStop: Promise<void> | null } | null = null;
  let sigterm: (() => void) | null = null; let sigint: (() => void) | null = null;
  const getStatus = (): ManagedDaemonLifecycleStatus => status;
  const isStopping = (): boolean => status === 'draining' || status === 'stopped' || Boolean(activeAttempt?.cancelled);
  const stopSch = (ms: number): Promise<void> => { activeSchStops += 1; return runtime.scheduler.stop({ drainTimeoutMs: ms }).finally(() => { activeSchStops -= 1; }); };
  const registeredJobs = new Map<string, { readonly job: ScheduledJobDefinition; readonly options?: ManagedJobRegistrationOptions }>();
  const pendingRegisterIds = new Set<string>();
  const userSchAudit = safeObserver(options.onSchedulerAuditEvent);
  const runtime = new Plane1AutomationRuntime({
    holderId: config.holderId, leaseCoordinator, leaseTtlMs: config.leaseTtlMs,
    schedulerOptions: {
      clock, tickIntervalMs: config.tickIntervalMs, drainTimeoutMs: config.drainTimeoutMs, ...config.scheduler, installSignalHandlers: false,
      onAuditEvent: (ev) => {
        if (ev.kind === 'daemon_started' && activeAttempt) {
          activeAttempt.schedulerReady = true;
          if (activeAttempt.cancelled && !activeAttempt.earlyStop) {
            activeAttempt.jobsPaused = true; for (const id of registeredJobs.keys()) runtime.scheduler.setJobEnabled(id, false);
            activeAttempt.earlyStop = stopSch(50).catch(() => undefined);
          }
        }
        userSchAudit?.(ev);
      },
    },
    ...(config.gateway.enabled ? { gatewayOptions: { ...config.gateway, clock, dedupStore: options.dedupStore, onAuditEvent: safeObserver(options.onGatewayAuditEvent) } } : {}),
    onExecuteScheduled: options.onExecuteScheduled ?? (() => {}), onLeaseOutcome: options.onLeaseOutcome,
    resolveWebhookJobId: (ev) => { if (isStopping()) throw new ManagedDaemonStateError('DAEMON_DRAINING', 'Rejecting webhook while draining'); return options.resolveWebhookJobId ? options.resolveWebhookJobId(ev) : `webhook:${ev.eventKind}`; },
    onExecuteWebhook: async (ev, ctx) => { if (isStopping()) throw new ManagedDaemonStateError('DAEMON_DRAINING', 'Rejecting webhook while draining'); if (options.onExecuteWebhook) await options.onExecuteWebhook(ev, ctx); },
  });
  for (const { initialOwnerPlane, cutoverApprovalReceipt, ...jobDef } of options.jobs ?? []) {
    runtime.scheduler.registerJob(jobDef);
    registeredJobs.set(jobDef.jobId.trim(), { job: jobDef, options: { initialOwnerPlane, cutoverApprovalReceipt } });
  }
  const detachSignals = (): void => { if (sigterm) { process.off('SIGTERM', sigterm); sigterm = null; } if (sigint) { process.off('SIGINT', sigint); sigint = null; } };
  const attachSignals = (): void => { detachSignals(); sigterm = () => { void stop().catch(() => undefined); }; sigint = () => { void stop().catch(() => undefined); }; process.on('SIGTERM', sigterm); process.on('SIGINT', sigint); };
  const rollbackStart = async (earlyStop?: Promise<void> | null): Promise<void> => {
    try { await raceWithTimeout(earlyStop ?? stopSch(50), 100); } catch { /* isolate */ }
    try { if (runtime.gateway) await raceWithTimeout(runtime.gateway.stop(), 50); } catch { /* isolate */ }
    try { detachSignals(); } catch { /* isolate */ }
  };
  const syncLeaseJob = async (job: ScheduledJobDefinition, regOpts?: ManagedJobRegistrationOptions): Promise<void> => {
    const jobId = job.jobId.trim();
    if (await leaseCoordinator.getJob(jobId)) return;
    await leaseCoordinator.registerJob({
      plane: job.plane, jobId, displayName: job.displayName ?? jobId, scheduleKind: job.schedule.kind,
      ...(job.schedule.kind === 'cron' ? { cronExpression: job.schedule.expression, timezone: job.schedule.timezone } : { oneShotRunAt: job.schedule.runAt }),
      misfirePolicy: job.misfirePolicy, initialOwnerPlane: regOpts?.initialOwnerPlane, cutoverApprovalReceipt: regOpts?.cutoverApprovalReceipt, enabled: job.enabled,
    });
  };
  const getHealthSnapshot = (): ManagedDaemonHealthSnapshot => {
    const nowMs = clock.now(); const sch = runtime.scheduler.getHealthStatus(); const addr = runtime.gateway?.getAddress() ?? null;
    const ok = status === 'disabled' ? true : status === 'running' && sch.status === 'running' && (!config.gateway.enabled || addr !== null);
    return Object.freeze({
      ok, plane: PLANE1, enabled: config.enabled, status, holderId: config.holderId,
      startedAtIso: startedAtMs !== null ? new Date(startedAtMs).toISOString() : null, stoppedAtIso: stoppedAtMs !== null ? new Date(stoppedAtMs).toISOString() : null,
      uptimeMs: (status === 'running' || status === 'draining') && startedAtMs !== null ? Math.max(0, nowMs - startedAtMs) : 0, serverTimeIso: new Date(nowMs).toISOString(),
      scheduler: Object.freeze({ ...sch, jobs: Object.freeze(sch.jobs.map((j) => Object.freeze({ ...j }))) }),
      gateway: Object.freeze({ enabled: config.gateway.enabled, listening: addr !== null, address: addr ? Object.freeze({ ...addr }) : null }),
      registeredJobIds: Object.freeze([...registeredJobs.keys()]), startCount, stopCount,
    });
  };
  const drainStop = async (overrideDrainMs?: number): Promise<ManagedDaemonHealthSnapshot> => {
    const drainMs = overrideDrainMs ?? config.drainTimeoutMs; status = 'draining'; let gwErr: unknown;
    const gwStop = runtime.gateway ? raceWithTimeout(runtime.gateway.stop(), drainMs).catch((e: unknown) => { gwErr = e; }) : Promise.resolve();
    try { await raceWithTimeout(stopSch(drainMs), drainMs + 50); }
    finally { try { await gwStop; if (gwErr !== undefined) throw gwErr; } finally { detachSignals(); status = 'stopped'; stoppedAtMs = clock.now(); stopCount += 1; } }
    return getHealthSnapshot();
  };
  const start = async (): Promise<ManagedDaemonHealthSnapshot> => {
    if (status === 'disabled') return getHealthSnapshot();
    if (status === 'draining' || stopPromise !== null || activeSchStops > 0) throw new ManagedDaemonStateError('DAEMON_DRAINING', 'Cannot start while draining');
    if (status === 'running') return getHealthSnapshot();
    if (status === 'starting' && startPromise) return startPromise;
    status = 'starting';
    const attempt = { cancelled: false, schedulerReady: false, drainTriggered: false, jobsPaused: false, earlyStop: null as Promise<void> | null };
    activeAttempt = attempt;
    const restoreJobs = (): void => { if (!attempt.jobsPaused) return; attempt.jobsPaused = false; for (const [id, entry] of registeredJobs) runtime.scheduler.setJobEnabled(id, entry.job.enabled ?? true); };
    const abortStart = async (): Promise<ManagedDaemonHealthSnapshot> => { if (!attempt.drainTriggered) { await rollbackStart(attempt.earlyStop); status = 'stopped'; } restoreJobs(); return getHealthSnapshot(); };
    startPromise = (async (): Promise<ManagedDaemonHealthSnapshot> => {
      try {
        for (const entry of registeredJobs.values()) { if (attempt.cancelled) return abortStart(); await syncLeaseJob(entry.job, entry.options); }
        if (attempt.cancelled) return abortStart();
        await runtime.gateway?.start(); if (attempt.cancelled) return abortStart();
        if (config.installSignalHandlers) attachSignals();
        await runtime.scheduler.start(); if (attempt.cancelled) return abortStart();
        status = 'running'; startedAtMs = clock.now(); startCount += 1; return getHealthSnapshot();
      } catch (err: unknown) { if (!attempt.drainTriggered) { await rollbackStart(attempt.earlyStop); status = 'stopped'; } restoreJobs(); throw err; }
      finally { if (activeAttempt === attempt) { activeAttempt = null; startPromise = null; } }
    })();
    return startPromise;
  };
  const stop = async (stopOptions?: { readonly drainTimeoutMs?: number }): Promise<ManagedDaemonHealthSnapshot> => {
    const ms = optInt(stopOptions?.drainTimeoutMs, 'drainTimeoutMs', 0);
    if (status === 'disabled' || status === 'stopped') return getHealthSnapshot();
    if (stopPromise) return stopPromise;
    const attempt = status === 'starting' ? activeAttempt : null; if (attempt) attempt.cancelled = true;
    const waitStart = status === 'starting' && !attempt?.schedulerReady ? startPromise : null;
    if (attempt?.schedulerReady) attempt.drainTriggered = true;
    stopPromise = (async () => {
      try { if (waitStart) await waitStart.catch(() => undefined); return !waitStart || getStatus() === 'running' ? await drainStop(ms) : getHealthSnapshot(); }
      finally { stopPromise = null; }
    })();
    return stopPromise;
  };
  const registerJob = async (job: ScheduledJobDefinition, regOpts?: ManagedJobRegistrationOptions): Promise<void> => {
    assertPlane1(job.plane, `registerJob(${job.jobId})`); const jobId = job.jobId.trim();
    if (jobId.length === 0) throw new ManagedDaemonConfigError('jobId', 'must be a non-empty string');
    if (registeredJobs.has(jobId) || pendingRegisterIds.has(jobId)) throw new Error(`Duplicate jobId registered in managed daemon: "${jobId}"`);
    validateSchedule(job); pendingRegisterIds.add(jobId);
    try { await syncLeaseJob(job, regOpts); runtime.scheduler.registerJob(job); registeredJobs.set(jobId, { job, options: regOpts }); }
    finally { pendingRegisterIds.delete(jobId); }
  };
  return {
    get enabled() { return config.enabled; }, get holderId() { return config.holderId; }, leaseCoordinator, start, stop, registerJob, getHealthSnapshot,
    getBoundGatewayAddress: () => runtime.gateway?.getAddress() ?? null, getSchedulerAuditEvents: () => runtime.scheduler.getAuditEvents(), getGatewayAuditEvents: () => runtime.gateway?.getAuditEvents() ?? [],
  };
}
