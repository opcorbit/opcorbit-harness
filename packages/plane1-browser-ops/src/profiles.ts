/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  acquireExternalLifecycleLock,
  clearPendingPrimaryRelease,
  createLockRecord,
  drainPendingLifecycleRelease,
  drainPendingPrimaryRelease,
  drainPendingTempCleanups,
  errCode,
  type ExternalLifecycleLockHandle,
  getExternalLifecycleLockPath,
  getProcessIdentity,
  inspectProfileLockHelpers,
  isLockHolderDead,
  isProcessAlive,
  LockRecordSchema,
  PRIMARY_LOCK_FILE,
  type ProfileLockLease,
  readJsonNoFollow,
  reclaimPrimaryLock,
  recordPendingPrimaryRelease,
  releaseExternalLifecycleLock,
  sweepDeadOrphanLockHelpers,
  unlinkOwnedLockFile,
  writeLockFileExclusive,
  writeTempFile0600,
} from './profile-lock-primitives.ts';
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

export type { ProfileLockLease };

const processActiveLocks = new Map<string, string>();
const inFlightLeaseReleases = new Map<string, Promise<void>>();
const inFlightLeaseTouches = new Map<string, Set<Promise<unknown>>>();
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

const MetaRecordSchema = z.object({
  schemaVersion: z.literal(1),
  profileId: ProfileIdSchema,
  label: z.string().nullable(),
  tenantId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastOpenedAt: z.string().nullable(),
});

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

function leaseReleaseKey(lockPath: string, lockId: string): string {
  return `${lockPath}\0${lockId}`;
}

function isLeaseActiveForTouch(lease: ProfileLockLease): boolean {
  return (
    processActiveLocks.get(lease.realProfileDir) === lease.lockId &&
    !inFlightLeaseReleases.has(leaseReleaseKey(lease.lockPath, lease.lockId))
  );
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

async function readMetaNoFollow(
  realProfileDir: string,
  expectedId: ProfileId,
): Promise<{ status: 'ok'; meta: ProfileMetadata } | { status: 'missing' | 'corrupt' | 'unsafe' }> {
  const res = await readJsonNoFollow(path.join(realProfileDir, 'meta.json'), MetaRecordSchema);
  if (res.status !== 'ok') return res;
  return res.data.profileId === expectedId ? { status: 'ok', meta: res.data as ProfileMetadata } : { status: 'corrupt' };
}

async function writeMetaAtomic(
  realProfileDir: string,
  meta: ProfileMetadata,
  beforeRename?: () => boolean,
): Promise<{ ok: true } | ProfileErrorResult> {
  const metaPath = path.join(realProfileDir, 'meta.json');
  const existing = await fsp.lstat(metaPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
  if (existing === 'ERR' || (existing !== null && (existing.isSymbolicLink() || !existing.isFile()))) {
    return fail('PROFILE_PATH_UNSAFE', 'Refusing to overwrite symlink or non-file meta.json', meta.profileId);
  }
  const tmpPath = path.join(realProfileDir, `.meta.json.tmp.${process.pid}.${crypto.randomBytes(12).toString('hex')}`);
  try {
    const staged = await writeTempFile0600(tmpPath, `${JSON.stringify(meta, null, 2)}\n`);
    if (staged !== 'created') return fail('PROFILE_PATH_UNSAFE', 'Failed to stage meta.json', meta.profileId);
    if (beforeRename && !beforeRename()) {
      await fsp.unlink(tmpPath).catch(() => undefined);
      return fail('PROFILE_IN_USE', `Profile "${meta.profileId}" lock lease is releasing or released`, meta.profileId);
    }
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

async function classifyExistingProfilePath(
  realRoot: string,
  profileId: ProfileId,
  dirPath: string,
): Promise<ProfileErrorResult> {
  const st = await fsp.lstat(dirPath).catch(() => null);
  const realExisting = st && !st.isSymbolicLink() && st.isDirectory() ? await fsp.realpath(dirPath).catch(() => null) : null;
  const alreadyExactDir = realExisting !== null && isExactChild(realRoot, realExisting, profileId);
  return fail(alreadyExactDir ? 'PROFILE_ALREADY_EXISTS' : 'PROFILE_PATH_UNSAFE', `Profile "${profileId}" exists or is unsafe`, profileId);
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

  private async drainPendingForProfile(
    profileId: ProfileId,
    realRoot: string,
    realProfileDir?: string,
  ): Promise<{ ok: true } | ProfileErrorResult> {
    await drainPendingTempCleanups(realRoot);
    if (realProfileDir) await drainPendingTempCleanups(realProfileDir);

    const lifecyclePath = getExternalLifecycleLockPath(realRoot, profileId);
    const drainedLifecycle = await drainPendingLifecycleRelease(lifecyclePath);
    if (!drainedLifecycle.ok) {
      return fail('PROFILE_PATH_UNSAFE', `Pending lifecycle lock release failed: ${drainedLifecycle.code}`, profileId);
    }
    if (realProfileDir) {
      const primaryPath = path.join(realProfileDir, PRIMARY_LOCK_FILE);
      const drainedPrimary = await drainPendingPrimaryRelease(primaryPath, (lease) => this.releaseProfileLock(lease));
      if (!drainedPrimary.ok) {
        return fail('PROFILE_PATH_UNSAFE', `Pending profile lock release failed: ${drainedPrimary.code}`, profileId);
      }
    }
    return { ok: true };
  }

  private async acquireDirLock(
    profileId: ProfileId,
    realRoot: string,
    realProfileDir: string,
    sessionId: string | null,
    alreadyHoldingLifecycleLock: boolean,
  ): Promise<{ ok: true; lease: ProfileLockLease } | ProfileErrorResult> {
    const drained = await this.drainPendingForProfile(profileId, realRoot, realProfileDir);
    if (!drained.ok) return drained;

    if (processActiveLocks.has(realProfileDir)) {
      return fail('PROFILE_IN_USE', `Profile "${profileId}" is already locked in this process`, profileId);
    }
    const lockId = crypto.randomUUID();
    const lockPath = path.join(realProfileDir, PRIMARY_LOCK_FILE);
    const record = createLockRecord(lockId, sessionId);
    processActiveLocks.set(realProfileDir, lockId);
    let acquired = false;
    let preserveActiveLockForPendingRelease = false;
    try {
      if (!alreadyHoldingLifecycleLock) {
        const opLockState = await readJsonNoFollow(getExternalLifecycleLockPath(realRoot, profileId), LockRecordSchema);
        if (opLockState.status === 'unsafe') {
          return fail('PROFILE_PATH_UNSAFE', 'Lifecycle lock path is unsafe', profileId);
        }
        if (opLockState.status === 'ok' && !isLockHolderDead(opLockState.data)) {
          return fail('PROFILE_IN_USE', `Profile "${profileId}" lifecycle operation is in progress`, profileId);
        }
      }
      const preStat = await fsp.lstat(lockPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
      let first: 'created' | 'exists' | 'unsafe';
      if (preStat === 'ERR') {
        return fail('PROFILE_PATH_UNSAFE', 'Cannot inspect primary lock path', profileId);
      }
      if (preStat !== null) {
        if (preStat.isSymbolicLink() || !preStat.isFile()) {
          return fail('PROFILE_PATH_UNSAFE', 'Primary lock path is unsafe', profileId);
        }
        const preExisting = await readJsonNoFollow(lockPath, LockRecordSchema);
        if (preExisting.status === 'unsafe') {
          return fail('PROFILE_PATH_UNSAFE', 'Primary lock path is unsafe', profileId);
        }
        if (preExisting.status === 'corrupt' || (preExisting.status === 'ok' && !isLockHolderDead(preExisting.data, lockId))) {
          return fail('PROFILE_IN_USE', `Profile "${profileId}" is in use`, profileId);
        }
        first = preExisting.status === 'ok' ? 'exists' : await writeLockFileExclusive(lockPath, `${JSON.stringify(record)}\n`);
      } else {
        first = await writeLockFileExclusive(lockPath, `${JSON.stringify(record)}\n`);
      }
      if (first === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Primary lock path is unsafe', profileId);
      if (first === 'exists') {
        const existing = await readJsonNoFollow(lockPath, LockRecordSchema);
        if (existing.status !== 'ok' || !isLockHolderDead(existing.data, lockId)) {
          return fail(existing.status === 'unsafe' ? 'PROFILE_PATH_UNSAFE' : 'PROFILE_IN_USE', `Profile "${profileId}" is in use`, profileId);
        }
        const stalePrimaryLockId = existing.data.lockId;
        let lifecycle: ExternalLifecycleLockHandle | null = null;
        if (!alreadyHoldingLifecycleLock) {
          const opLock = await acquireExternalLifecycleLock(realRoot, profileId, fail);
          if (!opLock.ok) return opLock;
          lifecycle = opLock.handle;
        }
        let lifecycleReleaseErr: unknown = null;
        try {
          const recheckPrimary = await readJsonNoFollow(lockPath, LockRecordSchema);
          if (recheckPrimary.status === 'unsafe') return fail('PROFILE_PATH_UNSAFE', 'Primary lock became unsafe', profileId);
          if (recheckPrimary.status !== 'ok' || recheckPrimary.data.lockId !== stalePrimaryLockId) {
            return fail('PROFILE_IN_USE', `Profile "${profileId}" lock changed concurrently`, profileId);
          }
          const reclaimed = await reclaimPrimaryLock(profileId, realProfileDir, lockPath, stalePrimaryLockId, record, lockId, fail);
          if (!reclaimed.ok) return reclaimed;
        } finally {
          if (lifecycle) {
            try {
              await releaseExternalLifecycleLock(lifecycle);
            } catch (err) {
              lifecycleReleaseErr = err;
            }
          }
        }
        if (lifecycleReleaseErr !== null) {
          // Primary lock was already acquired; release P cleanly (or record pending) and surface lifecycle I/O error.
          const tentativeLease: ProfileLockLease = { profileId, realProfileDir, lockPath, lockId, sessionId };
          try {
            await this.releaseProfileLock(tentativeLease);
          } catch {
            recordPendingPrimaryRelease(tentativeLease);
            preserveActiveLockForPendingRelease = true;
          }
          return fail('PROFILE_PATH_UNSAFE', `Failed to release lifecycle lock: ${errCode(lifecycleReleaseErr) ?? 'error'}`, profileId);
        }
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
      if (!acquired && !preserveActiveLockForPendingRelease && processActiveLocks.get(realProfileDir) === lockId) {
        processActiveLocks.delete(realProfileDir);
      }
    }
  }

  async createProfile(input: CreateProfileInput): Promise<CreateProfileResult> {
    const parsed = parseProfileId(input.profileId);
    if (!parsed.ok) return parsed;
    const root = await this.ensureSafeRoot();
    if (!root.ok) return root;
    const drained = await this.drainPendingForProfile(parsed.profileId, root.realRoot);
    if (!drained.ok) return drained;

    const dirPath = path.join(root.realRoot, parsed.profileId);
    const preStat = await fsp.lstat(dirPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
    if (preStat === 'ERR') return fail('PROFILE_PATH_UNSAFE', `Cannot inspect "${parsed.profileId}"`, parsed.profileId);
    if (preStat !== null) return await classifyExistingProfilePath(root.realRoot, parsed.profileId, dirPath);

    const stagingPath = path.join(root.realRoot, `.creating-${parsed.profileId}-${crypto.randomBytes(12).toString('hex')}`);
    let stagingCreated = false;
    let published = false;
    let lifecycle: ExternalLifecycleLockHandle | null = null;
    try {
      await fsp.mkdir(stagingPath, { mode: 0o700 });
      stagingCreated = true;
      await fsp.chmod(stagingPath, 0o700);
      const stagedUserData = path.join(stagingPath, 'user-data');
      await fsp.mkdir(stagedUserData, { mode: 0o700 });
      await fsp.chmod(stagedUserData, 0o700);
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
      const written = await writeMetaAtomic(stagingPath, meta);
      if (!written.ok) return written;

      const opLock = await acquireExternalLifecycleLock(root.realRoot, parsed.profileId, fail);
      if (!opLock.ok) return opLock;
      lifecycle = opLock.handle;

      const beforePublish = await fsp.lstat(dirPath).catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
      if (beforePublish === 'ERR') return fail('PROFILE_PATH_UNSAFE', `Cannot inspect "${parsed.profileId}"`, parsed.profileId);
      if (beforePublish !== null) return await classifyExistingProfilePath(root.realRoot, parsed.profileId, dirPath);

      await fsp.rename(stagingPath, dirPath);
      published = true;

      const profileDir = await inspectSafeChildDir(root.realRoot, parsed.profileId, 'PROFILE_PATH_UNSAFE', parsed.profileId);
      if (!profileDir.ok) return profileDir;
      const userDataDir = await inspectSafeChildDir(profileDir.realDir, 'user-data', 'PROFILE_PATH_UNSAFE', parsed.profileId);
      if (!userDataDir.ok) return userDataDir;
      return { ok: true, action: 'createProfile', profile: meta, profileDir: profileDir.realDir, userDataDir: userDataDir.realDir };
    } catch (error) {
      const code = errCode(error);
      if (!published && (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EISDIR')) {
        return await classifyExistingProfilePath(root.realRoot, parsed.profileId, dirPath);
      }
      return fail('PROFILE_PATH_UNSAFE', `Failed to initialize profile "${parsed.profileId}": ${code ?? 'error'}`, parsed.profileId);
    } finally {
      if (lifecycle) {
        await releaseExternalLifecycleLock(lifecycle).catch(() => undefined);
      }
      if (stagingCreated && !published) {
        await fsp.rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async listProfiles(input?: ListProfilesInput): Promise<ListProfilesResult> {
    const root = await this.resolveRoot(false);
    if (!root.ok) return root;
    if (!root.realRoot) return { ok: true, action: 'listProfiles', profileRootDir: this.profileRootDir, profiles: [] };
    const profiles: ProfileMetadata[] = [];
    for (const entry of await fsp.readdir(root.realRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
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

  async acquireProfileLock(profileId: string, sessionId?: string): Promise<AcquireProfileLockResult> {
    const parsed = parseProfileId(profileId);
    if (!parsed.ok) return parsed;
    const verified = await this.verifyLiveUserDataDir(parsed.profileId);
    if (!verified.ok) return verified;
    const locked = await this.acquireDirLock(parsed.profileId, verified.realRoot, verified.realProfileDir, sessionId ?? null, false);
    if (!locked.ok) return locked;
    let completed = false;
    let outcome: AcquireProfileLockResult;
    try {
      const recheck = await this.verifyLiveUserDataDir(parsed.profileId);
      if (!recheck.ok) {
        outcome = recheck;
      } else {
        const singletonState = await inspectChromiumSingletonLock(recheck.realUserDataDir);
        if (singletonState === 'live') {
          outcome = fail('PROFILE_IN_USE', `Profile "${profileId}" has a live Chromium SingletonLock`, profileId);
        } else {
          if (singletonState === 'stale') {
            await cleanupStaleChromiumSingletonLock(recheck.realUserDataDir);
          }
          const metaRes = await readMetaNoFollow(recheck.realProfileDir, parsed.profileId);
          if (metaRes.status !== 'ok') {
            outcome = fail(
              metaRes.status === 'missing' ? 'PROFILE_NOT_FOUND' : 'PROFILE_PATH_UNSAFE',
              `Profile "${profileId}" metadata is ${metaRes.status}`,
              profileId,
            );
          } else {
            await sweepDeadOrphanLockHelpers(recheck.realProfileDir, recheck.realRoot, parsed.profileId, locked.lease.lockId);
            completed = true;
            outcome = {
              ok: true,
              lease: locked.lease,
              realProfileDir: recheck.realProfileDir,
              realUserDataDir: recheck.realUserDataDir,
              meta: metaRes.meta,
            };
          }
        }
      }
    } catch (error) {
      outcome = fail('PROFILE_PATH_UNSAFE', `Profile lock verification failed: ${errCode(error) ?? 'error'}`, profileId);
    }

    if (!completed) {
      try {
        await this.releaseProfileLock(locked.lease);
      } catch (releaseErr) {
        recordPendingPrimaryRelease(locked.lease);
        return fail(
          'PROFILE_PATH_UNSAFE',
          `Failed to release lock during acquire abort (${errCode(releaseErr) ?? 'error'}): queued for retry`,
          profileId,
        );
      }
    }
    return outcome;
  }

  releaseProfileLock(lease: ProfileLockLease): Promise<void> {
    const releaseKey = leaseReleaseKey(lease.lockPath, lease.lockId);
    const inFlight = inFlightLeaseReleases.get(releaseKey);
    if (inFlight) return inFlight;
    if (processActiveLocks.get(lease.realProfileDir) !== lease.lockId) {
      clearPendingPrimaryRelease(lease.lockPath, lease.lockId);
      return Promise.resolve();
    }

    const releasePromise = (async () => {
      let completed = false;
      try {
        await Promise.resolve();
        for (;;) {
          const pendingTouches = inFlightLeaseTouches.get(releaseKey);
          if (!pendingTouches || pendingTouches.size === 0) break;
          await Promise.allSettled([...pendingTouches]);
        }
        await unlinkOwnedLockFile(lease.lockPath, lease.lockId);
        completed = true;
      } finally {
        if (completed) {
          if (processActiveLocks.get(lease.realProfileDir) === lease.lockId) {
            processActiveLocks.delete(lease.realProfileDir);
          }
          clearPendingPrimaryRelease(lease.lockPath, lease.lockId);
        }
        inFlightLeaseReleases.delete(releaseKey);
      }
    })();

    inFlightLeaseReleases.set(releaseKey, releasePromise);
    return releasePromise;
  }

  touchProfileOpened(lease: ProfileLockLease): Promise<{ ok: true; profile: ProfileMetadata } | ProfileErrorResult> {
    const releaseKey = leaseReleaseKey(lease.lockPath, lease.lockId);
    if (!isLeaseActiveForTouch(lease)) {
      return Promise.resolve(fail('PROFILE_IN_USE', `Profile "${lease.profileId}" requires an active lock lease`, lease.profileId));
    }

    let touchSet = inFlightLeaseTouches.get(releaseKey);
    if (!touchSet) {
      touchSet = new Set();
      inFlightLeaseTouches.set(releaseKey, touchSet);
    }

    let touchPromise: Promise<{ ok: true; profile: ProfileMetadata } | ProfileErrorResult> | undefined;
    touchPromise = (async (): Promise<{ ok: true; profile: ProfileMetadata } | ProfileErrorResult> => {
      try {
        await Promise.resolve();
        const verified = await this.verifyLiveUserDataDir(lease.profileId);
        if (!verified.ok) return verified;
        if (verified.realProfileDir !== lease.realProfileDir) {
          return fail('PROFILE_PATH_UNSAFE', 'Profile directory does not match active lease', lease.profileId);
        }
        if (!isLeaseActiveForTouch(lease)) {
          return fail('PROFILE_IN_USE', `Profile "${lease.profileId}" lock lease is releasing or released`, lease.profileId);
        }
        const diskLock = await readJsonNoFollow(lease.lockPath, LockRecordSchema);
        if (diskLock.status === 'unsafe') {
          return fail('PROFILE_PATH_UNSAFE', 'Primary lock file is unsafe', lease.profileId);
        }
        if (
          diskLock.status !== 'ok' ||
          diskLock.data.lockId !== lease.lockId ||
          diskLock.data.pid !== process.pid ||
          diskLock.data.processInstanceId !== getProcessIdentity().id
        ) {
          return fail('PROFILE_IN_USE', `Profile "${lease.profileId}" lock lease is no longer active on disk`, lease.profileId);
        }
        const metaRes = await readMetaNoFollow(verified.realProfileDir, lease.profileId);
        if (metaRes.status !== 'ok') {
          return fail(metaRes.status === 'missing' ? 'PROFILE_NOT_FOUND' : 'PROFILE_PATH_UNSAFE', `Profile "${lease.profileId}" metadata is ${metaRes.status}`, lease.profileId);
        }
        const now = new Date().toISOString();
        const updated: ProfileMetadata = { ...metaRes.meta, updatedAt: now, lastOpenedAt: now };
        const written = await writeMetaAtomic(verified.realProfileDir, updated, () => isLeaseActiveForTouch(lease));
        return written.ok ? { ok: true, profile: updated } : written;
      } finally {
        if (touchPromise) touchSet.delete(touchPromise);
        if (touchSet.size === 0 && inFlightLeaseTouches.get(releaseKey) === touchSet) {
          inFlightLeaseTouches.delete(releaseKey);
        }
      }
    })();

    touchSet.add(touchPromise);
    return touchPromise;
  }

  async deleteProfile(input: DeleteProfileInput): Promise<DeleteProfileResult> {
    const parsed = parseProfileId(input.profileId);
    if (!parsed.ok) return parsed;
    const safeDir = await this.resolveProfileDir(parsed.profileId);
    if (!safeDir.ok) return safeDir;

    const drained = await this.drainPendingForProfile(parsed.profileId, safeDir.realRoot, safeDir.realProfileDir);
    if (!drained.ok) return drained;

    const opLock = await acquireExternalLifecycleLock(safeDir.realRoot, parsed.profileId, fail);
    if (!opLock.ok) return opLock;
    const lifecycle = opLock.handle;

    let locked: { ok: true; lease: ProfileLockLease } | ProfileErrorResult | null = null;
    let renamed = false;
    let tombstoneDir: string | null = null;
    let lifecycleReleased = false;
    let outcome: DeleteProfileResult;

    try {
      const recheckBeforeLock = await this.resolveProfileDir(parsed.profileId);
      if (!recheckBeforeLock.ok) {
        outcome = recheckBeforeLock;
      } else if (recheckBeforeLock.realProfileDir !== safeDir.realProfileDir) {
        outcome = fail('PROFILE_PATH_UNSAFE', 'Profile directory changed before delete lock', parsed.profileId);
      } else {
        locked = await this.acquireDirLock(parsed.profileId, safeDir.realRoot, safeDir.realProfileDir, null, true);
        if (!locked.ok) {
          outcome = locked;
        } else {
          const recheck = await this.resolveProfileDir(parsed.profileId);
          if (!recheck.ok) {
            outcome = recheck;
          } else if (recheck.realProfileDir !== safeDir.realProfileDir) {
            outcome = fail('PROFILE_PATH_UNSAFE', 'Profile directory changed during delete', parsed.profileId);
          } else {
            const userDataStat = await fsp
              .lstat(path.join(safeDir.realProfileDir, 'user-data'))
              .catch((err) => (errCode(err) === 'ENOENT' ? null : ('ERR' as const)));
            if (userDataStat === 'ERR') {
              outcome = fail('PROFILE_PATH_UNSAFE', 'Cannot inspect user-data during delete', parsed.profileId);
            } else {
              let singletonLive = false;
              let userDataErr: ProfileErrorResult | null = null;
              if (userDataStat !== null) {
                const userDataCheck = await inspectSafeChildDir(safeDir.realProfileDir, 'user-data', 'PROFILE_PATH_UNSAFE', parsed.profileId);
                if (!userDataCheck.ok) {
                  userDataErr = userDataCheck;
                } else if ((await inspectChromiumSingletonLock(userDataCheck.realDir)) === 'live') {
                  singletonLive = true;
                }
              }
              if (userDataErr) {
                outcome = userDataErr;
              } else if (singletonLive) {
                outcome = fail('PROFILE_IN_USE', `Profile "${parsed.profileId}" has a live Chromium SingletonLock`, parsed.profileId);
              } else {
                const metaRes = await readMetaNoFollow(safeDir.realProfileDir, parsed.profileId);
                if (metaRes.status === 'unsafe') {
                  outcome = fail('PROFILE_PATH_UNSAFE', 'Refusing to delete profile with symlink meta.json', parsed.profileId);
                } else {
                  const helperFence = await inspectProfileLockHelpers(safeDir.realProfileDir, parsed.profileId, locked.lease.lockId, fail);
                  if (!helperFence.ok) {
                    outcome = helperFence;
                  } else {
                    tombstoneDir = path.join(safeDir.realRoot, `.deleting.${parsed.profileId}.${crypto.randomUUID()}`);
                    await fsp.rename(safeDir.realProfileDir, tombstoneDir);
                    renamed = true;
                    if (processActiveLocks.get(locked.lease.realProfileDir) === locked.lease.lockId) {
                      processActiveLocks.delete(locked.lease.realProfileDir);
                    }
                    clearPendingPrimaryRelease(locked.lease.lockPath, locked.lease.lockId);
                    await releaseExternalLifecycleLock(lifecycle);
                    lifecycleReleased = true;
                    await fsp.rm(tombstoneDir, { recursive: true, force: true });
                    outcome = {
                      ok: true,
                      action: 'deleteProfile',
                      profileId: parsed.profileId,
                      tenantId: metaRes.status === 'ok' ? metaRes.meta.tenantId : null,
                      deleted: true,
                    };
                  }
                }
              }
            }
          }
        }
      }
    } catch (error) {
      outcome = fail('PROFILE_PATH_UNSAFE', `Failed to delete profile "${parsed.profileId}": ${errCode(error) ?? 'error'}`, parsed.profileId);
    }

    let cleanupErr: unknown = null;
    if (!renamed && locked && locked.ok) {
      try {
        await this.releaseProfileLock(locked.lease);
      } catch (releaseErr) {
        recordPendingPrimaryRelease(locked.lease);
        cleanupErr = releaseErr;
      }
    }
    if (!lifecycleReleased) {
      try {
        await releaseExternalLifecycleLock(lifecycle);
      } catch (lcErr) {
        cleanupErr ??= lcErr;
      }
    }
    if (cleanupErr !== null && !renamed) {
      return fail(
        'PROFILE_PATH_UNSAFE',
        `Failed to release lock during delete abort (${errCode(cleanupErr) ?? 'error'}): queued for retry`,
        parsed.profileId,
      );
    }
    return outcome;
  }
}
