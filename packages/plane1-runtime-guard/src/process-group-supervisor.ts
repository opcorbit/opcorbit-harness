import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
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
export const OPCORBIT_GUARD_FENCE_ENV_KEY = 'OPCORBIT_GUARD_FENCE' as const;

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
 * Hard-rejects `pgid <= 1` to prevent dangerous broadcast probes (`kill(-1, 0)`).
 * Returns `false` strictly when `process.kill(-pgid, 0)` throws `ESRCH`.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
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
  if (!Number.isInteger(pid) || pid <= 1) return false;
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
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new RangeError(
      `Refusing to signal dangerous pgid <= 1 (prevents kill(-1) broadcast): ${String(pgid)}`,
    );
  }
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

function signalEscapedPid(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  // If the escaped descendant called setsid(), it leads its own process group (-pid)
  try {
    process.kill(-pid, signal);
  } catch {
    // ignore ESRCH / EPERM
  }
  try {
    process.kill(pid, signal);
  } catch {
    // ignore ESRCH / EPERM
  }
}

/**
 * Discovers any descendant processes that escaped the original POSIX process group
 * (e.g. via `setsid()` / `detached: true`) by scanning:
 * 1. The live PPID tree rooted at `rootPid` (`ps -eo pid=,ppid=`).
 * 2. Processes carrying our injected `OPCORBIT_GUARD_FENCE=<fenceToken>` env marker
 *    (`ps eww -axo pid=,command=` on macOS/BSD and `/proc/<pid>/environ` on Linux).
 */
export function discoverEscapedProcessPids(
  rootPid: number,
  fenceToken?: string,
): number[] {
  const discovered = new Set<number>();
  const selfPid = process.pid;

  // 1. PPID tree scan
  if (Number.isInteger(rootPid) && rootPid > 1) {
    try {
      const out = execFileSync('ps', ['-eo', 'pid=,ppid='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 4 * 1024 * 1024,
      });
      const childrenByParent = new Map<number, number[]>();
      for (const line of out.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 2) continue;
        const pid = Number.parseInt(parts[0]!, 10);
        const ppid = Number.parseInt(parts[1]!, 10);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 1) continue;
        let list = childrenByParent.get(ppid);
        if (!list) {
          list = [];
          childrenByParent.set(ppid, list);
        }
        list.push(pid);
      }
      const queue: number[] = [rootPid];
      const seen = new Set<number>([rootPid]);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const kids = childrenByParent.get(cur) ?? [];
        for (const kid of kids) {
          if (kid > 1 && kid !== selfPid && !seen.has(kid)) {
            seen.add(kid);
            discovered.add(kid);
            queue.push(kid);
          }
        }
      }
    } catch {
      // best-effort on constrained platforms
    }
  }

  // 2. Environment fence marker scan (catches setsid + reparented-to-PID-1 escapes)
  if (fenceToken && fenceToken.trim().length > 0) {
    const needle = `${OPCORBIT_GUARD_FENCE_ENV_KEY}=${fenceToken}`;
    if (process.platform === 'linux' && fs.existsSync('/proc')) {
      try {
        for (const entry of fs.readdirSync('/proc')) {
          if (!/^\d+$/.test(entry)) continue;
          const pid = Number.parseInt(entry, 10);
          if (pid <= 1 || pid === selfPid) continue;
          try {
            const rawEnv = fs.readFileSync(`/proc/${entry}/environ`, 'utf8');
            if (rawEnv.includes(needle)) {
              discovered.add(pid);
            }
          } catch {
            // unreadable or exited
          }
        }
      } catch {
        // ignore
      }
    } else {
      try {
        const out = execFileSync('ps', ['eww', '-axo', 'pid=,command='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 16 * 1024 * 1024,
        });
        for (const line of out.split('\n')) {
          if (!line.includes(needle)) continue;
          const match = /^\s*(\d+)\s+/.exec(line);
          if (!match || !match[1]) continue;
          const pid = Number.parseInt(match[1], 10);
          if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
            discovered.add(pid);
          }
        }
      } catch {
        // best-effort fallback
      }
    }
  }

  return [...discovered];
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
  /**
   * Optional unique `OPCORBIT_GUARD_FENCE` token to sweep escaped `setsid`/detached descendants.
   */
  readonly fenceToken?: string;
  /**
   * Optional root PID for PPID-tree discovery alongside `pgid`.
   */
  readonly rootPid?: number;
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
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new RangeError(
      `Invalid or dangerous pgid (must be integer > 1 to prevent kill(-1) broadcast): ${String(pgid)}`,
    );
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
  const fenceToken = options.fenceToken;
  const rootPid = options.rootPid ?? pgid;

  const trackedPids = new Set<number>(
    verifyPids.filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid),
  );
  const refreshTrackedEscapedPids = (): void => {
    if (!fenceToken && trackedPids.size === 0 && !isProcessGroupAlive(pgid)) {
      return;
    }
    const discovered = discoverEscapedProcessPids(rootPid, fenceToken);
    for (const pid of discovered) {
      trackedPids.add(pid);
    }
  };

  // Discover any setsid/detached children before initial signaling
  if (fenceToken) {
    refreshTrackedEscapedPids();
  }

  const startedAt = performance.now();
  const sigtermSentAtMs = Date.now();
  let sigkillSentAtMs: number | null = null;
  let escalatedToSigkill = false;

  const isAnyAlive = (rescanEscaped = false): boolean => {
    if (rescanEscaped && fenceToken) {
      refreshTrackedEscapedPids();
    }
    if (isProcessGroupAlive(pgid)) return true;
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) return true;
    }
    return false;
  };

  // Phase 1: Send SIGTERM to the entire process group (-pgid) and any escaped descendants
  const termDelivered = sendProcessGroupSignal(pgid, 'SIGTERM');
  for (const pid of trackedPids) {
    signalEscapedPid(pid, 'SIGTERM');
  }
  if (!termDelivered && !isAnyAlive(true)) {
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
    if (!isAnyAlive(false)) {
      // Double check escaped fence markers before claiming 0 orphans
      if (!isAnyAlive(true)) {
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
      for (const pid of trackedPids) {
        signalEscapedPid(pid, 'SIGTERM');
      }
    }
    const remaining = graceDeadline - performance.now();
    if (remaining > 0) {
      await delay(Math.min(pollIntervalMs, remaining));
    }
  }

  // Phase 3: Escalate to SIGKILL on entire process group (-pgid) and all escaped descendants
  if (isAnyAlive(true)) {
    escalatedToSigkill = true;
    sigkillSentAtMs = Date.now();
    sendProcessGroupSignal(pgid, 'SIGKILL');
    for (const pid of trackedPids) {
      signalEscapedPid(pid, 'SIGKILL');
    }
  }

  // Phase 4: Verify 0 surviving orphans within maxTotalSlaMs
  const hardDeadline = startedAt + maxTotalSlaMs;
  let rekillCount = 0;
  while (performance.now() < hardDeadline) {
    if (!isAnyAlive(false)) {
      if (!isAnyAlive(true)) {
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
    }
    // Guard against fork-race / late setsid right before or after SIGKILL
    rekillCount++;
    if (rekillCount % 3 === 0) {
      if (fenceToken) refreshTrackedEscapedPids();
      sendProcessGroupSignal(pgid, 'SIGKILL');
      for (const pid of trackedPids) {
        signalEscapedPid(pid, 'SIGKILL');
      }
    }
    const remaining = hardDeadline - performance.now();
    if (remaining > 0) {
      await delay(Math.min(pollIntervalMs, remaining));
    }
  }

  // Final check at deadline
  if (!isAnyAlive(true)) {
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
  readonly fenceToken: string;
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

interface ValidatedC01Revocation {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly tenantId?: string;
  readonly partitionKey?: string;
  readonly policyEpoch?: number;
  readonly controlEpoch?: number;
  readonly reason: string;
}

type PendingLaunch = SpawnManagedProcessOptions & {
  readonly runId: string;
  readonly sessionId: string;
};

const C01_SCOPE_FIELDS = ['runId', 'sessionId', 'tenantId', 'partitionKey'] as const;
const C01_EPOCH_FIELDS = ['policyEpoch', 'controlEpoch'] as const;
const C01_ALLOWED_FIELDS = new Set<string>([
  ...C01_SCOPE_FIELDS,
  ...C01_EPOCH_FIELDS,
  'reason',
]);

function validateC01RevocationSignal(
  signal: C01RevocationSignalLike,
): ValidatedC01Revocation {
  if (!signal || typeof signal !== 'object' || Object.getPrototypeOf(signal) !== Object.prototype) {
    throw new TypeError('Invalid C01 revocation signal');
  }
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const field of Reflect.ownKeys(signal)) {
    if (typeof field !== 'string' || !C01_ALLOWED_FIELDS.has(field)) {
      throw new TypeError('Invalid C01 revocation signal');
    }
    const desc = Object.getOwnPropertyDescriptor(signal, field);
    if (!desc || !Object.hasOwn(desc, 'value')) {
      throw new TypeError('Invalid C01 revocation signal');
    }
    snapshot[field] = desc.value;
  }
  if (!C01_SCOPE_FIELDS.some((field) => snapshot[field] !== undefined)) {
    throw new TypeError('Invalid C01 revocation signal');
  }
  for (const field of C01_SCOPE_FIELDS) {
    const value = snapshot[field];
    if (
      value !== undefined &&
      (typeof value !== 'string' || value.length === 0 || /\s|[\x00-\x1f\x7f]/u.test(value))
    ) {
      throw new TypeError('Invalid C01 revocation signal');
    }
  }
  if (
    typeof snapshot.partitionKey === 'string' &&
    snapshot.partitionKey.endsWith(':*') &&
    snapshot.partitionKey.length <= 2
  ) {
    throw new TypeError('Invalid C01 revocation signal');
  }
  for (const field of C01_EPOCH_FIELDS) {
    const value = snapshot[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
      throw new TypeError('Invalid C01 revocation signal');
    }
  }
  if (snapshot.reason !== undefined && typeof snapshot.reason !== 'string') {
    throw new TypeError('Invalid C01 revocation signal');
  }
  return {
    runId: snapshot.runId as string | undefined,
    sessionId: snapshot.sessionId as string | undefined,
    tenantId: snapshot.tenantId as string | undefined,
    partitionKey: snapshot.partitionKey as string | undefined,
    policyEpoch: snapshot.policyEpoch as number | undefined,
    controlEpoch: snapshot.controlEpoch as number | undefined,
    reason: (snapshot.reason as string | undefined) ?? 'c01_revocation',
  };
}

function matchesC01Revocation(
  target: Pick<SpawnManagedProcessOptions, (typeof C01_SCOPE_FIELDS)[number]>,
  revocation: ValidatedC01Revocation,
): boolean {
  if (revocation.runId && target.runId !== revocation.runId) return false;
  if (revocation.sessionId && target.sessionId !== revocation.sessionId) return false;
  if (revocation.tenantId && target.tenantId !== revocation.tenantId) return false;
  if (revocation.partitionKey) {
    if (revocation.partitionKey.endsWith(':*')) {
      const prefix = revocation.partitionKey.slice(0, -2);
      if (
        target.tenantId !== prefix &&
        !(target.partitionKey?.startsWith(`${prefix}:`) ?? false)
      ) {
        return false;
      }
    } else if (target.partitionKey !== revocation.partitionKey) {
      return false;
    }
  }
  return true;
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
  private readonly pendingLaunches = new Set<PendingLaunch>();
  private readonly activeRevocations = new Set<ValidatedC01Revocation>();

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

  private findMatchingActiveRevocations(
    target: Pick<SpawnManagedProcessOptions, (typeof C01_SCOPE_FIELDS)[number]>,
  ): ValidatedC01Revocation[] {
    const matched: ValidatedC01Revocation[] = [];
    for (const revocation of this.activeRevocations) {
      if (matchesC01Revocation(target, revocation)) {
        matched.push(revocation);
      }
    }
    return matched;
  }

  private async fencePendingIfActiveRevocation(pending: PendingLaunch): Promise<void> {
    const matched = this.findMatchingActiveRevocations(pending);
    if (matched.length === 0) return;
    let maxPolicyEpoch = pending.policyEpoch;
    let hasControlEpoch = pending.controlEpoch !== undefined;
    let maxControlEpoch = pending.controlEpoch ?? 0;
    let reason = matched[0]!.reason;
    for (const revocation of matched) {
      if (revocation.policyEpoch !== undefined) {
        maxPolicyEpoch = Math.max(maxPolicyEpoch, revocation.policyEpoch);
      }
      if (revocation.controlEpoch !== undefined) {
        hasControlEpoch = true;
        maxControlEpoch = Math.max(maxControlEpoch, revocation.controlEpoch);
      }
      reason = revocation.reason;
    }
    await this.sessionFenceRegistry.fenceSession({
      sessionId: pending.sessionId,
      runId: pending.runId,
      policyEpoch: maxPolicyEpoch,
      ...(hasControlEpoch ? { controlEpoch: maxControlEpoch } : {}),
      reason,
    });
  }

  /**
   * Spawns a BYOS subprocess in its own detached POSIX process group (`detached: true`).
   * If `isResume` is true (or even on fresh launch of an already-fenced sessionId),
   * checks `SessionFenceRegistry` and throws `ERR_SESSION_FENCED` immediately.
   */
  async spawnManaged(
    options: SpawnManagedProcessOptions,
  ): Promise<ManagedSubprocessHandle> {
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    if (!sessionId) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    const runId = options.runId ?? `run_${randomUUID()}`;
    const fenceToken = `${runId}:${randomUUID()}`;

    // Always block resuming (or re-entering) any permanently fenced sessionId
    const pending: PendingLaunch = { ...options, runId, sessionId };
    this.pendingLaunches.add(pending);
    try {
      this.sessionFenceRegistry.assertResumeAllowedSync(sessionId);
      if (this.findMatchingActiveRevocations(pending).length > 0) {
        await this.fencePendingIfActiveRevocation(pending);
        this.sessionFenceRegistry.assertResumeAllowedSync(sessionId);
      }
      await this.sessionFenceRegistry.assertResumeAllowed(sessionId);
      this.sessionFenceRegistry.assertResumeAllowedSync(sessionId);
      if (this.findMatchingActiveRevocations(pending).length > 0) {
        await this.fencePendingIfActiveRevocation(pending);
        this.sessionFenceRegistry.assertResumeAllowedSync(sessionId);
      }
    } finally {
      this.pendingLaunches.delete(pending);
    }

    const args = [...(options.args ?? [])];
    const spawnEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      [OPCORBIT_GUARD_FENCE_ENV_KEY]: fenceToken,
    };
    const child = spawn(options.command, args, {
      cwd: options.cwd,
      env: spawnEnv,
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (!child.pid || child.pid <= 1) {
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
      const reason: TerminationReason = termOpts?.reason ?? 'c01_revocation';
      const effectivePolicyEpoch = Math.max(
        options.policyEpoch,
        termOpts?.policyEpoch ?? options.policyEpoch,
      );
      const effectiveControlEpoch = termOpts?.controlEpoch === undefined
        ? options.controlEpoch : Math.max(options.controlEpoch ?? 0, termOpts.controlEpoch);
      const fence = () => this.sessionFenceRegistry.fenceSession({
        sessionId, policyEpoch: effectivePolicyEpoch,
        controlEpoch: effectiveControlEpoch, reason, runId, pgid,
      });
      if (entry.terminatingPromise) {
        if (termOpts?.policyEpoch === undefined && termOpts?.controlEpoch === undefined) {
          return entry.terminatingPromise;
        }
        return Promise.all([entry.terminatingPromise, fence()])
          .then(([report, fencedRecord]) => ({ ...report, fencedRecord }));
      }

      entry.terminatingPromise = (async () => {
        // 1. Atomically write session_fence BEFORE/ALONGSIDE signaling so resume races cannot slip in
        const fencedRecord = await fence();

        // 2. Kill the entire POSIX process group (-pgid) + any setsid/detached fence-tagged descendants
        const rawReport = await terminateProcessGroup(pgid, {
          gracePeriodMs: termOpts?.gracePeriodMs ?? entry.defaultGracePeriodMs,
          maxTotalSlaMs: termOpts?.maxTotalSlaMs ?? entry.defaultMaxTotalSlaMs,
          pollIntervalMs: this.defaultPollIntervalMs,
          reason,
          verifyPids: termOpts?.verifyPids,
          fenceToken,
          rootPid: pid,
        });

        const report: ProcessGroupTerminationReport = {
          ...rawReport,
          sessionId,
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
            sessionId,
            runId,
            policyEpoch: fencedRecord.policyEpoch,
            controlEpoch: fencedRecord.controlEpoch,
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
      sessionId,
      pid,
      pgid,
      fenceToken,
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
            sessionId,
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
        // Natural exit: sweep any residual processes in -pgid or setsid descendants carrying fenceToken
        const hasResidual =
          isProcessGroupAlive(pgid) ||
          discoverEscapedProcessPids(pid, fenceToken).length > 0;
        if (hasResidual) {
          void terminateProcessGroup(pgid, {
            gracePeriodMs: Math.min(200, entry.defaultGracePeriodMs),
            maxTotalSlaMs: entry.defaultMaxTotalSlaMs,
            pollIntervalMs: this.defaultPollIntervalMs,
            reason: 'natural_exit_orphan_sweep',
            fenceToken,
            rootPid: pid,
          })
            .then((rawReport) => {
              entry.terminationReport = {
                ...rawReport,
                sessionId,
                runId,
                fencedRecord: null,
              };
            })
            .catch(() => {
              // Best-effort sweep on natural exit; never deadlock exitPromise
            })
            .finally(() => {
              finalizeExit(code, signal);
            });
        } else {
          finalizeExit(code, signal);
        }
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
    const validated = validateC01RevocationSignal(signal);
    const handledEntries = new Set<InternalManagedEntry>();
    const handledPending = new Set<PendingLaunch>();
    const allReports: ProcessGroupTerminationReport[] = [];

    this.activeRevocations.add(validated);
    try {
      let pass = 0;
      while (true) {
        const newTerminations: Promise<ProcessGroupTerminationReport>[] = [];
        for (const entry of this.entries.values()) {
          if (
            entry.active &&
            !handledEntries.has(entry) &&
            matchesC01Revocation(entry.handle, validated)
          ) {
            handledEntries.add(entry);
            newTerminations.push(
              entry.handle.terminate({
                reason: validated.reason,
                policyEpoch: validated.policyEpoch,
                controlEpoch: validated.controlEpoch,
              }),
            );
          }
        }

        const newPendingFences: Promise<SessionFenceRecord>[] = [];
        for (const pending of this.pendingLaunches) {
          if (!handledPending.has(pending) && matchesC01Revocation(pending, validated)) {
            handledPending.add(pending);
            newPendingFences.push(
              this.sessionFenceRegistry.fenceSession({
                sessionId: pending.sessionId,
                runId: pending.runId,
                policyEpoch: Math.max(pending.policyEpoch, validated.policyEpoch ?? 0),
                ...(validated.controlEpoch !== undefined || pending.controlEpoch !== undefined
                  ? {
                      controlEpoch:
                        validated.controlEpoch === undefined
                          ? pending.controlEpoch
                          : Math.max(pending.controlEpoch ?? 0, validated.controlEpoch),
                    }
                  : {}),
                reason: validated.reason,
              }),
            );
          }
        }

        if (pass > 0 && newTerminations.length === 0 && newPendingFences.length === 0) {
          break;
        }

        const [reports] = await Promise.all([
          Promise.all(newTerminations),
          Promise.all(newPendingFences),
        ]);
        allReports.push(...reports);
        pass++;
      }
    } finally {
      this.activeRevocations.delete(validated);
    }
    return allReports;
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
