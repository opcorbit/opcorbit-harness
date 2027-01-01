/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  type CreateProfileInput,
  type CreateProfileResult,
  type DeleteProfileInput,
  type DeleteProfileResult,
  type ListProfilesInput,
  type ListProfilesResult,
  type ProfileErrorCode,
  type ProfileErrorResult,
  type ProfileId,
  ProfileIdSchema,
  type ProfileMetadata,
} from './types.ts';

const CURRENT_PROCESS_INSTANCE_ID = crypto.randomUUID();
const processActiveLocks = new Map<string, string>();
const inFlightLeaseReleases = new Map<string, Promise<void>>();
const pendingInternalPrimaryReleases = new Map<string, ProfileLockLease>();
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const PRIMARY_LOCK_FILE = '.profile.lock';
const RECLAIM_LOCK_FILE = '.profile.lock.reclaim';
const LOCK_TEMP_PREFIX = '.profile.lock.tmp.';
const MAX_RECLAIM_GC_CHAIN_DEPTH = 32;

const LockRecordSchema = z.object({
  schemaVersion: z.literal(1),
  pid: z.number().int().positive(),
  processInstanceId: z.string().min(1),
  lockId: z.string().min(1),
  sessionId: z.string().nullable().optional(),
  acquiredAt: z.string(),
});

const MetaRecordSchema = z.object({
  schemaVersion: z.literal(1),
  profileId: ProfileIdSchema,
  label: z.string().nullable(),
  tenantId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastOpenedAt: z.string().nullable(),
});

type ProfileLockRecord = z.infer<typeof LockRecordSchema>;

export interface ProfileLockLease {
  profileId: ProfileId;
  realProfileDir: string;
  lockPath: string;
  lockId: string;
  sessionId: string | null;
}

export type AcquireProfileLockResult =
  | { ok: true; lease: ProfileLockLease; realProfileDir: string; realUserDataDir: string; meta: ProfileMetadata }
  | ProfileErrorResult;

export type VerifiedUserDataDirResult =
  | { ok: true; realRoot: string; realProfileDir: string; realUserDataDir: string }
  | ProfileErrorResult;

export interface BrowserProfileManagerOptions {
  profileRootDir: string;
  artifactRootDir?: string;
}

export type ChromiumSingletonLockState = 'none' | 'live' | 'stale' | 'foreign';

function fail(code: ProfileErrorCode, message: string, profileId?: string): ProfileErrorResult {
  return profileId === undefined ? { ok: false, code, message } : { ok: false, code, message, profileId };
}

function errCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isWithinRelative(rel: string): boolean {
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrAncestor(parent: string, child: string): boolean {
  const normParent = CASE_INSENSITIVE_FS ? parent.toLowerCase() : parent;
  const normChild = CASE_INSENSITIVE_FS ? child.toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel === '' || isWithinRelative(rel);
}

function isExactChild(realParent: string, candidateReal: string, childName: string): boolean {
  return path.relative(realParent, candidateReal) === childName;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errCode(error) !== 'ESRCH';
  }
}

function isLockHolderDead(record: ProfileLockRecord, realProfileDir: string): boolean {
  if (record.pid === process.pid) {
    return (
      record.processInstanceId !== CURRENT_PROCESS_INSTANCE_ID &&
      processActiveLocks.get(realProfileDir) !== record.lockId
    );
  }
  return !isProcessAlive(record.pid);
}

function createLockRecord(lockId: string, sessionId?: string | null): ProfileLockRecord {
  return {
    schemaVersion: 1,
    pid: process.pid,
    processInstanceId: CURRENT_PROCESS_INSTANCE_ID,
    lockId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    acquiredAt: new Date().toISOString(),
  };
}

export function parseProfileId(
  raw: string,
): { ok: true; profileId: ProfileId } | { ok: false; code: 'PROFILE_INVALID_ID'; message: string } {
  const parsed = ProfileIdSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'PROFILE_INVALID_ID', message: parsed.error.issues[0]?.message ?? 'Invalid profileId' };
  }
  return { ok: true, profileId: parsed.data as ProfileId };
}

export function resolveDefaultProfileRootDir(artifactRootDir: string): string {
  const resolved = path.resolve(artifactRootDir);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}-profiles`);
}

async function resolveCanonicalPath(targetPath: string): Promise<{ ok: true; canonical: string } | ProfileErrorResult> {
  let current = path.resolve(targetPath);
  let base = current;
  const tail: string[] = [];

  for (;;) {
    try {
      base = await fsp.realpath(current);
      break;
    } catch (error) {
      if (errCode(error) !== 'ENOENT') return fail('PROFILE_PATH_UNSAFE', `Cannot canonicalize "${targetPath}"`);
      const linkStat = await fsp.lstat(current).catch(() => null);
      if (linkStat?.isSymbolicLink()) return fail('PROFILE_PATH_UNSAFE', `Dangling symlink in "${targetPath}"`);
      const parent = path.dirname(current);
      if (parent === current) {
        base = current;
        break;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }

  const rest = CASE_INSENSITIVE_FS ? tail.reverse().map((s) => s.toLowerCase()) : tail.reverse();
  return { ok: true, canonical: rest.length > 0 ? path.join(base, ...rest) : base };
}

export async function assertDisjointPaths(
  pathA: string,
  pathB: string,
): Promise<{ ok: true; canonicalA: string; canonicalB: string } | ProfileErrorResult> {
  const [a, b] = await Promise.all([resolveCanonicalPath(pathA), resolveCanonicalPath(pathB)]);
  if (!a.ok) return a;
  if (!b.ok) return b;
  if (isSameOrAncestor(a.canonical, b.canonical) || isSameOrAncestor(b.canonical, a.canonical)) {
    return fail('PROFILE_PATH_UNSAFE', `Paths must be strictly disjoint: "${pathA}" overlaps "${pathB}"`);
  }
  return { ok: true, canonicalA: a.canonical, canonicalB: b.canonical };
}

export async function inspectChromiumSingletonLock(realUserDataDir: string): Promise<ChromiumSingletonLockState> {
  const lockPath = path.join(realUserDataDir, 'SingletonLock');
  const stat = await fsp.lstat(lockPath).catch(() => null);
  if (!stat?.isSymbolicLink()) return 'none';
  const match = /^(.+)-([1-9]\d*)$/.exec(await fsp.readlink(lockPath).catch(() => ''));
  if (!match || match[1] !== os.hostname()) return 'foreign';
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid)) return 'foreign';
  return isProcessAlive(pid) ? 'live' : 'stale';
}

export async function cleanupStaleChromiumSingletonLock(realUserDataDir: string): Promise<boolean> {
  if ((await inspectChromiumSingletonLock(realUserDataDir)) !== 'stale') return false;
  const lockPath = path.join(realUserDataDir, 'SingletonLock');
  await fsp.unlink(lockPath).catch((error) => {
    if (errCode(error) !== 'ENOENT') throw error;
  });
  return true;
}

async function readJsonNoFollow<T>(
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

async function readMetaNoFollow(
  realProfileDir: string,
  expectedId: ProfileId,
): Promise<{ status: 'ok'; meta: ProfileMetadata } | { status: 'missing' | 'corrupt' | 'unsafe' }> {
  const res = await readJsonNoFollow(path.join(realProfileDir, 'meta.json'), MetaRecordSchema);
  if (res.status !== 'ok') return res;
  return res.data.profileId === expectedId ? { status: 'ok', meta: res.data as ProfileMetadata } : { status: 'corrupt' };
}

async function writeTempFile0600(filePath: string, content: string): Promise<'created' | 'exists' | 'unsafe'> {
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
      await fsp.unlink(filePath).catch(() => undefined);
    }
  }
}

async function writeLockFileExclusive(targetPath: string, content: string): Promise<'created' | 'exists' | 'unsafe'> {
  const tmpPath = path.join(path.dirname(targetPath), `${LOCK_TEMP_PREFIX}${process.pid}.${crypto.randomBytes(12).toString('hex')}`);
  const staged = await writeTempFile0600(tmpPath, content);
  if (staged !== 'created') return staged;
  try {
    await fsp.link(tmpPath, targetPath);
    return 'created';
  } catch (error) {
    const code = errCode(error);
    if (code === 'EEXIST') return 'exists';
    if (code === 'ELOOP' || code === 'EMLINK') return 'unsafe';
    throw error;
  } finally {
    await fsp.unlink(tmpPath).catch(() => undefined);
  }
}

async function unlinkIfLockMatches(filePath: string, expectedLockId: string): Promise<void> {
  const current = await readJsonNoFollow(filePath, LockRecordSchema);
  if (current.status === 'ok' && current.data.lockId === expectedLockId) {
    await fsp.unlink(filePath).catch(() => undefined);
  }
}

async function unlinkOwnedLockFile(filePath: string, expectedLockId: string): Promise<void> {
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

async function writeMetaAtomic(realProfileDir: string, meta: ProfileMetadata): Promise<{ ok: true } | ProfileErrorResult> {
  const metaPath = path.join(realProfileDir, 'meta.json');
  const existing = await fsp.lstat(metaPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
  if (existing === 'ERR' || (existing !== null && (existing.isSymbolicLink() || !existing.isFile()))) {
    return fail('PROFILE_PATH_UNSAFE', 'Refusing to overwrite symlink or non-file meta.json', meta.profileId);
  }
  const tmpPath = path.join(realProfileDir, `.meta.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    const staged = await writeTempFile0600(tmpPath, `${JSON.stringify(meta, null, 2)}\n`);
    if (staged !== 'created') return fail('PROFILE_PATH_UNSAFE', 'Failed to stage meta.json', meta.profileId);
    await fsp.rename(tmpPath, metaPath);
    return { ok: true };
  } catch (error) {
    await fsp.unlink(tmpPath).catch(() => undefined);
    return fail('PROFILE_PATH_UNSAFE', `Atomic meta.json write failed: ${errCode(error) ?? 'error'}`, meta.profileId);
  }
}

async function inspectSafeChildDir(
  realParent: string,
  childName: string,
  missingCode: ProfileErrorCode,
  profileId?: string,
): Promise<{ ok: true; realDir: string } | ProfileErrorResult> {
  try {
    const dir = path.join(realParent, childName);
    const stat = await fsp.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return fail('PROFILE_PATH_UNSAFE', `"${childName}" is a symlink or non-directory`, profileId);
    }
    const realDir = await fsp.realpath(dir);
    if (!isExactChild(realParent, realDir, childName)) {
      return fail('PROFILE_PATH_UNSAFE', `"${childName}" did not resolve to exact child directory`, profileId);
    }
    return { ok: true, realDir };
  } catch (error) {
    return fail(errCode(error) === 'ENOENT' ? missingCode : 'PROFILE_PATH_UNSAFE', `Cannot inspect "${childName}"`, profileId);
  }
}

function leaseReleaseKey(lockPath: string, lockId: string): string {
  return `${lockPath}\0${lockId}`;
}

function getReclaimGcSlotPath(realProfileDir: string, gcHash: string, slot: number): string {
  const baseName = `${RECLAIM_LOCK_FILE}.${gcHash}`;
  return path.join(realProfileDir, slot === 0 ? baseName : `${baseName}.${slot}`);
}

async function swapStaleLock(
  filePath: string,
  expectedLockId: string,
  nextRecord: ProfileLockRecord,
  profileId: ProfileId,
): Promise<{ ok: true } | ProfileErrorResult> {
  const current = await readJsonNoFollow(filePath, LockRecordSchema);
  if (current.status !== 'ok' || current.data.lockId !== expectedLockId) {
    return fail(current.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock changed or unsafe', profileId);
  }
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (errCode(error) === 'ENOENT') {
      return fail('PROFILE_IN_USE', 'Lock disappeared concurrently', profileId);
    }
    throw error;
  }
  const created = await writeLockFileExclusive(filePath, `${JSON.stringify(nextRecord)}\n`);
  if (created === 'created') return { ok: true };
  return fail(created === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Lock race lost or unsafe', profileId);
}

async function claimReclaimGcSlot(
  profileId: ProfileId,
  realProfileDir: string,
  gcHash: string,
  gcRecord: ProfileLockRecord,
): Promise<
  | { ok: true; claimedGcPath: string; deadGcSlots: Array<{ path: string; lockId: string }> }
  | ProfileErrorResult
> {
  const gcContent = `${JSON.stringify(gcRecord)}\n`;
  const deadGcSlots: Array<{ path: string; lockId: string }> = [];

  for (let slot = 0; slot < MAX_RECLAIM_GC_CHAIN_DEPTH; slot += 1) {
    const slotPath = getReclaimGcSlotPath(realProfileDir, gcHash, slot);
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
    if (existing.status !== 'ok' || !isLockHolderDead(existing.data, realProfileDir)) {
      return fail('PROFILE_IN_USE', 'Stale reclaim cleanup active or corrupt', profileId);
    }
    deadGcSlots.push({ path: slotPath, lockId: existing.data.lockId });
  }

  return fail('PROFILE_IN_USE', 'Reclaim GC slot chain depth exceeded', profileId);
}

async function reclaimPrimaryLock(
  profileId: ProfileId,
  realProfileDir: string,
  lockPath: string,
  stalePrimaryLockId: string,
  primaryRecord: ProfileLockRecord,
): Promise<{ ok: true } | ProfileErrorResult> {
  const reclaimPath = path.join(realProfileDir, RECLAIM_LOCK_FILE);
  const reclaimRecord = createLockRecord(crypto.randomUUID());
  const reclaimContent = `${JSON.stringify(reclaimRecord)}\n`;
  const rc = await writeLockFileExclusive(reclaimPath, reclaimContent);
  if (rc === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Reclaim lock path is unsafe', profileId);

  let holdingReclaimLock = rc === 'created';
  try {
    if (rc === 'exists') {
      const existing = await readJsonNoFollow(reclaimPath, LockRecordSchema);
      if (existing.status !== 'ok' || !isLockHolderDead(existing.data, realProfileDir)) {
        return fail(existing.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Reclaim lock active or unsafe', profileId);
      }
      const deadReclaimLockId = existing.data.lockId;
      const gcHash = crypto.createHash('sha256').update(deadReclaimLockId).digest('hex').slice(0, 16);
      const gcRecord = createLockRecord(crypto.randomUUID());
      const gcClaim = await claimReclaimGcSlot(profileId, realProfileDir, gcHash, gcRecord);
      if (!gcClaim.ok) return gcClaim;

      let retiredDeadReclaim = false;
      try {
        const recheckReclaim = await readJsonNoFollow(reclaimPath, LockRecordSchema);
        if (recheckReclaim.status === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Reclaim lock became unsafe', profileId);
        if (recheckReclaim.status !== 'ok' || recheckReclaim.data.lockId !== deadReclaimLockId) {
          return fail('PROFILE_IN_USE', 'Stale reclaim lock already retired', profileId);
        }
        try {
          await fsp.unlink(reclaimPath);
        } catch (error) {
          if (errCode(error) === 'ENOENT') return fail('PROFILE_IN_USE', 'Stale reclaim lock disappeared concurrently', profileId);
          throw error;
        }
        retiredDeadReclaim = true;

        const createdReclaim = await writeLockFileExclusive(reclaimPath, reclaimContent);
        if (createdReclaim !== 'created') {
          return fail(createdReclaim === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', 'Reclaim lock race lost or unsafe', profileId);
        }
        holdingReclaimLock = true;
      } finally {
        if (retiredDeadReclaim) {
          for (const deadSlot of gcClaim.deadGcSlots) await unlinkIfLockMatches(deadSlot.path, deadSlot.lockId);
        }
        await unlinkIfLockMatches(gcClaim.claimedGcPath, gcRecord.lockId);
      }
    }

    return await swapStaleLock(lockPath, stalePrimaryLockId, primaryRecord, profileId);
  } finally {
    if (holdingReclaimLock) {
      await unlinkIfLockMatches(reclaimPath, reclaimRecord.lockId);
    }
  }
}

export class BrowserProfileManager {
  readonly profileRootDir: string;
  private readonly artifactRootDir?: string;

  constructor(options: string | BrowserProfileManagerOptions) {
    if (typeof options === 'string') {
      this.profileRootDir = path.resolve(options);
    } else {
      this.profileRootDir = path.resolve(options.profileRootDir);
      this.artifactRootDir = options.artifactRootDir ? path.resolve(options.artifactRootDir) : undefined;
    }
  }

  private async resolveRoot(create: boolean): Promise<{ ok: true; realRoot: string | null } | ProfileErrorResult> {
    const canonicalRoot = await resolveCanonicalPath(this.profileRootDir);
    if (!canonicalRoot.ok) return canonicalRoot;
    if (this.artifactRootDir) {
      const disjoint = await assertDisjointPaths(this.artifactRootDir, this.profileRootDir);
      if (!disjoint.ok) return disjoint;
    }
    try {
      let stat = await fsp.lstat(this.profileRootDir).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
      if (stat === 'ERR' || (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory()))) {
        return fail('PROFILE_PATH_UNSAFE', 'profileRootDir must be a non-symlink directory');
      }
      if (stat === null) {
        if (!create) return { ok: true, realRoot: null };
        await fsp.mkdir(this.profileRootDir, { recursive: true, mode: 0o700 });
        stat = await fsp.lstat(this.profileRootDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return fail('PROFILE_PATH_UNSAFE', 'profileRootDir must be a non-symlink directory');
        }
      }
      if (create) await fsp.chmod(this.profileRootDir, 0o700);
      return { ok: true, realRoot: await fsp.realpath(this.profileRootDir) };
    } catch (error) {
      return fail('PROFILE_PATH_UNSAFE', `Failed to resolve profileRootDir: ${errCode(error) ?? 'error'}`);
    }
  }

  async ensureSafeRoot(): Promise<{ ok: true; realRoot: string } | ProfileErrorResult> {
    const resolved = await this.resolveRoot(true);
    if (!resolved.ok) return resolved;
    return resolved.realRoot ? { ok: true, realRoot: resolved.realRoot } : fail('PROFILE_PATH_UNSAFE', 'Failed to initialize root');
  }

  private async resolveProfileDir(profileId: ProfileId): Promise<{ ok: true; realRoot: string; realProfileDir: string } | ProfileErrorResult> {
    const root = await this.resolveRoot(false);
    if (!root.ok) return root;
    if (!root.realRoot) return fail('PROFILE_NOT_FOUND', `Profile "${profileId}" does not exist`, profileId);
    const child = await inspectSafeChildDir(root.realRoot, profileId, 'PROFILE_NOT_FOUND', profileId);
    return child.ok ? { ok: true, realRoot: root.realRoot, realProfileDir: child.realDir } : child;
  }

  async verifyLiveUserDataDir(profileId: ProfileId): Promise<VerifiedUserDataDirResult> {
    const parsed = parseProfileId(profileId);
    if (!parsed.ok) return parsed;
    const profileDir = await this.resolveProfileDir(parsed.profileId);
    if (!profileDir.ok) return profileDir;
    const userDataDir = await inspectSafeChildDir(profileDir.realProfileDir, 'user-data', 'PROFILE_PATH_UNSAFE', profileId);
    if (!userDataDir.ok) {
      if (userDataDir.code === 'PROFILE_PATH_UNSAFE') {
        const dirStillExists = await fsp.lstat(profileDir.realProfileDir).then(() => true, (e) => errCode(e) !== 'ENOENT');
        if (!dirStillExists) return fail('PROFILE_NOT_FOUND', `Profile "${profileId}" does not exist`, profileId);
      }
      return userDataDir;
    }
    if (!isSameOrAncestor(profileDir.realRoot, userDataDir.realDir)) {
      return fail('PROFILE_PATH_UNSAFE', `Profile "${profileId}" user-data escaped root`, profileId);
    }
    return { ok: true, realRoot: profileDir.realRoot, realProfileDir: profileDir.realProfileDir, realUserDataDir: userDataDir.realDir };
  }

  private async acquireDirLock(
    profileId: ProfileId,
    realProfileDir: string,
    sessionId: string | null,
  ): Promise<{ ok: true; lease: ProfileLockLease } | ProfileErrorResult> {
    const lockPath = path.join(realProfileDir, PRIMARY_LOCK_FILE);
    const pendingLease = pendingInternalPrimaryReleases.get(lockPath);
    if (pendingLease) {
      try {
        await this.releaseProfileLock(pendingLease);
      } catch (error) {
        return fail('PROFILE_PATH_UNSAFE', `Pending lock release failed: ${errCode(error) ?? 'error'}`, profileId);
      }
    }
    if (processActiveLocks.has(realProfileDir)) {
      return fail('PROFILE_IN_USE', `Profile "${profileId}" is already locked in this process`, profileId);
    }
    const lockId = crypto.randomUUID();
    const record = createLockRecord(lockId, sessionId);
    processActiveLocks.set(realProfileDir, lockId);
    let acquired = false;
    try {
      const first = await writeLockFileExclusive(lockPath, `${JSON.stringify(record)}\n`);
      if (first === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Primary lock path is unsafe', profileId);
      if (first === 'exists') {
        const existing = await readJsonNoFollow(lockPath, LockRecordSchema);
        if (existing.status !== 'ok' || !isLockHolderDead(existing.data, realProfileDir)) {
          return fail(existing.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', `Profile "${profileId}" is in use`, profileId);
        }
        const reclaimed = await reclaimPrimaryLock(profileId, realProfileDir, lockPath, existing.data.lockId, record);
        if (!reclaimed.ok) return reclaimed;
      }
      acquired = true;
      return { ok: true, lease: { profileId, realProfileDir, lockPath, lockId, sessionId } };
    } catch (error) {
      const code = errCode(error);
      if (code === 'ENOENT') {
        return fail('PROFILE_NOT_FOUND', `Profile "${profileId}" was deleted concurrently`, profileId);
      }
      return fail('PROFILE_PATH_UNSAFE', `Failed to acquire lock: ${code ?? 'error'}`, profileId);
    } finally {
      if (!acquired && processActiveLocks.get(realProfileDir) === lockId) {
        processActiveLocks.delete(realProfileDir);
      }
    }
  }

  async createProfile(input: CreateProfileInput): Promise<CreateProfileResult> {
    const parsed = parseProfileId(input.profileId);
    if (!parsed.ok) return parsed;
    const root = await this.ensureSafeRoot();
    if (!root.ok) return root;
    const dirPath = path.join(root.realRoot, parsed.profileId);
    let createdDirPath: string | null = null;
    try {
      await fsp.mkdir(dirPath, { mode: 0o700 });
      createdDirPath = dirPath;
    } catch (error) {
      const st = errCode(error) === 'EEXIST' ? await fsp.lstat(dirPath).catch(() => null) : null;
      const realExisting = st && !st.isSymbolicLink() && st.isDirectory() ? await fsp.realpath(dirPath).catch(() => null) : null;
      const alreadyExactDir = realExisting !== null && isExactChild(root.realRoot, realExisting, parsed.profileId);
      return fail(alreadyExactDir ? 'PROFILE_ALREADY_EXISTS' : 'PROFILE_PATH_UNSAFE', `Profile "${parsed.profileId}" exists or is unsafe`, parsed.profileId);
    }

    const rollbackCreatedDir = async (): Promise<void> => {
      if (!createdDirPath) return;
      const st = await fsp.lstat(createdDirPath).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        await fsp.rm(createdDirPath, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    try {
      const profileDir = await inspectSafeChildDir(root.realRoot, parsed.profileId, 'PROFILE_PATH_UNSAFE', parsed.profileId);
      if (!profileDir.ok) {
        await rollbackCreatedDir();
        return profileDir;
      }
      await fsp.chmod(profileDir.realDir, 0o700);
      await fsp.mkdir(path.join(profileDir.realDir, 'user-data'), { mode: 0o700 });
      const userDataDir = await inspectSafeChildDir(profileDir.realDir, 'user-data', 'PROFILE_PATH_UNSAFE', parsed.profileId);
      if (!userDataDir.ok) {
        await rollbackCreatedDir();
        return userDataDir;
      }
      await fsp.chmod(userDataDir.realDir, 0o700);
      const now = new Date().toISOString();
      const meta: ProfileMetadata = {
        schemaVersion: 1,
        profileId: parsed.profileId,
        label: input.label ?? null,
        tenantId: input.tenantId ?? null,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: null,
      };
      const written = await writeMetaAtomic(profileDir.realDir, meta);
      if (!written.ok) {
        await rollbackCreatedDir();
        return written;
      }
      return { ok: true, action: 'createProfile', profile: meta, profileDir: profileDir.realDir, userDataDir: userDataDir.realDir };
    } catch (error) {
      await rollbackCreatedDir();
      return fail('PROFILE_PATH_UNSAFE', `Failed to initialize profile "${parsed.profileId}": ${errCode(error) ?? 'error'}`, parsed.profileId);
    }
  }

  async listProfiles(input?: ListProfilesInput): Promise<ListProfilesResult> {
    const root = await this.resolveRoot(false);
    if (!root.ok) return root;
    if (!root.realRoot) return { ok: true, action: 'listProfiles', profileRootDir: this.profileRootDir, profiles: [] };
    const profiles: ProfileMetadata[] = [];
    for (const entry of await fsp.readdir(root.realRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const parsed = parseProfileId(entry.name);
      if (!parsed.ok) continue;
      const child = await inspectSafeChildDir(root.realRoot, parsed.profileId, 'PROFILE_PATH_UNSAFE', parsed.profileId);
      if (!child.ok) continue;
      const metaRes = await readMetaNoFollow(child.realDir, parsed.profileId);
      if (metaRes.status === 'ok' && (input?.tenantId === undefined || metaRes.meta.tenantId === input.tenantId)) {
        profiles.push(metaRes.meta);
      }
    }
    profiles.sort((a, b) => a.profileId.localeCompare(b.profileId));
    return { ok: true, action: 'listProfiles', profileRootDir: root.realRoot, profiles };
  }

  private async releaseOrQueuePending(lease: ProfileLockLease): Promise<string | null> {
    try {
      await this.releaseProfileLock(lease);
      return null;
    } catch (error) {
      pendingInternalPrimaryReleases.set(lease.lockPath, lease);
      return errCode(error) ?? 'error';
    }
  }

  async acquireProfileLock(profileId: string, sessionId?: string): Promise<AcquireProfileLockResult> {
    const parsed = parseProfileId(profileId);
    if (!parsed.ok) return parsed;
    const verified = await this.verifyLiveUserDataDir(parsed.profileId);
    if (!verified.ok) return verified;
    const locked = await this.acquireDirLock(parsed.profileId, verified.realProfileDir, sessionId ?? null);
    if (!locked.ok) return locked;
    let completed = false;
    try {
      const recheck = await this.verifyLiveUserDataDir(parsed.profileId);
      if (!recheck.ok) return recheck;
      const singletonState = await inspectChromiumSingletonLock(recheck.realUserDataDir);
      if (singletonState === 'live') {
        return fail('PROFILE_IN_USE', `Profile "${profileId}" has a live Chromium SingletonLock`, profileId);
      }
      if (singletonState === 'stale') {
        await cleanupStaleChromiumSingletonLock(recheck.realUserDataDir);
      }
      const metaRes = await readMetaNoFollow(recheck.realProfileDir, parsed.profileId);
      if (metaRes.status !== 'ok') {
        return fail(metaRes.status === 'missing' ? 'PROFILE_NOT_FOUND' : 'PROFILE_PATH_UNSAFE', `Profile "${profileId}" metadata is ${metaRes.status}`, profileId);
      }
      completed = true;
      return { ok: true, lease: locked.lease, realProfileDir: recheck.realProfileDir, realUserDataDir: recheck.realUserDataDir, meta: metaRes.meta };
    } catch (error) {
      return fail('PROFILE_PATH_UNSAFE', `Profile lock verification failed: ${errCode(error) ?? 'error'}`, profileId);
    } finally {
      if (!completed) {
        const releaseErr = await this.releaseOrQueuePending(locked.lease);
        if (releaseErr !== null) return fail('PROFILE_PATH_UNSAFE', `Failed to release lock during abort: ${releaseErr}`, profileId);
      }
    }
  }

  releaseProfileLock(lease: ProfileLockLease): Promise<void> {
    const releaseKey = leaseReleaseKey(lease.lockPath, lease.lockId);
    const inFlight = inFlightLeaseReleases.get(releaseKey);
    if (inFlight) return inFlight;
    if (processActiveLocks.get(lease.realProfileDir) !== lease.lockId) {
      if (pendingInternalPrimaryReleases.get(lease.lockPath)?.lockId === lease.lockId) {
        pendingInternalPrimaryReleases.delete(lease.lockPath);
      }
      return Promise.resolve();
    }

    const releasePromise = (async () => {
      let completed = false;
      try {
        await Promise.resolve();
        await unlinkOwnedLockFile(lease.lockPath, lease.lockId);
        completed = true;
      } finally {
        if (completed) {
          if (processActiveLocks.get(lease.realProfileDir) === lease.lockId) {
            processActiveLocks.delete(lease.realProfileDir);
          }
          if (pendingInternalPrimaryReleases.get(lease.lockPath)?.lockId === lease.lockId) {
            pendingInternalPrimaryReleases.delete(lease.lockPath);
          }
        }
        inFlightLeaseReleases.delete(releaseKey);
      }
    })();

    inFlightLeaseReleases.set(releaseKey, releasePromise);
    return releasePromise;
  }

  async touchProfileOpened(lease: ProfileLockLease): Promise<{ ok: true; profile: ProfileMetadata } | ProfileErrorResult> {
    if (processActiveLocks.get(lease.realProfileDir) !== lease.lockId) {
      return fail('PROFILE_IN_USE', `Profile "${lease.profileId}" requires an active lock lease`, lease.profileId);
    }
    const verified = await this.verifyLiveUserDataDir(lease.profileId);
    if (!verified.ok) return verified;
    if (verified.realProfileDir !== lease.realProfileDir) {
      return fail('PROFILE_PATH_UNSAFE', 'Profile directory does not match active lease', lease.profileId);
    }
    const diskLock = await readJsonNoFollow(lease.lockPath, LockRecordSchema);
    if (diskLock.status === 'unsafe') {
      return fail('PROFILE_PATH_UNSAFE', 'Primary lock file is unsafe', lease.profileId);
    }
    if (
      diskLock.status !== 'ok' ||
      diskLock.data.lockId !== lease.lockId ||
      diskLock.data.pid !== process.pid ||
      diskLock.data.processInstanceId !== CURRENT_PROCESS_INSTANCE_ID
    ) {
      return fail('PROFILE_IN_USE', `Profile "${lease.profileId}" lock lease is no longer active on disk`, lease.profileId);
    }
    const metaRes = await readMetaNoFollow(verified.realProfileDir, lease.profileId);
    if (metaRes.status !== 'ok') {
      return fail(metaRes.status === 'missing' ? 'PROFILE_NOT_FOUND' : 'PROFILE_PATH_UNSAFE', `Profile "${lease.profileId}" metadata is ${metaRes.status}`, lease.profileId);
    }
    const now = new Date().toISOString();
    const updated: ProfileMetadata = { ...metaRes.meta, updatedAt: now, lastOpenedAt: now };
    const written = await writeMetaAtomic(verified.realProfileDir, updated);
    return written.ok ? { ok: true, profile: updated } : written;
  }

  async deleteProfile(input: DeleteProfileInput): Promise<DeleteProfileResult> {
    const parsed = parseProfileId(input.profileId);
    if (!parsed.ok) return parsed;
    const safeDir = await this.resolveProfileDir(parsed.profileId);
    if (!safeDir.ok) return safeDir;
    const locked = await this.acquireDirLock(parsed.profileId, safeDir.realProfileDir, null);
    if (!locked.ok) return locked;
    let renamed = false;
    try {
      const recheck = await this.resolveProfileDir(parsed.profileId);
      if (!recheck.ok) return recheck;
      if (recheck.realProfileDir !== safeDir.realProfileDir) {
        return fail('PROFILE_PATH_UNSAFE', 'Profile directory changed during delete', parsed.profileId);
      }
      const userDataStat = await fsp
        .lstat(path.join(safeDir.realProfileDir, 'user-data'))
        .catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
      if (userDataStat === 'ERR') return fail('PROFILE_PATH_UNSAFE', 'Cannot inspect user-data during delete', parsed.profileId);
      if (userDataStat !== null) {
        const userDataCheck = await inspectSafeChildDir(safeDir.realProfileDir, 'user-data', 'PROFILE_PATH_UNSAFE', parsed.profileId);
        if (!userDataCheck.ok) return userDataCheck;
        if ((await inspectChromiumSingletonLock(userDataCheck.realDir)) === 'live') {
          return fail('PROFILE_IN_USE', `Profile "${parsed.profileId}" has a live Chromium SingletonLock`, parsed.profileId);
        }
      }
      const metaRes = await readMetaNoFollow(safeDir.realProfileDir, parsed.profileId);
      if (metaRes.status === 'unsafe') {
        return fail('PROFILE_PATH_UNSAFE', 'Refusing to delete profile with symlink meta.json', parsed.profileId);
      }
      const tombstoneDir = path.join(safeDir.realRoot, `.deleting.${parsed.profileId}.${crypto.randomUUID()}`);
      await fsp.rename(safeDir.realProfileDir, tombstoneDir);
      renamed = true;
      await fsp.rm(tombstoneDir, { recursive: true, force: true });
      return {
        ok: true,
        action: 'deleteProfile',
        profileId: parsed.profileId,
        tenantId: metaRes.status === 'ok' ? metaRes.meta.tenantId : null,
        deleted: true,
      };
    } catch (error) {
      return fail('PROFILE_PATH_UNSAFE', `Failed to delete profile "${parsed.profileId}": ${errCode(error) ?? 'error'}`, parsed.profileId);
    } finally {
      if (renamed) {
        if (processActiveLocks.get(locked.lease.realProfileDir) === locked.lease.lockId) {
          processActiveLocks.delete(locked.lease.realProfileDir);
        }
      } else {
        const releaseErr = await this.releaseOrQueuePending(locked.lease);
        if (releaseErr !== null) return fail('PROFILE_PATH_UNSAFE', `Failed to release lock during delete abort: ${releaseErr}`, parsed.profileId);
      }
    }
  }
}
