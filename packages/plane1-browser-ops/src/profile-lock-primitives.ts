/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { type ProfileErrorCode, type ProfileErrorResult, type ProfileId } from './types.ts';

export const PRIMARY_LOCK_FILE = '.profile.lock';
const RECLAIM_LOCK_FILE = '.profile.lock.reclaim';
const LOCK_TEMP_PREFIX = '.profile.lock.tmp.';
const EXTERNAL_OP_LOCK_PREFIX = '.profile-op.';
const LOCK_TEMP_V2_RE = /^\.profile\.lock\.tmp\.([1-9]\d*)\.([0-9a-f]{12})\.([0-9a-f]+)$/;
const LOCK_TEMP_LEGACY_RE = /^\.profile\.lock\.tmp\.([1-9]\d*)\.([A-Za-z0-9_-]+)$/;
const MAX_RECLAIM_GC_CHAIN_DEPTH = 32;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export const LockRecordSchema = z.object({
  schemaVersion: z.literal(1),
  pid: z.number().int().positive(),
  processInstanceId: z.string().min(1),
  lockId: z.string().min(1),
  sessionId: z.string().nullable().optional(),
  acquiredAt: z.string(),
});

export type ProfileLockRecord = z.infer<typeof LockRecordSchema>;

export interface ProfileLockLease {
  profileId: ProfileId;
  realProfileDir: string;
  lockPath: string;
  lockId: string;
  sessionId: string | null;
}

export interface ExternalLifecycleLockHandle {
  profileId: ProfileId;
  lockPath: string;
  lockId: string;
}

export interface ProcessBirthIdentity {
  id: string;
  reliable: boolean;
  procHash: string;
}

type FailFn = (code: ProfileErrorCode, message: string, profileId?: string) => ProfileErrorResult;

let cachedProcessIdentity: ProcessBirthIdentity | null = null;
const processActiveLifecycleLocks = new Map<string, string>();
const inFlightTempPaths = new Set<string>();
const pendingTempCleanups = new Set<string>();
const pendingInternalPrimaryReleases = new Map<string, ProfileLockLease>();
const pendingInternalLifecycleReleases = new Map<string, ExternalLifecycleLockHandle>();

export function errCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errCode(error) !== 'ESRCH';
  }
}

export function getProcessIdentity(): ProcessBirthIdentity {
  if (cachedProcessIdentity !== null) return cachedProcessIdentity;
  let id: string | null = null;
  let reliable = false;

  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx !== -1) {
        const fields = stat.slice(closeIdx + 1).trim().split(/\s+/);
        const startTime = fields[19];
        if (startTime && /^\d+$/.test(startTime)) {
          id = `linux:${process.pid}:${startTime}`;
          reliable = true;
        }
      }
    } else if (process.platform === 'darwin') {
      const lstart = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (lstart.length > 0) {
        id = `darwin:${process.pid}:${lstart}`;
        reliable = true;
      }
    }
  } catch {
    // Fall through to fail-closed unreliable identity when OS birth metadata is unavailable.
  }

  if (id === null) {
    id = `unknown:${process.pid}:${crypto.randomUUID()}`;
    reliable = false;
  }
  const procHash = crypto.createHash('sha256').update(id).digest('hex').slice(0, 12);
  cachedProcessIdentity = { id, reliable, procHash };
  return cachedProcessIdentity;
}

export function isLockHolderDead(record: ProfileLockRecord, activeLockIdInDir?: string): boolean {
  if (record.pid === process.pid) {
    if (activeLockIdInDir !== undefined && activeLockIdInDir === record.lockId) return false;
    const current = getProcessIdentity();
    if (!current.reliable) return false;
    if (typeof record.processInstanceId !== 'string' || record.processInstanceId.length === 0) return false;
    if (record.processInstanceId.startsWith('unknown:')) return false;
    return record.processInstanceId !== current.id;
  }
  return !isProcessAlive(record.pid);
}

export function createLockRecord(lockId: string, sessionId?: string | null): ProfileLockRecord {
  return {
    schemaVersion: 1,
    pid: process.pid,
    processInstanceId: getProcessIdentity().id,
    lockId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    acquiredAt: new Date().toISOString(),
  };
}

export async function readJsonNoFollow<T>(
  filePath: string,
  schema: z.ZodType<T>,
): Promise<{ status: 'ok'; data: T } | { status: 'missing' | 'corrupt' | 'unsafe' }> {
  let fh: fsp.FileHandle | undefined;
  try {
    if (O_NOFOLLOW === 0) {
      const linkStat = await fsp.lstat(filePath);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) return { status: 'unsafe' };
    }
    fh = await fsp.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!(await fh.stat()).isFile()) return { status: 'unsafe' };
    const parsed = schema.safeParse(JSON.parse(await fh.readFile('utf8')));
    return parsed.success ? { status: 'ok', data: parsed.data } : { status: 'corrupt' };
  } catch (error) {
    const code = errCode(error);
    if (code === 'ELOOP' || code === 'EMLINK') return { status: 'unsafe' };
    return code === 'ENOENT' ? { status: 'missing' } : { status: 'corrupt' };
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export async function writeTempFile0600(filePath: string, content: string): Promise<'created' | 'exists' | 'unsafe'> {
  let fh: fsp.FileHandle | undefined;
  let opened = false;
  let succeeded = false;
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW;
  try {
    fh = await fsp.open(filePath, flags, 0o600);
    opened = true;
    await fh.chmod(0o600);
    await fh.writeFile(content, 'utf8');
    await fh.sync();
    await fh.close();
    fh = undefined;
    succeeded = true;
    return 'created';
  } catch (error) {
    const code = errCode(error);
    if (!opened && code === 'EEXIST') return 'exists';
    if (!opened && (code === 'ELOOP' || code === 'EMLINK')) return 'unsafe';
    throw error;
  } finally {
    await fh?.close().catch(() => undefined);
    if (opened && !succeeded) {
      try {
        await fsp.unlink(filePath);
      } catch (unlinkErr) {
        if (errCode(unlinkErr) !== 'ENOENT') pendingTempCleanups.add(filePath);
      }
    }
  }
}

export async function writeLockFileExclusive(targetPath: string, content: string): Promise<'created' | 'exists' | 'unsafe'> {
  const { procHash } = getProcessIdentity();
  const tmpPath = path.join(
    path.dirname(targetPath),
    `${LOCK_TEMP_PREFIX}${process.pid}.${procHash}.${crypto.randomBytes(12).toString('hex')}`,
  );
  inFlightTempPaths.add(tmpPath);
  let staged: 'created' | 'exists' | 'unsafe';
  try {
    staged = await writeTempFile0600(tmpPath, content);
  } catch (error) {
    inFlightTempPaths.delete(tmpPath);
    throw error;
  }
  if (staged !== 'created') {
    inFlightTempPaths.delete(tmpPath);
    return staged;
  }
  try {
    await fsp.link(tmpPath, targetPath);
    return 'created';
  } catch (error) {
    const code = errCode(error);
    if (code === 'EEXIST') return 'exists';
    if (code === 'ELOOP' || code === 'EMLINK') return 'unsafe';
    throw error;
  } finally {
    try {
      await fsp.unlink(tmpPath);
    } catch (unlinkErr) {
      if (errCode(unlinkErr) !== 'ENOENT') pendingTempCleanups.add(tmpPath);
    } finally {
      inFlightTempPaths.delete(tmpPath);
    }
  }
}

async function unlinkIfLockMatches(filePath: string, expectedLockId: string): Promise<void> {
  const current = await readJsonNoFollow(filePath, LockRecordSchema);
  if (current.status === 'ok' && current.data.lockId === expectedLockId) {
    await fsp.unlink(filePath).catch(() => undefined);
  }
}

export async function unlinkOwnedLockFile(filePath: string, expectedLockId: string): Promise<void> {
  let fh: fsp.FileHandle | undefined;
  let raw: string;
  try {
    if (O_NOFOLLOW === 0) {
      const linkStat = await fsp.lstat(filePath);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) return;
    }
    fh = await fsp.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!(await fh.stat()).isFile()) return;
    raw = await fh.readFile('utf8');
  } catch (error) {
    const code = errCode(error);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EMLINK') return;
    throw error;
  } finally {
    await fh?.close().catch(() => undefined);
  }

  let parsedLockId: string | null = null;
  try {
    const parsed = LockRecordSchema.safeParse(JSON.parse(raw));
    if (parsed.success) parsedLockId = parsed.data.lockId;
  } catch {
    return;
  }
  if (parsedLockId !== expectedLockId) return;

  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (errCode(error) === 'ENOENT') return;
    throw error;
  }
}

export function getExternalLifecycleLockPath(realRoot: string, profileId: ProfileId): string {
  const hash = crypto.createHash('sha256').update(profileId).digest('hex').slice(0, 16);
  return path.join(realRoot, `${EXTERNAL_OP_LOCK_PREFIX}${hash}.lock`);
}

export function recordPendingPrimaryRelease(lease: ProfileLockLease): void {
  pendingInternalPrimaryReleases.set(lease.lockPath, lease);
}

export function clearPendingPrimaryRelease(lockPath: string, lockId: string): void {
  const existing = pendingInternalPrimaryReleases.get(lockPath);
  if (existing && existing.lockId === lockId) {
    pendingInternalPrimaryReleases.delete(lockPath);
  }
}

export async function drainPendingTempCleanups(dirPath?: string): Promise<void> {
  for (const tmpPath of [...pendingTempCleanups]) {
    if (dirPath !== undefined && path.dirname(tmpPath) !== dirPath) continue;
    try {
      await fsp.unlink(tmpPath);
      pendingTempCleanups.delete(tmpPath);
    } catch (error) {
      if (errCode(error) === 'ENOENT') pendingTempCleanups.delete(tmpPath);
    }
  }
}

export async function drainPendingPrimaryRelease(
  lockPath: string,
  releaseFn: (lease: ProfileLockLease) => Promise<void>,
): Promise<{ ok: true } | { ok: false; code: string }> {
  const pending = pendingInternalPrimaryReleases.get(lockPath);
  if (!pending) return { ok: true };
  try {
    await releaseFn(pending);
    clearPendingPrimaryRelease(pending.lockPath, pending.lockId);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: errCode(error) ?? 'error' };
  }
}

export async function drainPendingLifecycleRelease(
  lockPath: string,
): Promise<{ ok: true } | { ok: false; code: string }> {
  const pending = pendingInternalLifecycleReleases.get(lockPath);
  if (!pending) return { ok: true };
  try {
    await releaseExternalLifecycleLock(pending);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: errCode(error) ?? 'error' };
  }
}

async function claimGcSlotChain(
  profileId: ProfileId,
  slotPathForIndex: (slot: number) => string,
  gcRecord: ProfileLockRecord,
  activeLockIdInDir: string | undefined,
  fail: FailFn,
): Promise<{ ok: true; claimedGcPath: string; deadGcSlots: Array<{ path: string; lockId: string }> } | ProfileErrorResult> {
  const gcContent = `${JSON.stringify(gcRecord)}\n`;
  const deadGcSlots: Array<{ path: string; lockId: string }> = [];

  for (let slot = 0; slot < MAX_RECLAIM_GC_CHAIN_DEPTH; slot += 1) {
    const slotPath = slotPathForIndex(slot);
    const created = await writeLockFileExclusive(slotPath, gcContent);
    if (created === 'created') return { ok: true, claimedGcPath: slotPath, deadGcSlots };
    if (created === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Reclaim GC lock path is unsafe', profileId);

    const linkStat = await fsp.lstat(slotPath).catch((error) => (errCode(error) === 'ENOENT' ? null : ('ERR' as const)));
    if (linkStat === 'ERR') return fail('PROFILE_PATH_UNSAFE', 'Cannot inspect reclaim GC lock slot', profileId);
    if (linkStat === null) return fail('PROFILE_IN_USE', 'Reclaim GC lock slot changed concurrently', profileId);
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      return fail('PROFILE_PATH_UNSAFE', 'Reclaim GC lock slot is a symlink or non-file', profileId);
    }

    const existing = await readJsonNoFollow(slotPath, LockRecordSchema);
    if (existing.status === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Reclaim GC lock slot is unsafe', profileId);
    if (existing.status !== 'ok' || !isLockHolderDead(existing.data, activeLockIdInDir)) {
      return fail('PROFILE_IN_USE', 'Stale reclaim cleanup active or corrupt', profileId);
    }
    deadGcSlots.push({ path: slotPath, lockId: existing.data.lockId });
  }

  return fail('PROFILE_IN_USE', 'Reclaim GC slot chain depth exceeded', profileId);
}

async function acquireLockWithGcSelfHeal(
  profileId: ProfileId,
  lockPath: string,
  lockRecord: ProfileLockRecord,
  slotPathForDeadLock: (deadLockId: string, slot: number) => string,
  activeLockIdInDir: string | undefined,
  fail: FailFn,
): Promise<{ ok: true } | ProfileErrorResult> {
  const lockContent = `${JSON.stringify(lockRecord)}\n`;
  const first = await writeLockFileExclusive(lockPath, lockContent);
  if (first === 'created') return { ok: true };
  if (first === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Lock path is unsafe', profileId);

  const existing = await readJsonNoFollow(lockPath, LockRecordSchema);
  if (existing.status !== 'ok' || !isLockHolderDead(existing.data, activeLockIdInDir)) {
    return fail(existing.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock active or unsafe', profileId);
  }
  const deadLockId = existing.data.lockId;
  const gcRecord = createLockRecord(crypto.randomUUID());
  const gcClaim = await claimGcSlotChain(
    profileId,
    (slot) => slotPathForDeadLock(deadLockId, slot),
    gcRecord,
    activeLockIdInDir,
    fail,
  );
  if (!gcClaim.ok) return gcClaim;

  let retiredDeadLock = false;
  try {
    const recheck = await readJsonNoFollow(lockPath, LockRecordSchema);
    if (recheck.status === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Lock became unsafe', profileId);
    if (recheck.status !== 'ok' || recheck.data.lockId !== deadLockId) {
      return fail('PROFILE_IN_USE', 'Stale lock already retired', profileId);
    }
    try {
      await fsp.unlink(lockPath);
    } catch (error) {
      if (errCode(error) === 'ENOENT') return fail('PROFILE_IN_USE', 'Stale lock disappeared concurrently', profileId);
      throw error;
    }
    retiredDeadLock = true;

    const created = await writeLockFileExclusive(lockPath, lockContent);
    if (created !== 'created') {
      return fail(created === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock race lost or unsafe', profileId);
    }
    return { ok: true };
  } finally {
    if (retiredDeadLock) {
      for (const deadSlot of gcClaim.deadGcSlots) await unlinkIfLockMatches(deadSlot.path, deadSlot.lockId);
    }
    await unlinkIfLockMatches(gcClaim.claimedGcPath, gcRecord.lockId);
  }
}

export async function acquireExternalLifecycleLock(
  realRoot: string,
  profileId: ProfileId,
  fail: FailFn,
): Promise<{ ok: true; handle: ExternalLifecycleLockHandle } | ProfileErrorResult> {
  const lockPath = getExternalLifecycleLockPath(realRoot, profileId);
  await drainPendingTempCleanups(realRoot);
  const drained = await drainPendingLifecycleRelease(lockPath);
  if (!drained.ok) {
    return fail('PROFILE_PATH_UNSAFE', `Pending lifecycle lock release failed: ${drained.code}`, profileId);
  }
  if (processActiveLifecycleLocks.has(lockPath)) {
    return fail('PROFILE_IN_USE', `Profile "${profileId}" lifecycle operation already in progress`, profileId);
  }
  const lockId = crypto.randomUUID();
  const lockRecord = createLockRecord(lockId);
  processActiveLifecycleLocks.set(lockPath, lockId);
  let acquired = false;
  try {
    const res = await acquireLockWithGcSelfHeal(
      profileId,
      lockPath,
      lockRecord,
      (deadLockId, slot) => {
        const gcHash = crypto.createHash('sha256').update(deadLockId).digest('hex').slice(0, 16);
        return slot === 0 ? `${lockPath}.gc.${gcHash}` : `${lockPath}.gc.${gcHash}.${slot}`;
      },
      lockId,
      fail,
    );
    if (!res.ok) return res;
    acquired = true;
    return { ok: true, handle: { profileId, lockPath, lockId } };
  } catch (error) {
    return fail('PROFILE_PATH_UNSAFE', `Failed to acquire lifecycle lock: ${errCode(error) ?? 'error'}`, profileId);
  } finally {
    if (!acquired && processActiveLifecycleLocks.get(lockPath) === lockId) {
      processActiveLifecycleLocks.delete(lockPath);
    }
  }
}

export async function releaseExternalLifecycleLock(handle: ExternalLifecycleLockHandle): Promise<void> {
  let completed = false;
  try {
    await unlinkOwnedLockFile(handle.lockPath, handle.lockId);
    completed = true;
  } catch (error) {
    pendingInternalLifecycleReleases.set(handle.lockPath, handle);
    throw error;
  } finally {
    if (completed) {
      if (processActiveLifecycleLocks.get(handle.lockPath) === handle.lockId) {
        processActiveLifecycleLocks.delete(handle.lockPath);
      }
      const pending = pendingInternalLifecycleReleases.get(handle.lockPath);
      if (pending && pending.lockId === handle.lockId) {
        pendingInternalLifecycleReleases.delete(handle.lockPath);
      }
    }
  }
}

async function tryAcquireExternalLifecycleLockNonBlocking(
  realRoot: string,
  profileId: ProfileId,
): Promise<ExternalLifecycleLockHandle | null> {
  const lockPath = getExternalLifecycleLockPath(realRoot, profileId);
  if (pendingInternalLifecycleReleases.has(lockPath) || processActiveLifecycleLocks.has(lockPath)) return null;
  const lockId = crypto.randomUUID();
  const lockRecord = createLockRecord(lockId);
  processActiveLifecycleLocks.set(lockPath, lockId);
  try {
    const created = await writeLockFileExclusive(lockPath, `${JSON.stringify(lockRecord)}\n`);
    if (created === 'created') return { profileId, lockPath, lockId };
  } catch {
    // Non-blocking best-effort lock acquisition: skip sweep on contention or I/O error.
  }
  if (processActiveLifecycleLocks.get(lockPath) === lockId) {
    processActiveLifecycleLocks.delete(lockPath);
  }
  return null;
}

export async function reclaimPrimaryLock(
  profileId: ProfileId,
  realProfileDir: string,
  lockPath: string,
  stalePrimaryLockId: string,
  primaryRecord: ProfileLockRecord,
  activeLockIdInDir: string | undefined,
  fail: FailFn,
): Promise<{ ok: true } | ProfileErrorResult> {
  const reclaimPath = path.join(realProfileDir, RECLAIM_LOCK_FILE);
  const reclaimRecord = createLockRecord(crypto.randomUUID());
  const reclaimedR = await acquireLockWithGcSelfHeal(
    profileId,
    reclaimPath,
    reclaimRecord,
    (deadReclaimLockId, slot) => {
      const gcHash = crypto.createHash('sha256').update(deadReclaimLockId).digest('hex').slice(0, 16);
      const baseName = `${RECLAIM_LOCK_FILE}.${gcHash}`;
      return path.join(realProfileDir, slot === 0 ? baseName : `${baseName}.${slot}`);
    },
    activeLockIdInDir,
    fail,
  );
  if (!reclaimedR.ok) return reclaimedR;

  try {
    const current = await readJsonNoFollow(lockPath, LockRecordSchema);
    if (current.status !== 'ok' || current.data.lockId !== stalePrimaryLockId) {
      return fail(current.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock changed or unsafe', profileId);
    }
    try {
      await fsp.unlink(lockPath);
    } catch (error) {
      if (errCode(error) === 'ENOENT') return fail('PROFILE_IN_USE', 'Lock disappeared concurrently', profileId);
      throw error;
    }
    const created = await writeLockFileExclusive(lockPath, `${JSON.stringify(primaryRecord)}\n`);
    if (created === 'created') return { ok: true };
    return fail(created === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock race lost or unsafe', profileId);
  } finally {
    await unlinkIfLockMatches(reclaimPath, reclaimRecord.lockId);
  }
}

function classifyLockHelperName(name: string): 'reclaim' | 'temp' | null {
  if (name === RECLAIM_LOCK_FILE || name.startsWith(`${RECLAIM_LOCK_FILE}.`)) return 'reclaim';
  if (name.startsWith(LOCK_TEMP_PREFIX)) return 'temp';
  return null;
}

function classifyTempLockHelper(entryName: string, fullPath: string): 'live' | 'dead' | 'invalid' {
  if (inFlightTempPaths.has(fullPath)) return 'live';
  const v2 = LOCK_TEMP_V2_RE.exec(entryName);
  if (v2) {
    const pid = Number(v2[1]);
    const procHash = v2[2];
    if (!Number.isSafeInteger(pid) || !procHash) return 'invalid';
    if (pid !== process.pid) return isProcessAlive(pid) ? 'live' : 'dead';
    const current = getProcessIdentity();
    if (!current.reliable) return 'live';
    return procHash === current.procHash ? 'live' : 'dead';
  }
  const legacy = LOCK_TEMP_LEGACY_RE.exec(entryName);
  if (legacy) {
    const pid = Number(legacy[1]);
    if (!Number.isSafeInteger(pid)) return 'invalid';
    if (pid !== process.pid) return isProcessAlive(pid) ? 'live' : 'dead';
    // Current process only creates 3-segment v2 temp files; 2-segment same-PID files are non-live residue.
    return 'dead';
  }
  return 'invalid';
}

export async function inspectProfileLockHelpers(
  realProfileDir: string,
  profileId: ProfileId,
  activeLockIdInDir: string | undefined,
  fail: FailFn,
): Promise<{ ok: true } | ProfileErrorResult> {
  for (const entryName of await fsp.readdir(realProfileDir)) {
    const kind = classifyLockHelperName(entryName);
    if (!kind) continue;
    const entryPath = path.join(realProfileDir, entryName);
    const st = await fsp.lstat(entryPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
    if (st === null) continue;
    if (st === 'ERR' || st.isSymbolicLink() || !st.isFile()) {
      return fail('PROFILE_IN_USE', `Profile "${profileId}" has unsafe lock helper "${entryName}"`, profileId);
    }
    if (kind === 'reclaim') {
      const parsed = await readJsonNoFollow(entryPath, LockRecordSchema);
      if (parsed.status === 'missing') continue;
      if (parsed.status !== 'ok' || !isLockHolderDead(parsed.data, activeLockIdInDir)) {
        return fail('PROFILE_IN_USE', `Profile "${profileId}" has active or unreadable reclaim helper`, profileId);
      }
    } else if (classifyTempLockHelper(entryName, entryPath) !== 'dead') {
      return fail('PROFILE_IN_USE', `Profile "${profileId}" has active or unparseable temp lock helper`, profileId);
    }
  }
  return { ok: true };
}

export async function sweepDeadOrphanLockHelpers(
  realProfileDir: string,
  realRoot: string,
  profileId: ProfileId,
  activeLockIdInDir: string | undefined,
): Promise<void> {
  const preEntries = await fsp.readdir(realProfileDir).catch(() => null);
  if (!preEntries || !preEntries.some((name) => classifyLockHelperName(name) !== null)) return;

  const lifecycle = await tryAcquireExternalLifecycleLockNonBlocking(realRoot, profileId);
  if (!lifecycle) return;
  try {
    const entries = await fsp.readdir(realProfileDir).catch(() => null);
    if (!entries) return;

    const deadReclaimSlots: Array<{ name: string; path: string; lockId: string }> = [];
    const blockedGcHashes = new Set<string>();
    let rootReclaimDead: { path: string; lockId: string; gcHash: string } | null = null;
    let liveRootReclaimGcHash: string | null = null;

    for (const entryName of entries) {
      const kind = classifyLockHelperName(entryName);
      if (!kind) continue;
      const entryPath = path.join(realProfileDir, entryName);
      const st = await fsp.lstat(entryPath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        if (kind === 'reclaim' && entryName.startsWith(`${RECLAIM_LOCK_FILE}.`)) {
          const hashPart = entryName.slice(RECLAIM_LOCK_FILE.length + 1).split('.')[0];
          if (hashPart) blockedGcHashes.add(hashPart);
        }
        continue;
      }
      if (kind === 'temp') {
        if (classifyTempLockHelper(entryName, entryPath) === 'dead') {
          await fsp.unlink(entryPath).catch(() => undefined);
        }
        continue;
      }
      const parsed = await readJsonNoFollow(entryPath, LockRecordSchema);
      if (entryName === RECLAIM_LOCK_FILE) {
        if (parsed.status === 'ok') {
          const gcHash = crypto.createHash('sha256').update(parsed.data.lockId).digest('hex').slice(0, 16);
          if (isLockHolderDead(parsed.data, activeLockIdInDir)) {
            rootReclaimDead = { path: entryPath, lockId: parsed.data.lockId, gcHash };
          } else {
            liveRootReclaimGcHash = gcHash;
          }
        }
      } else {
        const hashPart = entryName.slice(RECLAIM_LOCK_FILE.length + 1).split('.')[0] ?? '';
        if (parsed.status === 'ok' && isLockHolderDead(parsed.data, activeLockIdInDir)) {
          deadReclaimSlots.push({ name: entryName, path: entryPath, lockId: parsed.data.lockId });
        } else if (hashPart) {
          blockedGcHashes.add(hashPart);
        }
      }
    }

    // Never bypass a live/corrupt/symlink GC slot when sweeping dead R (defense-in-depth alongside external L).
    if (rootReclaimDead && !blockedGcHashes.has(rootReclaimDead.gcHash)) {
      await unlinkIfLockMatches(rootReclaimDead.path, rootReclaimDead.lockId);
    }
    for (const slot of deadReclaimSlots) {
      const hashPart = slot.name.slice(RECLAIM_LOCK_FILE.length + 1).split('.')[0] ?? '';
      if (liveRootReclaimGcHash !== null && hashPart === liveRootReclaimGcHash) continue;
      if (rootReclaimDead && hashPart === rootReclaimDead.gcHash && blockedGcHashes.has(hashPart)) continue;
      await unlinkIfLockMatches(slot.path, slot.lockId);
    }
  } finally {
    await releaseExternalLifecycleLock(lifecycle).catch(() => undefined);
  }
}
