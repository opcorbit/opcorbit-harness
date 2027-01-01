/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertDisjointPaths,
  BrowserProfileManager,
  cleanupStaleChromiumSingletonLock,
  CreateProfileInputSchema,
  DeleteProfileInputSchema,
  inspectChromiumSingletonLock,
  OpenWithProfileInputSchema,
  parseProfileId,
  ProfileIdSchema,
  resolveDefaultProfileRootDir,
  type ProfileId,
} from '../src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROFILES_MODULE_URL = pathToFileURL(path.resolve(HERE, '../src/profiles.ts')).href;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function getGuaranteedDeadPid(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const pid = child.pid;
    child.on('error', reject);
    child.on('exit', () => {
      if (typeof pid !== 'number' || pid <= 0) {
        reject(new Error('Failed to capture child PID'));
        return;
      }
      resolve(pid);
    });
  });
}

interface LockRaceWorkerResult {
  ok: boolean;
  code?: string;
  pid: number;
  lockId?: string;
}

async function runConcurrentOsProcessLockRace(
  profileRootDir: string,
  profileId: string,
  workerCount = 2,
): Promise<LockRaceWorkerResult[]> {
  const workerScript = `
    import readline from 'node:readline';
    import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

    const rootDir = process.argv[1];
    const profileId = process.argv[2];
    const sessionId = process.argv[3];
    const manager = new BrowserProfileManager(rootDir);
    const rl = readline.createInterface({ input: process.stdin });

    let lease = null;
    process.stdout.write('READY\\n');

    rl.on('line', async (line) => {
      const cmd = line.trim();
      if (cmd === 'GO') {
        const res = await manager.acquireProfileLock(profileId, sessionId);
        if (res.ok) {
          lease = res.lease;
          process.stdout.write('RESULT:' + JSON.stringify({ ok: true, pid: process.pid, lockId: res.lease.lockId }) + '\\n');
        } else {
          process.stdout.write('RESULT:' + JSON.stringify({ ok: false, code: res.code, pid: process.pid }) + '\\n');
        }
      } else if (cmd === 'RELEASE') {
        if (lease) {
          await manager.releaseProfileLock(lease);
          lease = null;
        }
        rl.close();
        process.exit(0);
      }
    });
  `;

  const children: ChildProcessWithoutNullStreams[] = [];
  const readyPromises: Promise<void>[] = [];
  const resultPromises: Promise<LockRaceWorkerResult>[] = [];
  const exitPromises: Promise<void>[] = [];

  for (let i = 0; i < workerCount; i += 1) {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', workerScript, profileRootDir, profileId, `os-worker-${i}`],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    children.push(child);

    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    readyPromises.push(new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; }));

    let resolveResult!: (value: LockRaceWorkerResult) => void;
    let rejectResult!: (err: Error) => void;
    resultPromises.push(new Promise<LockRaceWorkerResult>((res, rej) => { resolveResult = res; rejectResult = rej; }));

    exitPromises.push(
      new Promise<void>((resolve, reject) => {
        child.on('error', (err) => {
          rejectReady(err);
          rejectResult(err);
          reject(err);
        });
        child.on('exit', (code) => {
          if (code !== 0) {
            const err = new Error(`Worker ${i} exited with code ${code}: ${stderrBuf}`);
            rejectReady(err);
            rejectResult(err);
            reject(err);
          } else {
            resolve();
          }
        });
      }),
    );

    let stdoutBuf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'READY') {
          resolveReady();
        } else if (line.startsWith('RESULT:')) {
          resolveResult(JSON.parse(line.slice('RESULT:'.length)) as LockRaceWorkerResult);
        }
      }
    });
  }

  try {
    await Promise.all(readyPromises);
    for (const child of children) {
      child.stdin.write('GO\n');
    }
    const results = await Promise.all(resultPromises);
    for (const child of children) {
      child.stdin.write('RELEASE\n');
    }
    await Promise.all(exitPromises);
    return results;
  } finally {
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  }
}

describe('BrowserProfileManager — isolated persistent profile store & atomic locks (PR-3a-1)', () => {
  it('NEG-P1: rejects traversal, uppercase, reserved, NUL, and malformed profile IDs with zero external writes', async () => {
    const baseDir = makeTempDir('opcorbit-prof-neg-p1-');
    const rootDir = path.join(baseDir, 'browser-ops-profiles');
    const manager = new BrowserProfileManager(rootDir);

    const invalidIds = [
      '../escape',
      'a/b',
      'a\\b',
      '..',
      '.hidden',
      'UPPER',
      'con',
      'prn',
      'aux',
      'nul',
      'com1',
      'com9',
      'lpt1',
      'lpt9',
      'id\0x',
      '',
      '-leading',
      '_leading',
      'a'.repeat(65),
    ];

    const entriesBefore = fs.readdirSync(baseDir).sort();

    for (const rawId of invalidIds) {
      expect(ProfileIdSchema.safeParse(rawId).success, `ProfileIdSchema should reject ${JSON.stringify(rawId)}`).toBe(false);
      expect(CreateProfileInputSchema.safeParse({ profileId: rawId }).success).toBe(false);
      expect(DeleteProfileInputSchema.safeParse({ profileId: rawId }).success).toBe(false);
      expect(OpenWithProfileInputSchema.safeParse({ sessionId: 'sess-1', profileId: rawId }).success).toBe(false);

      const parsed = parseProfileId(rawId);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe('PROFILE_INVALID_ID');

      const created = await manager.createProfile({ profileId: rawId });
      expect(created.ok).toBe(false);
      if (!created.ok) expect(created.code).toBe('PROFILE_INVALID_ID');

      const acquired = await manager.acquireProfileLock(rawId, 'sess-1');
      expect(acquired.ok).toBe(false);
      if (!acquired.ok) expect(acquired.code).toBe('PROFILE_INVALID_ID');

      const deleted = await manager.deleteProfile({ profileId: rawId });
      expect(deleted.ok).toBe(false);
      if (!deleted.ok) expect(deleted.code).toBe('PROFILE_INVALID_ID');
    }

    expect(fs.readdirSync(baseDir).sort()).toEqual(entriesBefore);
    expect(fs.existsSync(rootDir)).toBe(false);
  });

  it('NEG-P2: enforces lstat-first symlink fences, launch TOCTOU recheck, zero leftover lock on delete, and Chromium SingletonLock rules', async () => {
    const baseDir = makeTempDir('opcorbit-prof-neg-p2-');

    // (1) Symlink as profileRootDir: rejected immediately WITHOUT chmod-ing external target (0o755 preserved)
    const externalTarget = path.join(baseDir, 'external-target');
    fs.mkdirSync(externalTarget, { mode: 0o755 });
    fs.chmodSync(externalTarget, 0o755);
    const sentinelFile = path.join(externalTarget, 'sentinel.txt');
    fs.writeFileSync(sentinelFile, 'do-not-touch', 'utf8');

    const rootSymlink = path.join(baseDir, 'root-symlink');
    fs.symlinkSync(externalTarget, rootSymlink);
    const symlinkRootMgr = new BrowserProfileManager(rootSymlink);

    const createOnSymlinkRoot = await symlinkRootMgr.createProfile({ profileId: 'tenant-a' });
    expect(createOnSymlinkRoot.ok).toBe(false);
    if (!createOnSymlinkRoot.ok) expect(createOnSymlinkRoot.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.statSync(externalTarget).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(externalTarget)).toEqual(['sentinel.txt']);

    const listOnSymlinkRoot = await symlinkRootMgr.listProfiles();
    expect(listOnSymlinkRoot.ok).toBe(false);
    if (!listOnSymlinkRoot.ok) expect(listOnSymlinkRoot.code).toBe('PROFILE_PATH_UNSAFE');

    // (2) Pre-planted symlink inside real profileRootDir: skipped by listProfiles and rejected by acquire/delete
    const rootDir = path.join(baseDir, 'profiles-real');
    const mgr = new BrowserProfileManager(rootDir);
    const createdA = await mgr.createProfile({ profileId: 'tenant-a', tenantId: 't-a' });
    expect(createdA.ok).toBe(true);

    const plantedLink = path.join(rootDir, 'evil-link');
    fs.symlinkSync(externalTarget, plantedLink);

    const listed = await mgr.listProfiles();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.profiles.map((p) => p.profileId)).toEqual(['tenant-a']);
    }

    const createEvil = await mgr.createProfile({ profileId: 'evil-link' });
    expect(createEvil.ok).toBe(false);
    if (!createEvil.ok) expect(createEvil.code).toBe('PROFILE_PATH_UNSAFE');

    const acquireEvil = await mgr.acquireProfileLock('evil-link', 'sess-evil');
    expect(acquireEvil.ok).toBe(false);
    if (!acquireEvil.ok) expect(acquireEvil.code).toBe('PROFILE_PATH_UNSAFE');

    const deleteEvil = await mgr.deleteProfile({ profileId: 'evil-link' });
    expect(deleteEvil.ok).toBe(false);
    if (!deleteEvil.ok) expect(deleteEvil.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.existsSync(sentinelFile)).toBe(true);

    // (3) user-data swapped to symlink: acquire & delete return PROFILE_PATH_UNSAFE and delete leaves 0 .profile.lock
    const createdSwap = await mgr.createProfile({ profileId: 'tenant-swap' });
    expect(createdSwap.ok).toBe(true);
    if (!createdSwap.ok) throw new Error('expected createdSwap');

    fs.rmSync(createdSwap.userDataDir, { recursive: true, force: true });
    fs.symlinkSync(externalTarget, createdSwap.userDataDir);

    const acquireSwapped = await mgr.acquireProfileLock('tenant-swap', 'sess-swap');
    expect(acquireSwapped.ok).toBe(false);
    if (!acquireSwapped.ok) expect(acquireSwapped.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.existsSync(path.join(createdSwap.profileDir, '.profile.lock'))).toBe(false);

    const deleteSwapped = await mgr.deleteProfile({ profileId: 'tenant-swap' });
    expect(deleteSwapped.ok).toBe(false);
    if (!deleteSwapped.ok) expect(deleteSwapped.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.existsSync(path.join(createdSwap.profileDir, '.profile.lock'))).toBe(false);
    expect(fs.existsSync(sentinelFile)).toBe(true);

    // (4) verifyLiveUserDataDir detects check-then-swap TOCTOU
    const createdLive = await mgr.createProfile({ profileId: 'tenant-live' });
    const createdB = await mgr.createProfile({ profileId: 'tenant-b' });
    expect(createdLive.ok && createdB.ok).toBe(true);
    if (!createdLive.ok || !createdB.ok) throw new Error('expected profiles');

    const beforeSwap = await mgr.verifyLiveUserDataDir(createdLive.profile.profileId);
    expect(beforeSwap.ok).toBe(true);

    fs.rmSync(createdLive.userDataDir, { recursive: true, force: true });
    fs.symlinkSync(createdB.userDataDir, createdLive.userDataDir);

    const afterSwap = await mgr.verifyLiveUserDataDir(createdLive.profile.profileId);
    expect(afterSwap.ok).toBe(false);
    if (!afterSwap.ok) expect(afterSwap.code).toBe('PROFILE_PATH_UNSAFE');

    // (5) Chromium dangling SingletonLock / SingletonSocket / SingletonCookie handling
    const createdChrome = await mgr.createProfile({ profileId: 'tenant-chrome' });
    expect(createdChrome.ok).toBe(true);
    if (!createdChrome.ok) throw new Error('expected tenant-chrome');

    const deadPid = await getGuaranteedDeadPid();
    const singletonLock = path.join(createdChrome.userDataDir, 'SingletonLock');
    const singletonSocket = path.join(createdChrome.userDataDir, 'SingletonSocket');
    const singletonCookie = path.join(createdChrome.userDataDir, 'SingletonCookie');

    fs.symlinkSync(`${os.hostname()}-${deadPid}`, singletonLock);
    fs.symlinkSync(path.join(baseDir, 'nonexistent-chromium-sock'), singletonSocket);
    fs.symlinkSync('1234567890123456789', singletonCookie);

    const verifiedWithDangling = await mgr.verifyLiveUserDataDir(createdChrome.profile.profileId);
    expect(verifiedWithDangling.ok).toBe(true);

    const lockDeadSingleton = await mgr.acquireProfileLock('tenant-chrome', 'sess-chrome-1');
    expect(lockDeadSingleton.ok).toBe(true);
    if (lockDeadSingleton.ok) {
      expect(fs.lstatSync(singletonSocket).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(singletonCookie).isSymbolicLink()).toBe(true);
      expect(() => fs.lstatSync(singletonLock)).toThrow();
      await mgr.releaseProfileLock(lockDeadSingleton.lease);
    }

    // Live PID SingletonLock must be preserved, not misclassified as PROFILE_PATH_UNSAFE, and block acquire/delete with PROFILE_IN_USE
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, singletonLock);
    expect(await inspectChromiumSingletonLock(createdChrome.userDataDir)).toBe('live');
    expect((await mgr.verifyLiveUserDataDir(createdChrome.profile.profileId)).ok).toBe(true);
    expect(await cleanupStaleChromiumSingletonLock(createdChrome.userDataDir)).toBe(false);

    const lockLiveSingleton = await mgr.acquireProfileLock('tenant-chrome', 'sess-chrome-2');
    expect(lockLiveSingleton.ok).toBe(false);
    if (!lockLiveSingleton.ok) expect(lockLiveSingleton.code).toBe('PROFILE_IN_USE');
    expect(fs.lstatSync(singletonLock).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(createdChrome.profileDir, '.profile.lock'))).toBe(false);

    const deleteLiveSingleton = await mgr.deleteProfile({ profileId: 'tenant-chrome' });
    expect(deleteLiveSingleton.ok).toBe(false);
    if (!deleteLiveSingleton.ok) expect(deleteLiveSingleton.code).toBe('PROFILE_IN_USE');
    expect(fs.existsSync(createdChrome.userDataDir)).toBe(true);
    expect(fs.lstatSync(singletonLock).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(createdChrome.profileDir, '.profile.lock'))).toBe(false);

    // Different hostname SingletonLock must be preserved by cleanupStaleChromiumSingletonLock
    fs.unlinkSync(singletonLock);
    fs.symlinkSync(`remote-host.invalid-${deadPid}`, singletonLock);
    expect(await inspectChromiumSingletonLock(createdChrome.userDataDir)).toBe('foreign');
    expect(await cleanupStaleChromiumSingletonLock(createdChrome.userDataDir)).toBe(false);
    expect(fs.lstatSync(singletonLock).isSymbolicLink()).toBe(true);

    // (6) Symlink .profile.lock (existing target & dangling) and symlink .profile.lock.reclaim must fail closed as PROFILE_PATH_UNSAFE
    const symlinkLockPath = path.join(createdChrome.profileDir, '.profile.lock');
    fs.symlinkSync(sentinelFile, symlinkLockPath);
    const lockOnSymlinkLock = await mgr.acquireProfileLock('tenant-chrome', 'sess-sym-lock');
    expect(lockOnSymlinkLock.ok).toBe(false);
    if (!lockOnSymlinkLock.ok) expect(lockOnSymlinkLock.code).toBe('PROFILE_PATH_UNSAFE');
    fs.unlinkSync(symlinkLockPath);

    fs.symlinkSync(path.join(baseDir, 'nonexistent-lock-target'), symlinkLockPath);
    const lockOnDanglingLock = await mgr.acquireProfileLock('tenant-chrome', 'sess-dangling-lock');
    expect(lockOnDanglingLock.ok).toBe(false);
    if (!lockOnDanglingLock.ok) expect(lockOnDanglingLock.code).toBe('PROFILE_PATH_UNSAFE');
    fs.unlinkSync(symlinkLockPath);

    const reclaimSymlinkPath = path.join(createdChrome.profileDir, '.profile.lock.reclaim');
    fs.writeFileSync(
      symlinkLockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        sessionId: 'stale-for-reclaim-link',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    fs.symlinkSync(sentinelFile, reclaimSymlinkPath);
    const lockOnReclaimSymlink = await mgr.acquireProfileLock('tenant-chrome', 'sess-reclaim-link');
    expect(lockOnReclaimSymlink.ok).toBe(false);
    if (!lockOnReclaimSymlink.ok) expect(lockOnReclaimSymlink.code).toBe('PROFILE_PATH_UNSAFE');
    fs.unlinkSync(reclaimSymlinkPath);
    fs.unlinkSync(symlinkLockPath);
  });

  it('NEG-P3: enforces exact 0o700 directory and 0o600 metadata/lock permissions with lazy root initialization', async () => {
    const baseDir = makeTempDir('opcorbit-prof-neg-p3-');
    const artifactDir = path.join(baseDir, 'browser-ops');
    const rootDir = resolveDefaultProfileRootDir(artifactDir);
    const mgr = new BrowserProfileManager({ profileRootDir: rootDir, artifactRootDir: artifactDir });

    // Lazy listProfiles does not materialize profileRootDir
    const emptyList = await mgr.listProfiles();
    expect(emptyList.ok).toBe(true);
    if (emptyList.ok) expect(emptyList.profiles).toEqual([]);
    expect(fs.existsSync(rootDir)).toBe(false);

    const created = await mgr.createProfile({
      profileId: 'erp-finance_01',
      label: 'Finance ERP',
      tenantId: 'tenant-fin',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected createProfile success');

    expect(created.profile.schemaVersion).toBe(1);
    expect(created.profile.label).toBe('Finance ERP');
    expect(created.profile.tenantId).toBe('tenant-fin');
    expect(created.profile.lastOpenedAt).toBeNull();

    const duplicate = await mgr.createProfile({ profileId: 'erp-finance_01' });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe('PROFILE_ALREADY_EXISTS');

    const acquired = await mgr.acquireProfileLock('erp-finance_01', 'sess-perm');
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) throw new Error('expected acquireProfileLock success');

    const touched = await mgr.touchProfileOpened(acquired.lease);
    expect(touched.ok).toBe(true);
    if (touched.ok) {
      expect(touched.profile.lastOpenedAt).not.toBeNull();
    }

    expect(fs.statSync(rootDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(created.profileDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(created.userDataDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(created.profileDir, 'meta.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(acquired.lease.lockPath).mode & 0o777).toBe(0o600);

    const filteredMatch = await mgr.listProfiles({ tenantId: 'tenant-fin' });
    expect(filteredMatch.ok && filteredMatch.profiles.length === 1).toBe(true);
    const filteredMiss = await mgr.listProfiles({ tenantId: 'tenant-other' });
    expect(filteredMiss.ok && filteredMiss.profiles.length === 0).toBe(true);

    await mgr.releaseProfileLock(acquired.lease);
  });

  it('NEG-P4: enforces strict path.relative disjointness (allows sibling suffix, blocks equal/nested/case-folded overlaps)', async () => {
    const baseDir = makeTempDir('opcorbit-prof-neg-p4-');
    const artifactDir = path.join(baseDir, 'browser-ops');
    const defaultProfileRoot = resolveDefaultProfileRootDir(artifactDir);
    expect(defaultProfileRoot).toBe(path.join(baseDir, 'browser-ops-profiles'));

    // Sibling prefix must be allowed (no naive startsWith false positive)
    const siblingRes = await assertDisjointPaths(artifactDir, defaultProfileRoot);
    expect(siblingRes.ok).toBe(true);

    // Equal paths rejected
    const equalRes = await assertDisjointPaths(artifactDir, artifactDir);
    expect(equalRes.ok).toBe(false);
    if (!equalRes.ok) expect(equalRes.code).toBe('PROFILE_PATH_UNSAFE');

    // Nested child & reversed ancestor rejected
    const nestedChild = path.join(artifactDir, 'profiles');
    const nestedRes = await assertDisjointPaths(artifactDir, nestedChild);
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) expect(nestedRes.code).toBe('PROFILE_PATH_UNSAFE');

    const reversedRes = await assertDisjointPaths(nestedChild, artifactDir);
    expect(reversedRes.ok).toBe(false);
    if (!reversedRes.ok) expect(reversedRes.code).toBe('PROFILE_PATH_UNSAFE');

    // Case-folded non-existent tail on darwin/win32 (Profiles vs profiles)
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperProfiles = path.join(baseDir, 'shared', 'Profiles');
      const lowerProfiles = path.join(baseDir, 'shared', 'profiles');
      const caseEqual = await assertDisjointPaths(upperProfiles, lowerProfiles);
      expect(caseEqual.ok).toBe(false);
      if (!caseEqual.ok) expect(caseEqual.code).toBe('PROFILE_PATH_UNSAFE');

      const caseNested = await assertDisjointPaths(upperProfiles, path.join(lowerProfiles, 'sub'));
      expect(caseNested.ok).toBe(false);
      if (!caseNested.ok) expect(caseNested.code).toBe('PROFILE_PATH_UNSAFE');
    }

    // Misconfigured BrowserProfileManager rejects overlapping roots before creating anything
    const unsafeMgr = new BrowserProfileManager({
      profileRootDir: nestedChild,
      artifactRootDir: artifactDir,
    });
    const blockedCreate = await unsafeMgr.createProfile({ profileId: 'blocked-tenant' });
    expect(blockedCreate.ok).toBe(false);
    if (!blockedCreate.ok) expect(blockedCreate.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.existsSync(nestedChild)).toBe(false);
  });

  it('NEG-P5: enforces same-process & real multi-OS-process mutual exclusion, stale primary+reclaim self-healing, and safe delete', async () => {
    const baseDir = makeTempDir('opcorbit-prof-neg-p5-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr1 = new BrowserProfileManager(rootDir);
    const mgr2 = new BrowserProfileManager(rootDir);

    const created = await mgr1.createProfile({ profileId: 'tenant-lock', tenantId: 't-lock' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-lock');

    // (1) Same-process concurrent race across two BrowserProfileManager instances
    const [r1, r2] = await Promise.all([
      mgr1.acquireProfileLock('tenant-lock', 'sess-1'),
      mgr2.acquireProfileLock('tenant-lock', 'sess-2'),
    ]);
    const sameProcWinners = [r1, r2].filter((r) => r.ok);
    const sameProcLosers = [r1, r2].filter((r) => !r.ok);
    expect(sameProcWinners).toHaveLength(1);
    expect(sameProcLosers).toHaveLength(1);
    if (sameProcLosers[0] && !sameProcLosers[0].ok) {
      expect(sameProcLosers[0].code).toBe('PROFILE_IN_USE');
    }

    // (5a) deleteProfile while in use fails with PROFILE_IN_USE
    const deleteWhileLocked = await mgr2.deleteProfile({ profileId: 'tenant-lock' });
    expect(deleteWhileLocked.ok).toBe(false);
    if (!deleteWhileLocked.ok) expect(deleteWhileLocked.code).toBe('PROFILE_IN_USE');

    // Idempotent release unlocks cleanly
    const winnerLease = sameProcWinners[0]?.ok ? sameProcWinners[0].lease : null;
    expect(winnerLease).not.toBeNull();
    if (winnerLease) {
      await mgr1.releaseProfileLock(winnerLease);
      await mgr1.releaseProfileLock(winnerLease);
    }
    expect(fs.existsSync(path.join(created.profileDir, '.profile.lock'))).toBe(false);

    // (2) Real multi-OS-process concurrent reclaim on dead-PID stale .profile.lock -> exactly 1 succeeds, 1 PROFILE_IN_USE
    const deadPid1 = await getGuaranteedDeadPid();
    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid1,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        sessionId: 'crashed-sess',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    const racePrimary = await runConcurrentOsProcessLockRace(rootDir, 'tenant-lock', 2);
    expect(racePrimary.filter((r) => r.ok)).toHaveLength(1);
    expect(racePrimary.filter((r) => !r.ok && r.code === 'PROFILE_IN_USE')).toHaveLength(1);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(reclaimPath)).toBe(false);

    // (3) Same PID with different processInstanceId stale lock self-heals
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        processInstanceId: `stale-instance-${crypto.randomUUID()}`,
        lockId: crypto.randomUUID(),
        sessionId: 'restarted-container-sess',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const samePidHealed = await mgr1.acquireProfileLock('tenant-lock', 'sess-healed');
    expect(samePidHealed.ok).toBe(true);
    if (samePidHealed.ok) {
      await mgr1.releaseProfileLock(samePidHealed.lease);
    }

    // Corrupt primary lock fails closed as PROFILE_IN_USE
    fs.writeFileSync(lockPath, '{not-valid-json', { mode: 0o600 });
    const corruptLockRes = await mgr1.acquireProfileLock('tenant-lock', 'sess-corrupt');
    expect(corruptLockRes.ok).toBe(false);
    if (!corruptLockRes.ok) expect(corruptLockRes.code).toBe('PROFILE_IN_USE');
    fs.unlinkSync(lockPath);

    // (4) Pre-populated dead-PID .profile.lock + dead-PID .profile.lock.reclaim (simulated SIGKILL mid-reclaim)
    const deadPid2 = await getGuaranteedDeadPid();
    const deadPid3 = await getGuaranteedDeadPid();
    const plantDualStale = () => {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid2,
          processInstanceId: crypto.randomUUID(),
          lockId: crypto.randomUUID(),
          sessionId: 'sigkill-primary',
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        reclaimPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid3,
          processInstanceId: crypto.randomUUID(),
          lockId: crypto.randomUUID(),
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    // Single process self-heals dual stale lock
    plantDualStale();
    const singleHeal = await mgr1.acquireProfileLock('tenant-lock', 'sess-dual-heal');
    expect(singleHeal.ok).toBe(true);
    if (singleHeal.ok) {
      await mgr1.releaseProfileLock(singleHeal.lease);
    }
    expect(
      fs.readdirSync(created.profileDir).filter((name) => name.startsWith('.profile.lock')),
    ).toEqual([]);

    // Two real OS processes racing against dual stale locks -> exactly 1 succeeds, 1 PROFILE_IN_USE
    plantDualStale();
    const raceDual = await runConcurrentOsProcessLockRace(rootDir, 'tenant-lock', 2);
    expect(raceDual.filter((r) => r.ok)).toHaveLength(1);
    expect(raceDual.filter((r) => !r.ok && r.code === 'PROFILE_IN_USE')).toHaveLength(1);
    expect(
      fs.readdirSync(created.profileDir).filter((name) => name.startsWith('.profile.lock')),
    ).toEqual([]);

    // (5b) deleteProfile succeeds after release
    const deletedOk = await mgr1.deleteProfile({ profileId: 'tenant-lock' });
    expect(deletedOk.ok).toBe(true);
    if (deletedOk.ok) {
      expect(deletedOk.deleted).toBe(true);
      expect(deletedOk.tenantId).toBe('t-lock');
    }
    expect(fs.existsSync(created.profileDir)).toBe(false);

    // (6) Corrupt meta.json and empty shell profile directory can be safely deleted
    const createdCorrupt = await mgr1.createProfile({ profileId: 'tenant-corrupt' });
    expect(createdCorrupt.ok).toBe(true);
    if (!createdCorrupt.ok) throw new Error('expected tenant-corrupt');
    fs.writeFileSync(path.join(createdCorrupt.profileDir, 'meta.json'), '{broken-meta', { mode: 0o600 });

    const deleteCorrupt = await mgr1.deleteProfile({ profileId: 'tenant-corrupt' });
    expect(deleteCorrupt.ok).toBe(true);
    if (deleteCorrupt.ok) {
      expect(deleteCorrupt.tenantId).toBeNull();
      expect(deleteCorrupt.deleted).toBe(true);
    }
    expect(fs.existsSync(createdCorrupt.profileDir)).toBe(false);

    // Empty shell directory (missing meta.json and user-data, non-symlink, unlocked) can also be deleted
    const shellDir = path.join(rootDir, 'empty-shell');
    fs.mkdirSync(shellDir, { mode: 0o700 });
    const deleteShell = await mgr1.deleteProfile({ profileId: 'empty-shell' });
    expect(deleteShell.ok).toBe(true);
    if (deleteShell.ok) {
      expect(deleteShell.tenantId).toBeNull();
      expect(deleteShell.deleted).toBe(true);
    }
    expect(fs.existsSync(shellDir)).toBe(false);
  });

  it('R1-REG-1: cross-process deleteProfile on multi-file user-data vs concurrent OS acquireProfileLock yields 0 ENOTEMPTY and 0 leftovers', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-delrace-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const hammerScript = `
      import readline from 'node:readline';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const manager = new BrowserProfileManager(rootDir);
      const rl = readline.createInterface({ input: process.stdin });

      process.stdout.write('READY\\n');
      rl.on('line', async (line) => {
        if (line.trim() !== 'GO') return;
        const codes = [];
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const res = await manager.acquireProfileLock(profileId, 'hammer-' + attempt);
          if (res.ok) {
            codes.push('OK');
            await manager.releaseProfileLock(res.lease);
          } else {
            codes.push(res.code);
            if (res.code === 'PROFILE_NOT_FOUND') break;
          }
        }
        process.stdout.write('DONE:' + JSON.stringify(codes) + '\\n');
        rl.close();
        process.exit(0);
      });
    `;

    let deletedRounds = 0;
    for (let round = 0; round < 8; round += 1) {
      const profileId = `race-del-${round}`;
      const created = await mgr.createProfile({ profileId });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('expected created profile');

      const cacheDir = path.join(created.userDataDir, 'Default', 'Cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      for (let f = 0; f < 150; f += 1) {
        fs.writeFileSync(path.join(cacheDir, `blob-${f}.dat`), `payload-${f}`, 'utf8');
      }

      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', hammerScript, rootDir, profileId],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

      const readyPromise = new Promise<void>((resolve, reject) => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('READY\n')) {
            child.stdout.off('data', onData);
            resolve();
          }
        };
        child.stdout.on('data', onData);
        child.on('error', reject);
      });

      const donePromise = new Promise<string[]>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          for (const line of buf.split('\n')) {
            if (line.startsWith('DONE:')) {
              resolve(JSON.parse(line.slice('DONE:'.length)) as string[]);
            }
          }
        });
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`hammer child exited ${code}: ${stderr}`));
        });
      });

      await readyPromise;
      const deletePromise = mgr.deleteProfile({ profileId });
      child.stdin.write('GO\n');

      const [delRes, childCodes] = await Promise.all([deletePromise, donePromise]);
      if (delRes.ok) {
        deletedRounds += 1;
        expect(fs.existsSync(created.profileDir)).toBe(false);
        expect(
          fs.readdirSync(rootDir).filter((name) => name.startsWith('.deleting.')),
        ).toEqual([]);
        for (const code of childCodes) {
          expect(['OK', 'PROFILE_IN_USE', 'PROFILE_NOT_FOUND']).toContain(code);
        }
      } else {
        expect(delRes.code).toBe('PROFILE_IN_USE');
        const cleanup = await mgr.deleteProfile({ profileId });
        expect(cleanup.ok).toBe(true);
      }
    }

    expect(deletedRounds).toBeGreaterThan(0);
    expect(fs.readdirSync(rootDir)).toEqual([]);
  });

  it('R1-REG-2: self-heals 3-layer dead crash residue (.profile.lock + .reclaim + .reclaim.<gcHash>) under single, delete, and dual-OS race', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-3layer-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-3layer' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-3layer');

    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');

    const deadPid1 = await getGuaranteedDeadPid();
    const deadPid2 = await getGuaranteedDeadPid();
    const deadPid3 = await getGuaranteedDeadPid();

    const plantTripleStale = () => {
      const reclaimLockId = crypto.randomUUID();
      const gcHash = crypto.createHash('sha256').update(reclaimLockId).digest('hex').slice(0, 16);
      const gcPath = path.join(created.profileDir, `.profile.lock.reclaim.${gcHash}`);

      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid1,
          processInstanceId: crypto.randomUUID(),
          lockId: crypto.randomUUID(),
          sessionId: 'crashed-primary',
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        reclaimPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid2,
          processInstanceId: crypto.randomUUID(),
          lockId: reclaimLockId,
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        gcPath,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid3,
          processInstanceId: crypto.randomUUID(),
          lockId: crypto.randomUUID(),
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    // Single-process acquire recovers cleanly
    plantTripleStale();
    const single = await mgr.acquireProfileLock('tenant-3layer', 'sess-3layer-single');
    expect(single.ok).toBe(true);
    if (single.ok) await mgr.releaseProfileLock(single.lease);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // Dual OS process concurrent race recovers cleanly with exactly 1 winner
    plantTripleStale();
    const race = await runConcurrentOsProcessLockRace(rootDir, 'tenant-3layer', 2);
    expect(race.filter((r) => r.ok)).toHaveLength(1);
    expect(race.filter((r) => !r.ok && r.code === 'PROFILE_IN_USE')).toHaveLength(1);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // deleteProfile also recovers cleanly from 3-layer dead residue
    plantTripleStale();
    const del = await mgr.deleteProfile({ profileId: 'tenant-3layer' });
    expect(del.ok).toBe(true);
    expect(fs.existsSync(created.profileDir)).toBe(false);
  });

  it('R1-REG-3..8: enforces exact-case child match, dangling-parent fail-closed, empty tenantId filter, and lease-bound touchProfileOpened', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-guards-');

    // (R1-REG-3) Case-shadow directory Tenant-A/user-data must never be accepted or deleted as tenant-a
    const caseRoot = path.join(baseDir, 'case-root');
    fs.mkdirSync(path.join(caseRoot, 'Tenant-A', 'user-data'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(caseRoot, 'Tenant-A', 'user-data', 'keep.txt'), 'intact', 'utf8');
    const caseMgr = new BrowserProfileManager(caseRoot);

    const caseListed = await caseMgr.listProfiles();
    expect(caseListed.ok && caseListed.profiles.length === 0).toBe(true);

    const verifiedCase = await caseMgr.verifyLiveUserDataDir('tenant-a' as ProfileId);
    expect(verifiedCase.ok).toBe(false);
    if (!verifiedCase.ok) {
      expect(verifiedCase.code).toBe(
        process.platform === 'darwin' || process.platform === 'win32'
          ? 'PROFILE_PATH_UNSAFE'
          : 'PROFILE_NOT_FOUND',
      );
    }

    const deletedCase = await caseMgr.deleteProfile({ profileId: 'tenant-a' });
    expect(deletedCase.ok).toBe(false);
    expect(fs.existsSync(path.join(caseRoot, 'Tenant-A', 'user-data', 'keep.txt'))).toBe(true);

    // (R1-REG-4) Single-arg BrowserProfileManager with dangling parent symlink returns structured PROFILE_PATH_UNSAFE
    const danglingParent = path.join(baseDir, 'dangling-parent');
    fs.symlinkSync(path.join(baseDir, 'nonexistent-parent-target'), danglingParent);
    const singleArgDanglingMgr = new BrowserProfileManager(path.join(danglingParent, 'profiles'));

    const danglingCreate = await singleArgDanglingMgr.createProfile({ profileId: 'tenant-a' });
    expect(danglingCreate.ok).toBe(false);
    if (!danglingCreate.ok) expect(danglingCreate.code).toBe('PROFILE_PATH_UNSAFE');

    const danglingList = await singleArgDanglingMgr.listProfiles();
    expect(danglingList.ok).toBe(false);
    if (!danglingList.ok) expect(danglingList.code).toBe('PROFILE_PATH_UNSAFE');

    // (R1-REG-6) listProfiles({ tenantId: '' }) must NOT leak non-empty tenant profiles
    const filterRoot = path.join(baseDir, 'filter-root');
    const filterMgr = new BrowserProfileManager(filterRoot);
    expect((await filterMgr.createProfile({ profileId: 'tenant-one', tenantId: 'corp-a' })).ok).toBe(true);
    expect((await filterMgr.createProfile({ profileId: 'tenant-none' })).ok).toBe(true);

    const emptyTenantFilter = await filterMgr.listProfiles({ tenantId: '' });
    expect(emptyTenantFilter.ok).toBe(true);
    if (emptyTenantFilter.ok) expect(emptyTenantFilter.profiles).toEqual([]);

    const allTenants = await filterMgr.listProfiles();
    expect(allTenants.ok && allTenants.profiles.length === 2).toBe(true);

    // (R1-REG-7) touchProfileOpened requires active lock lease; rejected after release
    const locked = await filterMgr.acquireProfileLock('tenant-one', 'sess-touch');
    expect(locked.ok).toBe(true);
    if (!locked.ok) throw new Error('expected lock');

    const touchedWhileHeld = await filterMgr.touchProfileOpened(locked.lease);
    expect(touchedWhileHeld.ok).toBe(true);
    if (touchedWhileHeld.ok) expect(touchedWhileHeld.profile.lastOpenedAt).not.toBeNull();

    await filterMgr.releaseProfileLock(locked.lease);
    const touchedAfterRelease = await filterMgr.touchProfileOpened(locked.lease);
    expect(touchedAfterRelease.ok).toBe(false);
    if (!touchedAfterRelease.ok) expect(touchedAfterRelease.code).toBe('PROFILE_IN_USE');
  });
});
