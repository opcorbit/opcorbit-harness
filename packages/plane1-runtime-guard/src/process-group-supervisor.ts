import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  PermissionSingleTrackEnforcer,
  type SubprocessPermissionModeConfig,
  type UnexpectedInteractivePromptError,
} from './permission-single-track.ts';
import type { SerialBucketLease } from './serial-bucket-mutex.ts';
import {
  SessionFenceRegistry,
  type SessionFenceRecord,
} from './session-fence.ts';
import {
  createGuardAuditEvent,
  emitGuardAudit,
  type GuardAuditSink,
} from './types.ts';

export const DEFAULT_GRACE_PERIOD_MS = 1_000 as const;
export const MAX_KILL_SLA_MS = 5_000 as const;
export const DEFAULT_KILL_POLL_INTERVAL_MS = 25 as const;
export const DEFAULT_STALL_IDLE_TIMEOUT_MS = 25_000 as const;
export const DEFAULT_DOUBLE_ESC_WINDOW_MS = 600 as const;

export type TerminationReason =
  | 'c01_revocation'
  | 'double_esc_abort'
  | 'stall_reaped'
  | 'permission_single_track_violation'
  | 'manual_kill'
  | (string & {});

export class ProcessGroupKillSlaError extends Error {
  readonly code = 'ERR_PROCESS_GROUP_KILL_SLA_EXCEEDED' as const;
  readonly pgid: number;
  readonly elapsedMs: number;
  readonly maxTotalSlaMs: number;

  constructor(pgid: number, elapsedMs: number, maxTotalSlaMs: number) {
    super(
      `Process group -${pgid} still alive after ${Math.round(elapsedMs)}ms (SLA=${maxTotalSlaMs}ms)`,
    );
    this.name = 'ProcessGroupKillSlaError';
    this.pgid = pgid;
    this.elapsedMs = elapsedMs;
    this.maxTotalSlaMs = maxTotalSlaMs;
  }
}

/**
 * Probes whether ANY process in POSIX process group `pgid` is still alive.
 * Returns `false` strictly when `process.kill(-pgid, 0)` throws `ESRCH`.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return false;
    }
    // EPERM implies the process group still exists (owned by another uid)
    return true;
  }
}

/**
 * Probes whether a single PID is still alive (`false` strictly on `ESRCH`).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

function sendProcessGroupSignal(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return false;
    }
    throw err;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export interface TerminateProcessGroupOptions {
  readonly gracePeriodMs?: number;
  readonly maxTotalSlaMs?: number;
  readonly pollIntervalMs?: number;
  readonly reason?: TerminationReason;
  /**
   * Optional known descendant PIDs to double-verify `ESRCH` alongside `-pgid`.
   */
  readonly verifyPids?: readonly number[];
}

export interface ProcessGroupTerminationReport {
  readonly pgid: number;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly reason: TerminationReason;
  readonly sigtermSentAtMs: number;
  readonly sigkillSentAtMs: number | null;
  readonly escalatedToSigkill: boolean;
  readonly confirmedZeroOrphans: boolean;
  readonly durationMs: number;
  readonly withinSla: boolean;
  readonly fencedRecord: SessionFenceRecord | null;
}

/**
 * R1-05b C01 POSIX Process Group Force-Kill primitive.
 *
 * 1. Sends `SIGTERM` to the entire process group (`process.kill(-pgid, 'SIGTERM')`).
 * 2. Polls `process.kill(-pgid, 0)` up to `gracePeriodMs` (default 1000ms).
 * 3. If ANY process (including grandchildren) remains alive, escalates immediately
 *    to `SIGKILL` (`process.kill(-pgid, 'SIGKILL')`).
 * 4. Continues polling (re-issuing `SIGKILL` if a fork raced) until `ESRCH` confirms
 *    0 surviving orphans, strictly within `maxTotalSlaMs` (default 5000ms).
 */
export async function terminateProcessGroup(
  pgid: number,
  options: TerminateProcessGroupOptions = {},
): Promise<ProcessGroupTerminationReport> {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    throw new RangeError(`Invalid pgid: ${String(pgid)}`);
  }

  const maxTotalSlaMs = Math.min(
    MAX_KILL_SLA_MS,
    Math.max(100, options.maxTotalSlaMs ?? MAX_KILL_SLA_MS),
  );
  const gracePeriodMs = Math.min(
    Math.max(0, options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS),
    Math.max(0, maxTotalSlaMs - 200),
  );
  const pollIntervalMs = Math.max(
    10,
    Math.min(100, options.pollIntervalMs ?? DEFAULT_KILL_POLL_INTERVAL_MS),
  );
  const reason: TerminationReason = options.reason ?? 'c01_revocation';
  const verifyPids = options.verifyPids ?? [];

  const startedAt = performance.now();
  const sigtermSentAtMs = Date.now();
  let sigkillSentAtMs: number | null = null;
  let escalatedToSigkill = false;

  const isAnyAlive = (): boolean => {
    if (isProcessGroupAlive(pgid)) return true;
    for (const pid of verifyPids) {
      if (isPidAlive(pid)) return true;
    }
    return false;
  };

  // Phase 1: Send SIGTERM to the entire process group (-pgid)
  const termDelivered = sendProcessGroupSignal(pgid, 'SIGTERM');
  if (!termDelivered && !isAnyAlive()) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    return {
      pgid,
      sessionId: null,
      runId: null,
      reason,
      sigtermSentAtMs,
      sigkillSentAtMs: null,
      escalatedToSigkill: false,
      confirmedZeroOrphans: true,
      durationMs,
      withinSla: durationMs <= maxTotalSlaMs,
      fencedRecord: null,
    };
  }

  // Phase 2: Poll during grace period
  const graceDeadline = startedAt + gracePeriodMs;
  while (performance.now() < graceDeadline) {
    if (!isAnyAlive()) {
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      return {
        pgid,
        sessionId: null,
        runId: null,
        reason,
        sigtermSentAtMs,
        sigkillSentAtMs: null,
        escalatedToSigkill: false,
        confirmedZeroOrphans: true,
        durationMs,
        withinSla: durationMs <= maxTotalSlaMs,
        fencedRecord: null,
      };
    }
    const remaining = graceDeadline - performance.now();
    if (remaining > 0) {
      await delay(Math.min(pollIntervalMs, remaining));
    }
  }

  // Phase 3: Escalate to SIGKILL on entire process group (-pgid)
  if (isAnyAlive()) {
    escalatedToSigkill = true;
    sigkillSentAtMs = Date.now();
    sendProcessGroupSignal(pgid, 'SIGKILL');
    for (const pid of verifyPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore ESRCH
      }
    }
  }

  // Phase 4: Verify 0 surviving orphans within maxTotalSlaMs
  const hardDeadline = startedAt + maxTotalSlaMs;
  let rekillCount = 0;
  while (performance.now() < hardDeadline) {
    if (!isAnyAlive()) {
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      return {
        pgid,
        sessionId: null,
        runId: null,
        reason,
        sigtermSentAtMs,
        sigkillSentAtMs,
        escalatedToSigkill,
        confirmedZeroOrphans: true,
        durationMs,
        withinSla: durationMs <= maxTotalSlaMs,
        fencedRecord: null,
      };
    }
    // Guard against fork-race right before the initial SIGKILL
    rekillCount++;
    if (rekillCount % 4 === 0) {
      sendProcessGroupSignal(pgid, 'SIGKILL');
      for (const pid of verifyPids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore ESRCH
        }
      }
    }
    const remaining = hardDeadline - performance.now();
    if (remaining > 0) {
      await delay(Math.min(pollIntervalMs, remaining));
    }
  }

  // Final check at deadline
  if (!isAnyAlive()) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    return {
      pgid,
      sessionId: null,
      runId: null,
      reason,
      sigtermSentAtMs,
      sigkillSentAtMs,
      escalatedToSigkill,
      confirmedZeroOrphans: true,
      durationMs,
      withinSla: durationMs <= maxTotalSlaMs,
      fencedRecord: null,
    };
  }

  throw new ProcessGroupKillSlaError(
    pgid,
    performance.now() - startedAt,
    maxTotalSlaMs,
  );
}

/**
 * Compatible C01 revocation signal shape (aligned with OpcOrbit's out-of-event-loop
 * control plane without importing from root `src/`).
 */
export interface C01RevocationSignalLike {
  readonly partitionKey?: string;
  readonly tenantId?: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly policyEpoch?: number;
  readonly controlEpoch?: number;
  readonly reason?: string;
}

export interface SpawnManagedProcessOptions {
  readonly runId?: string;
  readonly sessionId: string;
  /**
   * When true, checks `SessionFenceRegistry.assertResumeAllowed(sessionId)` before spawning.
   * Any previously fenced session 100% throws `ERR_SESSION_FENCED`.
   */
  readonly isResume?: boolean;
  readonly policyEpoch: number;
  readonly controlEpoch?: number;
  readonly tenantId?: string;
  readonly partitionKey?: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly permissionConfig?: SubprocessPermissionModeConfig;
  readonly serialLease?: SerialBucketLease | null;
  readonly stallIdleTimeoutMs?: number;
  readonly gracePeriodMs?: number;
  readonly maxTotalSlaMs?: number;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
  readonly onPermissionViolation?: (error: UnexpectedInteractivePromptError) => void;
  readonly onTerminated?: (report: ProcessGroupTerminationReport) => void;
}

export interface ManagedSubprocessHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly pid: number;
  readonly pgid: number;
  readonly policyEpoch: number;
  readonly controlEpoch?: number;
  readonly tenantId?: string;
  readonly partitionKey?: string;
  readonly startedAtMs: number;
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly exitPromise: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    terminationReport: ProcessGroupTerminationReport | null;
    permissionViolation: UnexpectedInteractivePromptError | null;
  }>;
  recordHeartbeat(): void;
  getLastActivityAtMs(): number;
  isActive(): boolean;
  terminate(options?: {
    reason?: TerminationReason;
    policyEpoch?: number;
    controlEpoch?: number;
    gracePeriodMs?: number;
    maxTotalSlaMs?: number;
    verifyPids?: readonly number[];
  }): Promise<ProcessGroupTerminationReport>;
}

export interface StallReapEvent {
  readonly runId: string;
  readonly sessionId: string;
  readonly pgid: number;
  readonly idleDurationMs: number;
  readonly idleThresholdMs: number;
  readonly killDurationMs: number;
  readonly reapLatencyMs: number;
  readonly serialLeaseReleased: boolean;
  readonly fencedRecord: SessionFenceRecord | null;
  readonly reapedAt: string;
}

export interface ProcessGroupSupervisorOptions {
  readonly sessionFenceRegistry?: SessionFenceRegistry;
  readonly permissionEnforcer?: PermissionSingleTrackEnforcer;
  readonly defaultGracePeriodMs?: number;
  readonly defaultMaxTotalSlaMs?: number;
  readonly defaultPollIntervalMs?: number;
  readonly auditSink?: GuardAuditSink;
}

interface InternalManagedEntry {
  readonly handle: ManagedSubprocessHandle;
  readonly serialLease: SerialBucketLease | null;
  readonly stallIdleTimeoutMs: number | null;
  readonly defaultGracePeriodMs: number;
  readonly defaultMaxTotalSlaMs: number;
  lastActivityAtMs: number;
  active: boolean;
  terminatingPromise: Promise<ProcessGroupTerminationReport> | null;
  terminationReport: ProcessGroupTerminationReport | null;
  permissionViolation: UnexpectedInteractivePromptError | null;
  releaseResources: (reason: string) => boolean;
}

/**
 * R1-05b C01 POSIX Process Group Supervisor (`ProcessGroupSupervisor`).
 *
 * - Spawns every BYOS child process with `detached: true` so `pgid === child.pid`.
 * - Enforces `SessionFenceRegistry` before any `resume` launch (`ERR_SESSION_FENCED`).
 * - Enforces `PermissionSingleTrackEnforcer` on stdout/stderr streams.
 * - On C01 revocation, double-Esc abort, permission violation, or stall reap:
 *   atomically fences `sessionId`, sends `SIGTERM -> SIGKILL` to `-pgid`, confirms
 *   0 surviving orphans (including grandchildren) within `<= 5000ms`, and deterministically
 *   releases any bound `3p` `SerialBucketLease`.
 */
export class ProcessGroupSupervisor {
  readonly sessionFenceRegistry: SessionFenceRegistry;
  readonly permissionEnforcer: PermissionSingleTrackEnforcer;
  private readonly defaultGracePeriodMs: number;
  private readonly defaultMaxTotalSlaMs: number;
  private readonly defaultPollIntervalMs: number;
  private readonly auditSink?: GuardAuditSink;
  private readonly entries = new Map<string, InternalManagedEntry>();

  constructor(options: ProcessGroupSupervisorOptions = {}) {
    this.sessionFenceRegistry =
      options.sessionFenceRegistry ??
      new SessionFenceRegistry({ auditSink: options.auditSink });
    this.permissionEnforcer =
      options.permissionEnforcer ??
      new PermissionSingleTrackEnforcer({ auditSink: options.auditSink });
    this.defaultGracePeriodMs =
      options.defaultGracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    this.defaultMaxTotalSlaMs =
      options.defaultMaxTotalSlaMs ?? MAX_KILL_SLA_MS;
    this.defaultPollIntervalMs =
      options.defaultPollIntervalMs ?? DEFAULT_KILL_POLL_INTERVAL_MS;
    this.auditSink = options.auditSink;
  }

  /**
   * Spawns a BYOS subprocess in its own detached POSIX process group (`detached: true`).
   * If `isResume` is true (or even on fresh launch of an already-fenced sessionId),
   * checks `SessionFenceRegistry` and throws `ERR_SESSION_FENCED` immediately.
   */
  async spawnManaged(
    options: SpawnManagedProcessOptions,
  ): Promise<ManagedSubprocessHandle> {
    const runId = options.runId ?? `run_${randomUUID()}`;

    // Always block resuming (or re-entering) any permanently fenced sessionId
    await this.sessionFenceRegistry.assertResumeAllowed(options.sessionId);

    const args = [...(options.args ?? [])];
    const child = spawn(options.command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (!child.pid || child.pid <= 0) {
      options.serialLease?.release('spawn_failed_no_pid');
      throw new Error(`Failed to spawn detached process for command "${options.command}"`);
    }

    const pid = child.pid;
    const pgid = pid;
    const startedAtMs = Date.now();
    const graceMs = options.gracePeriodMs ?? this.defaultGracePeriodMs;
    const maxSlaMs = options.maxTotalSlaMs ?? this.defaultMaxTotalSlaMs;

    let resourcesReleased = false;
    const releaseResources = (reason: string): boolean => {
      if (resourcesReleased) return false;
      resourcesReleased = true;
      let leaseWasReleased = false;
      if (options.serialLease && !options.serialLease.isReleased()) {
        options.serialLease.release(reason);
        leaseWasReleased = true;
      }
      if (!child.stdin.destroyed) {
        child.stdin.destroy();
      }
      if (!child.stdout.destroyed) {
        child.stdout.destroy();
      }
      if (!child.stderr.destroyed) {
        child.stderr.destroy();
      }
      return leaseWasReleased;
    };

    const entry: InternalManagedEntry = {
      handle: null as unknown as ManagedSubprocessHandle,
      serialLease: options.serialLease ?? null,
      stallIdleTimeoutMs: options.stallIdleTimeoutMs ?? null,
      defaultGracePeriodMs: graceMs,
      defaultMaxTotalSlaMs: maxSlaMs,
      lastActivityAtMs: startedAtMs,
      active: true,
      terminatingPromise: null,
      terminationReport: null,
      permissionViolation: null,
      releaseResources,
    };

    let resolveExit!: (value: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      terminationReport: ProcessGroupTerminationReport | null;
      permissionViolation: UnexpectedInteractivePromptError | null;
    }) => void;
    let exitSettled = false;

    const exitPromise = new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      terminationReport: ProcessGroupTerminationReport | null;
      permissionViolation: UnexpectedInteractivePromptError | null;
    }>((resolve) => {
      resolveExit = resolve;
    });

    const finalizeExit = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (exitSettled) return;
      exitSettled = true;
      entry.active = false;
      this.entries.delete(runId);
      releaseResources(
        entry.terminationReport
          ? `process_terminated:${entry.terminationReport.reason}`
          : 'process_exited',
      );
      resolveExit({
        exitCode,
        signal,
        terminationReport: entry.terminationReport,
        permissionViolation: entry.permissionViolation,
      });
    };

    const terminateRun = (termOpts?: {
      reason?: TerminationReason;
      policyEpoch?: number;
      controlEpoch?: number;
      gracePeriodMs?: number;
      maxTotalSlaMs?: number;
      verifyPids?: readonly number[];
    }): Promise<ProcessGroupTerminationReport> => {
      if (entry.terminatingPromise) {
        return entry.terminatingPromise;
      }
      const reason: TerminationReason = termOpts?.reason ?? 'c01_revocation';
      const effectivePolicyEpoch = Math.max(
        options.policyEpoch,
        termOpts?.policyEpoch ?? options.policyEpoch,
      );
      const effectiveControlEpoch =
        termOpts?.controlEpoch ?? options.controlEpoch;

      entry.terminatingPromise = (async () => {
        // 1. Atomically write session_fence BEFORE/ALONGSIDE signaling so resume races cannot slip in
        const fencedRecord = await this.sessionFenceRegistry.fenceSession({
          sessionId: options.sessionId,
          policyEpoch: effectivePolicyEpoch,
          controlEpoch: effectiveControlEpoch,
          reason,
          runId,
          pgid,
        });

        // 2. Kill the entire POSIX process group (-pgid) with SIGTERM -> SIGKILL + 0-orphan verification
        const rawReport = await terminateProcessGroup(pgid, {
          gracePeriodMs: termOpts?.gracePeriodMs ?? entry.defaultGracePeriodMs,
          maxTotalSlaMs: termOpts?.maxTotalSlaMs ?? entry.defaultMaxTotalSlaMs,
          pollIntervalMs: this.defaultPollIntervalMs,
          reason,
          verifyPids: termOpts?.verifyPids,
        });

        const report: ProcessGroupTerminationReport = {
          ...rawReport,
          sessionId: options.sessionId,
          runId,
          fencedRecord,
        };
        entry.terminationReport = report;
        entry.active = false;
        this.entries.delete(runId);

        // 3. Deterministically release bound 3p serial lock and close streams
        releaseResources(`terminated:${reason}`);

        emitGuardAudit(
          this.auditSink,
          createGuardAuditEvent({
            category: 'process_group_kill',
            action: 'process_group_terminated',
            severity: 'critical',
            reason,
            sessionId: options.sessionId,
            runId,
            policyEpoch: effectivePolicyEpoch,
            controlEpoch: effectiveControlEpoch,
            details: {
              pgid,
              durationMs: report.durationMs,
              escalatedToSigkill: report.escalatedToSigkill,
              confirmedZeroOrphans: report.confirmedZeroOrphans,
              withinSla: report.withinSla,
            },
          }),
        );

        options.onTerminated?.(report);
        return report;
      })();

      return entry.terminatingPromise;
    };

    const handle: ManagedSubprocessHandle = {
      runId,
      sessionId: options.sessionId,
      pid,
      pgid,
      policyEpoch: options.policyEpoch,
      controlEpoch: options.controlEpoch,
      tenantId: options.tenantId,
      partitionKey: options.partitionKey,
      startedAtMs,
      child,
      exitPromise,
      recordHeartbeat: () => {
        entry.lastActivityAtMs = Date.now();
      },
      getLastActivityAtMs: () => entry.lastActivityAtMs,
      isActive: () => entry.active,
      terminate: terminateRun,
    };

    (entry as { handle: ManagedSubprocessHandle }).handle = handle;
    this.entries.set(runId, entry);

    const permissionGuard = options.permissionConfig
      ? this.permissionEnforcer.createStreamGuard(
          {
            config: options.permissionConfig,
            sessionId: options.sessionId,
            runId,
          },
          (err) => {
            entry.permissionViolation = err;
            options.onPermissionViolation?.(err);
            void terminateRun({
              reason: 'permission_single_track_violation',
            }).catch(() => {
              // Error already captured via audit / exit path
            });
          },
        )
      : null;

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits early
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      entry.lastActivityAtMs = Date.now();
      permissionGuard?.inspect('stdout', chunk);
      options.onStdout?.(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      entry.lastActivityAtMs = Date.now();
      permissionGuard?.inspect('stderr', chunk);
      options.onStderr?.(chunk);
    });

    child.once('exit', (code, signal) => {
      if (entry.terminatingPromise) {
        void entry.terminatingPromise.finally(() => {
          finalizeExit(code, signal);
        });
      } else {
        finalizeExit(code, signal);
      }
    });

    child.once('error', () => {
      finalizeExit(null, null);
    });

    return handle;
  }

  getActiveRuns(): readonly ManagedSubprocessHandle[] {
    return [...this.entries.values()]
      .filter((e) => e.active)
      .map((e) => e.handle);
  }

  getRun(runId: string): ManagedSubprocessHandle | undefined {
    return this.entries.get(runId)?.handle;
  }

  /**
   * Internal accessor used by `StallReaper`.
   */
  getInternalRunState(runId: string): {
    readonly handle: ManagedSubprocessHandle;
    readonly stallIdleTimeoutMs: number | null;
    readonly hasSerialLease: boolean;
  } | null {
    const entry = this.entries.get(runId);
    if (!entry || !entry.active) return null;
    return {
      handle: entry.handle,
      stallIdleTimeoutMs: entry.stallIdleTimeoutMs,
      hasSerialLease:
        entry.serialLease !== null && !entry.serialLease.isReleased(),
    };
  }

  async revokeAndKillRun(
    runId: string,
    options?: {
      reason?: TerminationReason;
      policyEpoch?: number;
      controlEpoch?: number;
      gracePeriodMs?: number;
      maxTotalSlaMs?: number;
      verifyPids?: readonly number[];
    },
  ): Promise<ProcessGroupTerminationReport | null> {
    const entry = this.entries.get(runId);
    if (!entry) return null;
    return await entry.handle.terminate(options);
  }

  /**
   * Handles an out-of-event-loop C01 revocation signal by killing all matching
   * active process groups and fencing their sessions.
   */
  async handleC01RevocationSignal(
    signal: C01RevocationSignalLike,
  ): Promise<readonly ProcessGroupTerminationReport[]> {
    const matching = [...this.entries.values()].filter((entry) => {
      if (!entry.active) return false;
      const h = entry.handle;
      if (signal.runId && h.runId !== signal.runId) return false;
      if (signal.sessionId && h.sessionId !== signal.sessionId) return false;
      if (signal.partitionKey) {
        if (signal.partitionKey.endsWith(':*')) {
          const prefix = signal.partitionKey.slice(0, -2);
          if (
            h.tenantId !== prefix &&
            !(h.partitionKey?.startsWith(`${prefix}:`) ?? false)
          ) {
            return false;
          }
        } else if (h.partitionKey && h.partitionKey !== signal.partitionKey) {
          return false;
        }
      }
      if (signal.tenantId && h.tenantId && h.tenantId !== signal.tenantId) {
        return false;
      }
      return true;
    });

    return await Promise.all(
      matching.map((entry) =>
        entry.handle.terminate({
          reason: signal.reason ?? 'c01_revocation',
          policyEpoch: signal.policyEpoch,
          controlEpoch: signal.controlEpoch,
        }),
      ),
    );
  }

  /**
   * Aborts all currently active runs (e.g., on double-Esc emergency stop).
   */
  async abortAll(
    reason: TerminationReason = 'double_esc_abort',
  ): Promise<readonly ProcessGroupTerminationReport[]> {
    const active = [...this.entries.values()];
    return await Promise.all(
      active.map((entry) => entry.handle.terminate({ reason })),
    );
  }
}

export interface StallReaperOptions {
  readonly supervisor: ProcessGroupSupervisor;
  /**
   * Default idle timeout (ms) before a silent/hung process is reaped.
   * Defaults to 25_000ms so detection + <=5s kill keeps P95 reap latency <= 30s.
   */
  readonly defaultIdleTimeoutMs?: number;
  readonly checkIntervalMs?: number;
  readonly onStallReaped?: (event: StallReapEvent) => void;
  readonly auditSink?: GuardAuditSink;
}

/**
 * R1-05b Hang Detection & Reaping (`StallReaper`).
 *
 * Continuously monitors stdout/stderr/heartbeat idle intervals across all active
 * supervised processes. When a process stalls past its idle threshold, `StallReaper`
 * immediately kills its entire POSIX process group, fences its session, releases
 * any held `3p` serial lock, and records a `StallReapEvent`.
 */
export class StallReaper {
  private readonly supervisor: ProcessGroupSupervisor;
  private readonly defaultIdleTimeoutMs: number;
  private readonly checkIntervalMs: number;
  private readonly onStallReaped?: (event: StallReapEvent) => void;
  private readonly auditSink?: GuardAuditSink;

  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly reapingRuns = new Set<string>();
  private readonly reapHistory: StallReapEvent[] = [];

  constructor(options: StallReaperOptions) {
    this.supervisor = options.supervisor;
    this.defaultIdleTimeoutMs =
      options.defaultIdleTimeoutMs ?? DEFAULT_STALL_IDLE_TIMEOUT_MS;
    this.checkIntervalMs =
      options.checkIntervalMs ??
      Math.max(20, Math.min(500, Math.floor(this.defaultIdleTimeoutMs / 4)));
    this.onStallReaped = options.onStallReaped;
    this.auditSink = options.auditSink;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  getReapHistory(): readonly StallReapEvent[] {
    return [...this.reapHistory];
  }

  async sweepOnce(nowMs: number = Date.now()): Promise<readonly StallReapEvent[]> {
    const activeHandles = this.supervisor.getActiveRuns();
    const reapedEvents: StallReapEvent[] = [];

    const tasks: Promise<void>[] = [];
    for (const handle of activeHandles) {
      if (this.reapingRuns.has(handle.runId)) continue;
      const state = this.supervisor.getInternalRunState(handle.runId);
      if (!state) continue;

      const thresholdMs =
        state.stallIdleTimeoutMs ?? this.defaultIdleTimeoutMs;
      const idleDurationMs = nowMs - handle.getLastActivityAtMs();
      if (idleDurationMs < thresholdMs) continue;

      this.reapingRuns.add(handle.runId);
      const reapStartedAt = performance.now();
      const hadSerialLease = state.hasSerialLease;

      const task = (async () => {
        try {
          const report = await handle.terminate({
            reason: 'stall_reaped',
          });
          const reapLatencyMs =
            Math.round((performance.now() - reapStartedAt) * 100) / 100;
          const event: StallReapEvent = {
            runId: handle.runId,
            sessionId: handle.sessionId,
            pgid: handle.pgid,
            idleDurationMs,
            idleThresholdMs: thresholdMs,
            killDurationMs: report.durationMs,
            reapLatencyMs,
            serialLeaseReleased: hadSerialLease,
            fencedRecord: report.fencedRecord,
            reapedAt: new Date().toISOString(),
          };
          this.reapHistory.push(event);
          reapedEvents.push(event);

          emitGuardAudit(
            this.auditSink,
            createGuardAuditEvent({
              category: 'stall_reap',
              action: 'stalled_process_reaped',
              severity: 'critical',
              reason: `Process group -${handle.pgid} stalled for ${idleDurationMs}ms (>= ${thresholdMs}ms) and was force-reaped in ${report.durationMs}ms`,
              sessionId: handle.sessionId,
              runId: handle.runId,
              policyEpoch: handle.policyEpoch,
              controlEpoch: handle.controlEpoch,
              details: {
                pgid: handle.pgid,
                idleDurationMs,
                idleThresholdMs: thresholdMs,
                killDurationMs: report.durationMs,
                reapLatencyMs,
                serialLeaseReleased: hadSerialLease,
              },
            }),
          );

          this.onStallReaped?.(event);
        } finally {
          this.reapingRuns.delete(handle.runId);
        }
      })();
      tasks.push(task);
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    return reapedEvents;
  }
}

export interface DoubleEscDetectorOptions {
  readonly windowMs?: number;
  readonly onDoubleEsc: () => void | Promise<void>;
}

/**
 * Utility detector for cockpit/CLI double-Esc emergency abort triggers.
 */
export class DoubleEscDetector {
  private readonly windowMs: number;
  private readonly onDoubleEsc: () => void | Promise<void>;
  private lastEscAtMs: number | null = null;

  constructor(options: DoubleEscDetectorOptions) {
    this.windowMs = options.windowMs ?? DEFAULT_DOUBLE_ESC_WINDOW_MS;
    this.onDoubleEsc = options.onDoubleEsc;
  }

  /**
   * Records a key press. Returns `true` when two `Escape` presses occur within `windowMs`.
   */
  press(key: string, nowMs: number = Date.now()): boolean {
    if (key !== 'Escape' && key !== '\u001b') {
      this.lastEscAtMs = null;
      return false;
    }
    if (this.lastEscAtMs !== null && nowMs - this.lastEscAtMs <= this.windowMs) {
      this.lastEscAtMs = null;
      void this.onDoubleEsc();
      return true;
    }
    this.lastEscAtMs = nowMs;
    return false;
  }

  reset(): void {
    this.lastEscAtMs = null;
  }
}
