import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RunnerContainmentLevel, RunnerOrphanProof } from './types';

const execFileAsync = promisify(execFile);

const POLL_INTERVAL_MS = 20;
const MAX_GRACE_PERIOD_MS = 2_500;
const MAX_HARD_DEADLINE_MS = 4_800;

export const RUNNER_FENCE_ENV_KEY = 'OPCORBIT_RUNNER_FENCE' as const;
export const ERR_RUNNER_INVALID_PGID = 'ERR_RUNNER_INVALID_PGID' as const;

let cachedSelfPgid: number | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Reports the honest OS containment boundary enforced by this user-space runner.
 * User-space POSIX process-group + inherited sentinel FD + env fence NEVER claims
 * `kernel_cgroup_v2` containment.
 */
export function detectRunnerContainmentLevel(): RunnerContainmentLevel {
  return 'posix_pgid_fd_fence';
}

/**
 * Policy gate allowing callers to reject nodes or receipts whose containment level is weaker
 * than required (e.g. requiring `kernel_cgroup_v2` for untrusted multi-tenant workloads).
 */
export function meetsContainmentPolicy(
  actualOrProof:
    | RunnerContainmentLevel
    | Pick<
        RunnerOrphanProof,
        'verifiedZeroOrphans' | 'sentinelPipeClosed' | 'containmentLevel'
      >,
  requiredLevel: RunnerContainmentLevel,
): boolean {
  const actualLevel =
    typeof actualOrProof === 'string'
      ? actualOrProof
      : actualOrProof.containmentLevel;
  if (
    typeof actualOrProof !== 'string' &&
    (!actualOrProof.verifiedZeroOrphans || !actualOrProof.sentinelPipeClosed)
  ) {
    return false;
  }
  if (requiredLevel === 'kernel_cgroup_v2') {
    return actualLevel === 'kernel_cgroup_v2';
  }
  return (
    actualLevel === 'kernel_cgroup_v2' ||
    actualLevel === 'posix_pgid_fd_fence'
  );
}

/**
 * Hard safety invariant (P1-5):
 * Strictly requires `Number.isInteger(pgid) && pgid > 1` before ANY `process.kill(-pgid, ...)`
 * call to make accidental `kill(-1)` system-wide signal broadcasts impossible.
 */
export function assertValidProcessGroupId(pgid: number): void {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new RangeError(
      `${ERR_RUNNER_INVALID_PGID}: Refusing process group operation on unsafe pgid=${String(pgid)} (must be an integer > 1).`,
    );
  }
}

function isSafeTargetPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

export interface SentinelPipeView {
  readonly fifoPath: string;
  isEof(): boolean;
}

export interface SentinelPipeHandle extends SentinelPipeView {
  readonly tempDir: string;
  readonly readFd: number;
  readonly childWriteFd: number;
  closeParentWriteCopy(): void;
  dispose(): void;
}

/**
 * Creates a per-dispatch POSIX sentinel FIFO whose write-end fd is inherited by the worker
 * (as stdio fd 3) and closed immediately in the server after `spawn()`.
 *
 * Even if a grandchild calls `setsid()`, double-forks to PID 1, and wipes its entire environment,
 * the kernel holds `readFd` open (non-EOF / `EAGAIN`) as long as ANY descendant retains fd 3,
 * and `findSentinelPipeHolderPids` can locate every holding PID via `lsof` / `/proc/<pid>/fd`.
 */
export function createSentinelPipe(): SentinelPipeHandle | null {
  if (process.platform === 'win32') {
    return null;
  }

  const tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-sentinel-')),
  );
  const fifoPath = path.join(tempDir, 'sentinel.fifo');

  let readFd = -1;
  let childWriteFd = -1;
  try {
    execFileSync('mkfifo', ['-m', '0600', fifoPath], { timeout: 2_000 });
    readFd = fs.openSync(
      fifoPath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    childWriteFd = fs.openSync(
      fifoPath,
      fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    if (childWriteFd >= 0) {
      try {
        fs.closeSync(childWriteFd);
      } catch {
        // Ignore cleanup failure
      }
    }
    if (readFd >= 0) {
      try {
        fs.closeSync(readFd);
      } catch {
        // Ignore cleanup failure
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }

  let parentWriteClosed = false;
  let eofObserved = false;
  let disposed = false;
  const drainBuf = Buffer.allocUnsafe(256);

  return {
    fifoPath,
    tempDir,
    readFd,
    childWriteFd,
    closeParentWriteCopy() {
      if (parentWriteClosed) return;
      parentWriteClosed = true;
      try {
        fs.closeSync(childWriteFd);
      } catch {
        // Already closed
      }
    },
    isEof() {
      if (eofObserved) return true;
      if (!parentWriteClosed) return false;
      if (disposed) return eofObserved;

      for (let i = 0; i < 8; i += 1) {
        try {
          const bytesRead = fs.readSync(readFd, drainBuf, 0, drainBuf.length, null);
          if (bytesRead === 0) {
            eofObserved = true;
            return true;
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
            return false;
          }
          // Any unexpected fd error does NOT fabricate EOF unless already observed
          return eofObserved;
        }
      }
      return false;
    },
    dispose() {
      if (disposed) return;
      this.closeParentWriteCopy();
      disposed = true;
      try {
        fs.closeSync(readFd);
      } catch {
        // Ignore
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

/**
 * Discovers all live PIDs currently holding `fifoPath` open (excluding this server PID).
 * Uses `/proc/<pid>/fd/*` on Linux and `lsof -n -P -u <uid> -F pn` on macOS/BSD.
 */
export async function findSentinelPipeHolderPids(
  fifoPath: string,
): Promise<{ ok: boolean; pids: number[] }> {
  const targetPath = fifoPath.trim();
  if (!targetPath || process.platform === 'win32') {
    return { ok: true, pids: [] };
  }

  if (process.platform === 'linux') {
    try {
      const procEntries = await readdir('/proc');
      const holders = new Set<number>();
      for (const name of procEntries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (!isSafeTargetPid(pid)) continue;
        try {
          const fdNames = await readdir(`/proc/${pid}/fd`);
          for (const fdName of fdNames) {
            try {
              const linked = await readlink(`/proc/${pid}/fd/${fdName}`);
              if (linked === targetPath) {
                holders.add(pid);
                break;
              }
            } catch {
              // fd closed mid-scan
            }
          }
        } catch {
          // Process exited or owned by another user
        }
      }
      return { ok: true, pids: Array.from(holders).sort((a, b) => a - b) };
    } catch {
      // Fall through to lsof
    }
  }

  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const args =
      uid !== null
        ? ['-n', '-P', '-u', String(uid), '-F', 'pn']
        : ['-n', '-P', '-F', 'pn'];
    const { stdout } = await execFileAsync('lsof', args, {
      timeout: 2_500,
      maxBuffer: 16 * 1024 * 1024,
    });
    const holders = new Set<number>();
    let currentPid = 0;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('p')) {
        currentPid = Number(line.slice(1));
      } else if (line.startsWith('n')) {
        const fdName = line.slice(1);
        if (
          isSafeTargetPid(currentPid) &&
          (fdName === targetPath || fdName.endsWith(targetPath))
        ) {
          holders.add(currentPid);
        }
      }
    }
    return { ok: true, pids: Array.from(holders).sort((a, b) => a - b) };
  } catch {
    return { ok: false, pids: [] };
  }
}

/**
 * Checks whether a single PID is currently addressable via kill(pid, 0).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Checks whether ANY process in POSIX process group `pgid` still exists via kill(-pgid, 0).
 * Enforces `pgid > 1` hard assertion before invoking `process.kill(-pgid, 0)`.
 */
export function isProcessGroupSignallable(pgid: number): boolean {
  assertValidProcessGroupId(pgid);
  if (process.platform === 'win32') {
    return isPidAlive(pgid);
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Sends a POSIX signal to the entire detached process group `-pgid` (falling back to PID on Windows).
 * Enforces `pgid > 1` hard assertion to prevent `kill(-1)` broadcast hazards.
 * Returns true if at least one process received the signal, false if ESRCH (already gone).
 */
export function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
): boolean {
  assertValidProcessGroupId(pgid);
  try {
    if (process.platform === 'win32') {
      process.kill(pgid, signal);
    } else {
      process.kill(-pgid, signal);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return false;
    }
    throw err;
  }
}

export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  commandAndEnv?: string;
}

function parsePsRows(stdout: string, withCommand: boolean): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (withCommand) {
      const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(trimmed);
      if (!match?.[1] || !match[2] || !match[3] || !match[4]) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const rowPgid = Number(match[3]);
      const stat = match[4];
      const commandAndEnv = match[5] ?? '';
      if (Number.isInteger(pid) && pid > 1 && !stat.startsWith('Z')) {
        entries.push({ pid, ppid, pgid: rowPgid, stat, commandAndEnv });
      }
    } else {
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const rowPgid = Number(parts[2]);
      const stat = parts[3] ?? '';
      if (Number.isInteger(pid) && pid > 1 && !stat.startsWith('Z')) {
        entries.push({ pid, ppid, pgid: rowPgid, stat });
      }
    }
  }
  return entries;
}

async function getSelfPgid(): Promise<number | null> {
  if (cachedSelfPgid !== null) return cachedSelfPgid;
  if (process.platform === 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-o', 'pgid=', '-p', String(process.pid)],
      { timeout: 1_500 },
    );
    const parsed = Number(stdout.trim());
    if (Number.isInteger(parsed) && parsed > 1) {
      cachedSelfPgid = parsed;
      return parsed;
    }
  } catch {
    // Best-effort cache
  }
  return null;
}

/**
 * Reads live non-zombie process table entries (`pid`, `ppid`, `pgid`, `stat`).
 */
export async function readProcessTable(): Promise<{
  ok: boolean;
  entries: ProcessTableEntry[];
}> {
  if (process.platform === 'win32') {
    return { ok: true, entries: [] };
  }
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-axo', 'pid=,ppid=,pgid=,stat='],
      {
        timeout: 2_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return { ok: true, entries: parsePsRows(stdout, false) };
  } catch {
    return { ok: false, entries: [] };
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Discovers live processes carrying `OPCORBIT_RUNNER_FENCE=<fenceToken>` in their environment
 * (macOS `ps eww` / Linux `/proc/<pid>/environ`), catching `setsid` / `detached: true`
 * grandchildren that escaped the original process group.
 */
export async function findFencedProcessPids(
  fenceToken: string,
): Promise<{ ok: boolean; entries: ProcessTableEntry[] }> {
  const trimmedFence = fenceToken.trim();
  if (!trimmedFence || process.platform === 'win32') {
    return { ok: true, entries: [] };
  }

  const exactEnvEntry = `${RUNNER_FENCE_ENV_KEY}=${trimmedFence}`;

  // Linux fast path: read `/proc/<pid>/environ` directly for exact NUL-delimited env match
  if (process.platform === 'linux') {
    try {
      const procEntries = await readdir('/proc');
      const matchedPids = new Set<number>();
      for (const name of procEntries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (!isSafeTargetPid(pid)) continue;
        try {
          const envRaw = await readFile(`/proc/${pid}/environ`, 'utf8');
          const envPairs = envRaw.split('\0');
          if (envPairs.includes(exactEnvEntry)) {
            matchedPids.add(pid);
          }
        } catch {
          // Process exited or owned by another user
        }
      }
      if (matchedPids.size === 0) {
        return { ok: true, entries: [] };
      }
      const table = await readProcessTable();
      if (!table.ok) {
        return {
          ok: false,
          entries: Array.from(matchedPids, (pid) => ({
            pid,
            ppid: 1,
            pgid: pid,
            stat: 'R',
          })),
        };
      }
      return {
        ok: true,
        entries: table.entries.filter((e) => matchedPids.has(e.pid)),
      };
    } catch {
      // Fall through to `ps eww`
    }
  }

  // macOS / BSD / fallback POSIX path: `ps eww` exposes per-process environment for user processes
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['eww', '-axo', 'pid=,ppid=,pgid=,stat=,command='],
      {
        timeout: 2_500,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const fencePattern = new RegExp(
      `(?:^|\\s)${escapeRegExp(exactEnvEntry)}(?:\\s|$)`,
    );
    const allRows = parsePsRows(stdout, true);
    const matched = allRows.filter((row) => {
      if (!isSafeTargetPid(row.pid)) return false;
      if (
        row.ppid === process.pid &&
        /^(?:\/bin\/)?ps\b/.test(row.commandAndEnv ?? '')
      ) {
        return false;
      }
      return fencePattern.test(row.commandAndEnv ?? '');
    });
    return { ok: true, entries: matched };
  } catch {
    return { ok: false, entries: [] };
  }
}

export interface DescendantDiscoveryOptions {
  fenceToken?: string;
  trackedPids?: ReadonlySet<number>;
  rootPid?: number;
  sentinelPipe?: SentinelPipeView | null;
}

export interface DiscoveredProcessGroupState {
  scanComplete: boolean;
  pgidSignallable: boolean;
  sentinelPipeClosed: boolean;
  liveEntries: ProcessTableEntry[];
  survivingPids: number[];
}

/**
 * Discovers ALL live processes belonging to a runner dispatch across:
 * 1. Original POSIX process group (`row.pgid === pgid`)
 * 2. Recursive PPID descendant tree rooted at `rootPid` / `pgid` / `trackedPids`
 * 3. Escaped `setsid` / `detached: true` grandchildren matching `OPCORBIT_RUNNER_FENCE`
 * 4. Kernel-inherited sentinel FIFO holders discovered via `lsof` / `/proc/<pid>/fd` whenever sentinel pipe is not EOF
 * 5. Previously tracked descendant PIDs still alive in the OS process table
 */
export async function discoverLiveRunnerProcesses(
  pgid: number,
  options?: DescendantDiscoveryOptions,
): Promise<DiscoveredProcessGroupState> {
  assertValidProcessGroupId(pgid);
  const pgidSignallable = isProcessGroupSignallable(pgid);
  const sentinelPipeClosed = options?.sentinelPipe
    ? options.sentinelPipe.isEof()
    : true;

  if (process.platform === 'win32') {
    const pids = isPidAlive(pgid) ? [pgid] : [];
    return {
      scanComplete: true,
      pgidSignallable,
      sentinelPipeClosed,
      liveEntries: pids.map((pid) => ({ pid, ppid: 0, pgid: pid, stat: 'R' })),
      survivingPids: pids,
    };
  }

  const [tableResult, fenceResult, sentinelHoldersResult] = await Promise.all([
    readProcessTable(),
    options?.fenceToken
      ? findFencedProcessPids(options.fenceToken)
      : Promise.resolve({ ok: true, entries: [] as ProcessTableEntry[] }),
    options?.sentinelPipe && !sentinelPipeClosed
      ? findSentinelPipeHolderPids(options.sentinelPipe.fifoPath)
      : Promise.resolve({ ok: true, pids: [] as number[] }),
  ]);

  const scanComplete =
    tableResult.ok && fenceResult.ok && sentinelHoldersResult.ok;
  const byPid = new Map<number, ProcessTableEntry>();
  const childrenByPpid = new Map<number, ProcessTableEntry[]>();

  for (const entry of tableResult.entries) {
    if (!isSafeTargetPid(entry.pid)) continue;
    byPid.set(entry.pid, entry);
    const list = childrenByPpid.get(entry.ppid);
    if (list) {
      list.push(entry);
    } else {
      childrenByPpid.set(entry.ppid, [entry]);
    }
  }

  const matched = new Map<number, ProcessTableEntry>();
  const queue: number[] = [];

  const enqueueSeed = (pid: number, entry?: ProcessTableEntry) => {
    if (!isSafeTargetPid(pid)) return;
    const resolved = entry ?? byPid.get(pid);
    if (resolved && !matched.has(pid)) {
      matched.set(pid, resolved);
      queue.push(pid);
    } else if (!resolved && entry && !matched.has(pid)) {
      matched.set(pid, entry);
      queue.push(pid);
    }
  };

  // Seed 1: Original process group members
  for (const entry of byPid.values()) {
    if (entry.pgid === pgid) {
      enqueueSeed(entry.pid, entry);
    }
  }

  // Seed 2: Root PID (if live) and previously observed tracked descendants
  const rootPid = options?.rootPid ?? pgid;
  if (isSafeTargetPid(rootPid)) {
    if (byPid.has(rootPid)) {
      enqueueSeed(rootPid);
    } else {
      queue.push(rootPid);
    }
  }

  if (options?.trackedPids) {
    for (const trackedPid of options.trackedPids) {
      if (!isSafeTargetPid(trackedPid)) continue;
      if (byPid.has(trackedPid)) {
        enqueueSeed(trackedPid);
      } else if (isPidAlive(trackedPid)) {
        enqueueSeed(trackedPid, {
          pid: trackedPid,
          ppid: 1,
          pgid: trackedPid,
          stat: 'R',
        });
      }
    }
  }

  // Seed 3: Escaped detached/setsid processes matching unique OPCORBIT_RUNNER_FENCE
  for (const fenced of fenceResult.entries) {
    enqueueSeed(fenced.pid, byPid.get(fenced.pid) ?? fenced);
  }

  // Seed 4: Escaped env-scrubbed/reparented processes holding the inherited sentinel FIFO fd
  for (const holderPid of sentinelHoldersResult.pids) {
    enqueueSeed(
      holderPid,
      byPid.get(holderPid) ?? {
        pid: holderPid,
        ppid: 1,
        pgid: holderPid,
        stat: 'R',
      },
    );
  }

  // BFS through PPID tree to collect all recursive descendants
  const visitedPpidRoots = new Set<number>();
  while (queue.length > 0) {
    const parentPid = queue.shift()!;
    if (visitedPpidRoots.has(parentPid)) continue;
    visitedPpidRoots.add(parentPid);
    const children = childrenByPpid.get(parentPid);
    if (!children) continue;
    for (const child of children) {
      if (!matched.has(child.pid)) {
        matched.set(child.pid, child);
        queue.push(child.pid);
      }
    }
  }

  const liveEntries = Array.from(matched.values());
  const survivingPids = liveEntries
    .map((e) => e.pid)
    .sort((a, b) => a - b);

  if (survivingPids.length === 0 && pgidSignallable) {
    survivingPids.push(pgid);
  }

  // Re-check sentinel EOF after scans so a process that died during scan doesn't cause stale false-open
  const finalSentinelClosed = options?.sentinelPipe
    ? options.sentinelPipe.isEof()
    : true;

  return {
    scanComplete,
    pgidSignallable,
    sentinelPipeClosed: finalSentinelClosed,
    liveEntries,
    survivingPids,
  };
}

/**
 * Lists all live (non-zombie) PIDs currently belonging to POSIX process group `pgid`
 * (and optionally escaped fenced/sentinel/tracked descendants).
 */
export async function listLiveProcessGroupPids(
  pgid: number,
  options?: DescendantDiscoveryOptions,
): Promise<number[]> {
  const discovered = await discoverLiveRunnerProcesses(pgid, options);
  return discovered.survivingPids;
}

export async function verifyProcessGroupOrphans(
  pgid: number,
  options?: DescendantDiscoveryOptions & {
    discoverOverride?: (
      pgid: number,
      opts?: DescendantDiscoveryOptions,
    ) => Promise<DiscoveredProcessGroupState>;
  },
): Promise<RunnerOrphanProof> {
  assertValidProcessGroupId(pgid);
  const discovered = options?.discoverOverride
    ? await options.discoverOverride(pgid, options)
    : await discoverLiveRunnerProcesses(pgid, options);

  const effectivePids =
    discovered.survivingPids.length > 0
      ? discovered.survivingPids
      : discovered.pgidSignallable
        ? [pgid]
        : [];

  // Honest anti-false-green proof (P0-3):
  // NEVER claim verifiedZeroOrphans=true if sentinelPipeClosed is false,
  // if any survivor PID remains, if original pgid is still signallable, or if scanning failed!
  const verifiedZeroOrphans =
    discovered.scanComplete &&
    discovered.sentinelPipeClosed &&
    effectivePids.length === 0 &&
    !discovered.pgidSignallable;

  return {
    pgid,
    survivingPids: effectivePids,
    survivingOrphanCount: effectivePids.length,
    verifiedZeroOrphans,
    sentinelPipeClosed: discovered.sentinelPipeClosed,
    containmentLevel: detectRunnerContainmentLevel(),
    checkedAt: new Date().toISOString(),
  };
}

export interface TerminateProcessGroupParams {
  child: ChildProcess;
  pgid: number;
  isChildClosed: () => boolean;
  fenceToken?: string;
  trackedPids?: Set<number>;
  sentinelPipe?: SentinelPipeView | null;
  gracePeriodMs?: number;
  hardDeadlineMs?: number;
  /**
   * Optional signal injector for deterministic unit tests (e.g. simulating EPERM survivors).
   */
  signalPidImpl?: (pid: number, signal: NodeJS.Signals) => void;
  discoverOverride?: (
    pgid: number,
    opts?: DescendantDiscoveryOptions,
  ) => Promise<DiscoveredProcessGroupState>;
}

export interface TerminateProcessGroupResult {
  signalsSent: Array<'SIGTERM' | 'SIGKILL'>;
  killDurationMs: number;
  orphanProof: RunnerOrphanProof;
}

/**
 * Terminates an entire detached process group PLUS any `setsid`/detached escaped descendants
 * (tracked by PPID tree, `OPCORBIT_RUNNER_FENCE`, and inherited sentinel FIFO `lsof`)
 * via SIGTERM -> SIGKILL within <5s, returning an honest OS-verified orphan proof.
 */
export async function terminateProcessGroup(
  params: TerminateProcessGroupParams,
): Promise<TerminateProcessGroupResult> {
  assertValidProcessGroupId(params.pgid);

  const start = performance.now();
  const effectiveGraceMs = Math.min(
    Math.max(params.gracePeriodMs ?? 800, 50),
    MAX_GRACE_PERIOD_MS,
  );
  const effectiveDeadlineMs = Math.min(
    Math.max(params.hardDeadlineMs ?? 4_500, effectiveGraceMs + 500),
    MAX_HARD_DEADLINE_MS,
  );

  const trackedPids = params.trackedPids ?? new Set<number>();
  const discoverOpts: DescendantDiscoveryOptions = {
    fenceToken: params.fenceToken,
    trackedPids,
    rootPid: params.pgid,
    sentinelPipe: params.sentinelPipe,
  };
  const discover = async () => {
    const state = params.discoverOverride
      ? await params.discoverOverride(params.pgid, discoverOpts)
      : await discoverLiveRunnerProcesses(params.pgid, discoverOpts);
    for (const pid of state.survivingPids) {
      if (isSafeTargetPid(pid)) {
        trackedPids.add(pid);
      }
    }
    return state;
  };

  const selfPgid = await getSelfPgid();
  const killPid =
    params.signalPidImpl ??
    ((pid: number, sig: NodeJS.Signals) => {
      if (!isSafeTargetPid(pid)) return;
      try {
        process.kill(pid, sig);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH' && code !== 'EPERM') {
          throw err;
        }
      }
    });

  const signalAllTargets = (
    signal: 'SIGTERM' | 'SIGKILL',
    discovered: DiscoveredProcessGroupState,
  ) => {
    if (!params.signalPidImpl) {
      try {
        signalProcessGroup(params.pgid, signal);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM') throw err;
      }
      try {
        if (!params.isChildClosed()) {
          params.child.kill(signal);
        }
      } catch {
        // Ignore ESRCH race
      }
    }

    const signaledGroups = new Set<number>([params.pgid]);
    for (const entry of discovered.liveEntries) {
      if (!isSafeTargetPid(entry.pid)) continue;
      killPid(entry.pid, signal);

      if (
        !params.signalPidImpl &&
        entry.pgid === entry.pid &&
        entry.pgid > 1 &&
        entry.pgid !== selfPgid &&
        !signaledGroups.has(entry.pgid)
      ) {
        signaledGroups.add(entry.pgid);
        try {
          signalProcessGroup(entry.pgid, signal);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EPERM') throw err;
        }
      }
    }
  };

  const isFullyClean = (discovered: DiscoveredProcessGroupState): boolean =>
    params.isChildClosed() &&
    discovered.scanComplete &&
    discovered.sentinelPipeClosed &&
    !discovered.pgidSignallable &&
    discovered.survivingPids.length === 0;

  const signalsSent: Array<'SIGTERM' | 'SIGKILL'> = [];

  // Snapshot full process tree, fenced descendants & sentinel FIFO holders BEFORE SIGTERM
  let currentState = await discover();
  if (isFullyClean(currentState)) {
    const orphanProof = await verifyProcessGroupOrphans(params.pgid, {
      ...discoverOpts,
      discoverOverride: params.discoverOverride,
    });
    return {
      signalsSent,
      killDurationMs: Math.round(performance.now() - start),
      orphanProof,
    };
  }

  // Phase 1: SIGTERM original process group + all tracked/fenced/sentinel-holding descendants
  signalsSent.push('SIGTERM');
  signalAllTargets('SIGTERM', currentState);

  const graceEnd = start + effectiveGraceMs;
  while (performance.now() < graceEnd) {
    currentState = await discover();
    if (isFullyClean(currentState)) {
      const orphanProof = await verifyProcessGroupOrphans(params.pgid, {
        ...discoverOpts,
        discoverOverride: params.discoverOverride,
      });
      return {
        signalsSent,
        killDurationMs: Math.round(performance.now() - start),
        orphanProof,
      };
    }
    await sleep(POLL_INTERVAL_MS);
  }

  // Phase 2: Escalate to SIGKILL on original process group + all escaped descendants
  signalsSent.push('SIGKILL');
  currentState = await discover();
  signalAllTargets('SIGKILL', currentState);

  const hardEnd = start + effectiveDeadlineMs;
  while (performance.now() < hardEnd) {
    currentState = await discover();
    if (isFullyClean(currentState)) {
      break;
    }
    signalAllTargets('SIGKILL', currentState);
    await sleep(POLL_INTERVAL_MS);
  }

  const orphanProof = await verifyProcessGroupOrphans(params.pgid, {
    ...discoverOpts,
    discoverOverride: params.discoverOverride,
  });
  return {
    signalsSent,
    killDurationMs: Math.round(performance.now() - start),
    orphanProof,
  };
}
