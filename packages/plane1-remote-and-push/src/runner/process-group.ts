import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { RunnerOrphanProof } from './types';

const execFileAsync = promisify(execFile);

const POLL_INTERVAL_MS = 20;
const MAX_GRACE_PERIOD_MS = 2_500;
const MAX_HARD_DEADLINE_MS = 4_800;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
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
 */
export function isProcessGroupSignallable(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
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
 * Returns true if at least one process received the signal, false if ESRCH (already gone).
 */
export function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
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

/**
 * Lists all live (non-zombie) PIDs currently belonging to POSIX process group `pgid`.
 */
export async function listLiveProcessGroupPids(pgid: number): Promise<number[]> {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  if (process.platform === 'win32') {
    return isPidAlive(pgid) ? [pgid] : [];
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,pgid=,stat='], {
      timeout: 2_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const surviving: number[] = [];
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const rowPgid = Number(parts[1]);
      const stat = parts[2] ?? '';
      if (
        Number.isInteger(pid) &&
        pid > 0 &&
        rowPgid === pgid &&
        !stat.startsWith('Z')
      ) {
        surviving.push(pid);
      }
    }
    return surviving;
  } catch {
    return isProcessGroupSignallable(pgid) ? [pgid] : [];
  }
}

export async function verifyProcessGroupOrphans(
  pgid: number,
): Promise<RunnerOrphanProof> {
  const survivingPids = await listLiveProcessGroupPids(pgid);
  const signallable = isProcessGroupSignallable(pgid);
  const effectivePids =
    survivingPids.length > 0
      ? survivingPids
      : signallable
        ? [pgid]
        : [];
  return {
    pgid,
    survivingPids: effectivePids,
    survivingOrphanCount: effectivePids.length,
    verifiedZeroOrphans: effectivePids.length === 0 && !signallable,
    checkedAt: new Date().toISOString(),
  };
}

export interface TerminateProcessGroupParams {
  child: ChildProcess;
  pgid: number;
  isChildClosed: () => boolean;
  gracePeriodMs?: number;
  hardDeadlineMs?: number;
}

export interface TerminateProcessGroupResult {
  signalsSent: Array<'SIGTERM' | 'SIGKILL'>;
  killDurationMs: number;
  orphanProof: RunnerOrphanProof;
}

/**
 * Terminates an entire detached process group with SIGTERM -> SIGKILL escalation
 * strictly within the <5s C01 revocation SLA and returns an OS-verified 0-orphan proof.
 */
export async function terminateProcessGroup(
  params: TerminateProcessGroupParams,
): Promise<TerminateProcessGroupResult> {
  const start = performance.now();
  const effectiveGraceMs = Math.min(
    Math.max(params.gracePeriodMs ?? 800, 50),
    MAX_GRACE_PERIOD_MS,
  );
  const effectiveDeadlineMs = Math.min(
    Math.max(params.hardDeadlineMs ?? 4_500, effectiveGraceMs + 500),
    MAX_HARD_DEADLINE_MS,
  );

  const signalsSent: Array<'SIGTERM' | 'SIGKILL'> = [];

  const isFullyClean = async (): Promise<boolean> => {
    if (!params.isChildClosed()) return false;
    if (isProcessGroupSignallable(params.pgid)) return false;
    const pids = await listLiveProcessGroupPids(params.pgid);
    return pids.length === 0;
  };

  if (await isFullyClean()) {
    const orphanProof = await verifyProcessGroupOrphans(params.pgid);
    return {
      signalsSent,
      killDurationMs: Math.round(performance.now() - start),
      orphanProof,
    };
  }

  // Phase 1: SIGTERM entire process group
  signalsSent.push('SIGTERM');
  signalProcessGroup(params.pgid, 'SIGTERM');
  try {
    if (!params.isChildClosed()) {
      params.child.kill('SIGTERM');
    }
  } catch {
    // Ignore ESRCH race
  }

  const graceEnd = start + effectiveGraceMs;
  while (performance.now() < graceEnd) {
    if (await isFullyClean()) {
      const orphanProof = await verifyProcessGroupOrphans(params.pgid);
      return {
        signalsSent,
        killDurationMs: Math.round(performance.now() - start),
        orphanProof,
      };
    }
    await sleep(POLL_INTERVAL_MS);
  }

  // Phase 2: Escalate to SIGKILL on entire process group + any remaining PIDs in pgid
  signalsSent.push('SIGKILL');
  signalProcessGroup(params.pgid, 'SIGKILL');
  try {
    if (!params.isChildClosed()) {
      params.child.kill('SIGKILL');
    }
  } catch {
    // Ignore ESRCH race
  }

  const remainingBeforeWait = await listLiveProcessGroupPids(params.pgid);
  for (const pid of remainingBeforeWait) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited
    }
  }

  const hardEnd = start + effectiveDeadlineMs;
  while (performance.now() < hardEnd) {
    if (await isFullyClean()) {
      break;
    }
    // Re-issue SIGKILL to any straggler spawned during teardown
    signalProcessGroup(params.pgid, 'SIGKILL');
    const stragglers = await listLiveProcessGroupPids(params.pgid);
    for (const pid of stragglers) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }

  const orphanProof = await verifyProcessGroupOrphans(params.pgid);
  return {
    signalsSent,
    killDurationMs: Math.round(performance.now() - start),
    orphanProof,
  };
}
