/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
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

  it('TOCTOU-1: deterministic 3-layer dead residue (P+R+G) dual-OS interleaving race grants strictly 1 lease and leaves 0 lock leftovers', async () => {
    const baseDir = makeTempDir('opcorbit-prof-toctou-3layer-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-3layer-race' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-3layer-race');

    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');
    const deadPid1 = await getGuaranteedDeadPid();
    const deadPid2 = await getGuaranteedDeadPid();
    const deadPid3 = await getGuaranteedDeadPid();
    const reclaimLockId = crypto.randomUUID();
    const gcHash = crypto.createHash('sha256').update(reclaimLockId).digest('hex').slice(0, 16);
    const gcBaseName = `.profile.lock.reclaim.${gcHash}`;
    const gcPath = path.join(created.profileDir, gcBaseName);

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid1,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        sessionId: 'crashed-p',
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

    const workerScript = `
      import fsp from 'node:fs/promises';
      import path from 'node:path';
      import readline from 'node:readline';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const sessionId = process.argv[3];
      const gcBaseName = process.argv[4];
      const pauseTargets = new Set((process.argv[5] || '').split(',').filter(Boolean));
      const rl = readline.createInterface({ input: process.stdin });

      const waiters = new Map();
      const origUnlink = fsp.unlink.bind(fsp);
      fsp.unlink = async (targetPath, ...rest) => {
        const base = path.basename(String(targetPath));
        let tag = null;
        if (base === gcBaseName && pauseTargets.has('UNLINK_G')) tag = 'UNLINK_G';
        else if (base === '.profile.lock.reclaim' && pauseTargets.has('UNLINK_R')) tag = 'UNLINK_R';
        else if (base === '.profile.lock' && pauseTargets.has('UNLINK_P')) tag = 'UNLINK_P';
        if (tag) {
          pauseTargets.delete(tag);
          await new Promise((resolve) => {
            waiters.set(tag, resolve);
            process.stdout.write('BARRIER:' + tag + '\\n');
          });
        }
        return origUnlink(targetPath, ...rest);
      };

      const manager = new BrowserProfileManager(rootDir);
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
        } else if (cmd.startsWith('PROCEED:')) {
          const tag = cmd.slice('PROCEED:'.length);
          const fn = waiters.get(tag);
          if (fn) {
            waiters.delete(tag);
            fn();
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

    interface BarrierWorker {
      child: ChildProcessWithoutNullStreams;
      ready: Promise<void>;
      result: Promise<LockRaceWorkerResult>;
      exit: Promise<void>;
      waitBarrier: (tag: string) => Promise<void>;
      waitBarrierOrResult: () => Promise<{ kind: 'barrier'; tag: string } | { kind: 'result'; result: LockRaceWorkerResult }>;
      send: (cmd: string) => void;
    }

    const spawnBarrierWorker = (sessionId: string, pauseCsv: string): BarrierWorker => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerScript, rootDir, 'tenant-3layer-race', sessionId, gcBaseName, pauseCsv],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });

      let resolveResult!: (val: LockRaceWorkerResult) => void;
      let rejectResult!: (err: Error) => void;
      const result = new Promise<LockRaceWorkerResult>((res, rej) => { resolveResult = res; rejectResult = rej; });

      const seenBarriers = new Set<string>();
      const barrierWaiters = new Map<string, () => void>();
      let anyEventWaiter: ((ev: { kind: 'barrier'; tag: string } | { kind: 'result'; result: LockRaceWorkerResult }) => void) | null = null;
      const queuedEvents: Array<{ kind: 'barrier'; tag: string } | { kind: 'result'; result: LockRaceWorkerResult }> = [];

      const pushEvent = (ev: { kind: 'barrier'; tag: string } | { kind: 'result'; result: LockRaceWorkerResult }) => {
        if (anyEventWaiter) {
          const fn = anyEventWaiter;
          anyEventWaiter = null;
          fn(ev);
        } else {
          queuedEvents.push(ev);
        }
      };

      const exit = new Promise<void>((resolve, reject) => {
        child.on('error', (err) => { rejectReady(err); rejectResult(err); reject(err); });
        child.on('exit', (code) => {
          if (code !== 0) {
            const err = new Error(`Barrier worker ${sessionId} exited ${code}: ${stderr}`);
            rejectReady(err);
            rejectResult(err);
            reject(err);
          } else {
            resolve();
          }
        });
      });

      let stdoutBuf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line === 'READY') {
            resolveReady();
          } else if (line.startsWith('BARRIER:')) {
            const tag = line.slice('BARRIER:'.length);
            seenBarriers.add(tag);
            const fn = barrierWaiters.get(tag);
            if (fn) {
              barrierWaiters.delete(tag);
              fn();
            }
            pushEvent({ kind: 'barrier', tag });
          } else if (line.startsWith('RESULT:')) {
            const parsed = JSON.parse(line.slice('RESULT:'.length)) as LockRaceWorkerResult;
            resolveResult(parsed);
            pushEvent({ kind: 'result', result: parsed });
          }
        }
      });

      return {
        child,
        ready,
        result,
        exit,
        waitBarrier: (tag: string) =>
          seenBarriers.has(tag) ? Promise.resolve() : new Promise<void>((res) => { barrierWaiters.set(tag, res); }),
        waitBarrierOrResult: () => {
          const next = queuedEvents.shift();
          if (next) return Promise.resolve(next);
          return new Promise((res) => { anyEventWaiter = res; });
        },
        send: (cmd: string) => { child.stdin.write(`${cmd}\n`); },
      };
    };

    const workerA = spawnBarrierWorker('worker-a', 'UNLINK_R');
    const workerB = spawnBarrierWorker('worker-b', 'UNLINK_G,UNLINK_R,UNLINK_P');

    try {
      await Promise.all([workerA.ready, workerB.ready]);

      // Start Worker B first:
      // - On unpatched code, B pauses at UNLINK_G (about to unlink G without protection).
      // - On patched code, B NEVER unlinks G before retiring R; it claims G.1 via O_EXCL and pauses at UNLINK_R.
      workerB.send('GO');
      const firstEvB = await workerB.waitBarrierOrResult();
      expect(firstEvB.kind).toBe('barrier');

      if (firstEvB.kind === 'barrier' && firstEvB.tag === 'UNLINK_G') {
        // Unpatched path: let A claim G_A and pause right before UNLINK_R, then let B clobber G_A and pause before UNLINK_P.
        workerA.send('GO');
        await workerA.waitBarrier('UNLINK_R');
        workerB.send('PROCEED:UNLINK_G');
        await workerB.waitBarrier('UNLINK_R');
        workerB.send('PROCEED:UNLINK_R');
        await workerB.waitBarrier('UNLINK_P');
        workerA.send('PROCEED:UNLINK_R');
        await workerA.result;
        workerB.send('PROCEED:UNLINK_P');
      } else if (firstEvB.kind === 'barrier' && firstEvB.tag === 'UNLINK_R') {
        // Patched path: B holds live G.1 while paused at UNLINK_R. Start A; A must observe live G.1 and fail closed!
        workerA.send('GO');
        const resA = await workerA.result;
        expect(resA.ok).toBe(false);
        expect(resA.code).toBe('PROFILE_IN_USE');
        workerB.send('PROCEED:UNLINK_R');
        // After retiring dead R, B cleans up retired dead G before moving on to UNLINK_P.
        await workerB.waitBarrier('UNLINK_G');
        workerB.send('PROCEED:UNLINK_G');
        await workerB.waitBarrier('UNLINK_P');
        workerB.send('PROCEED:UNLINK_P');
      }

      const [resA, resB] = await Promise.all([workerA.result, workerB.result]);
      const results = [resA, resB];
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok && r.code === 'PROFILE_IN_USE');

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      // Before release: disk lockId matches winner and a 3rd OS process gets PROFILE_IN_USE
      const winner = winners[0]!;
      const diskRecord = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { lockId: string; pid: number };
      expect(diskRecord.lockId).toBe(winner.lockId);
      expect(diskRecord.pid).toBe(winner.pid);

      const thirdProc = await runConcurrentOsProcessLockRace(rootDir, 'tenant-3layer-race', 1);
      expect(thirdProc).toHaveLength(1);
      expect(thirdProc[0]?.ok).toBe(false);
      expect(thirdProc[0]?.code).toBe('PROFILE_IN_USE');

      workerA.send('RELEASE');
      workerB.send('RELEASE');
      await Promise.all([workerA.exit, workerB.exit]);

      // After release: zero .profile.lock* leftovers and clean re-acquire
      expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
      const reacquired = await mgr.acquireProfileLock('tenant-3layer-race', 'sess-after-race');
      expect(reacquired.ok).toBe(true);
      if (reacquired.ok) {
        await mgr.releaseProfileLock(reacquired.lease);
      }
      expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
    } finally {
      for (const w of [workerA, workerB]) {
        w.exit.catch(() => undefined);
        w.result.catch(() => undefined);
        w.ready.catch(() => undefined);
        if (w.child.exitCode === null) w.child.kill('SIGKILL');
      }
    }
  });

  it('TOCTOU-2: post-claim generation check aborts late reclaimer without touching winner P/R or leaking G.1', async () => {
    const baseDir = makeTempDir('opcorbit-prof-toctou-late-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-late-reclaim' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-late-reclaim');

    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');
    const deadPid1 = await getGuaranteedDeadPid();
    const deadPid2 = await getGuaranteedDeadPid();
    const deadPid3 = await getGuaranteedDeadPid();
    const reclaimLockId = crypto.randomUUID();
    const gcHash = crypto.createHash('sha256').update(reclaimLockId).digest('hex').slice(0, 16);
    const gcSlot0 = path.join(created.profileDir, `.profile.lock.reclaim.${gcHash}`);

    // Plant dead external lifecycle lock L + L.gc.<hash> alongside dead P + R + G so the late worker
    // pauses right before claiming L.gc.<hash>.1 while winner completes full reclaim across all layers.
    const profileHash = crypto.createHash('sha256').update('tenant-late-reclaim').digest('hex').slice(0, 16);
    const lifecycleLockPath = path.join(rootDir, `.profile-op.${profileHash}.lock`);
    const lifecycleDeadLockId = crypto.randomUUID();
    const lifecycleGcHash = crypto.createHash('sha256').update(lifecycleDeadLockId).digest('hex').slice(0, 16);
    const lifecycleGcSlot0 = `${lifecycleLockPath}.gc.${lifecycleGcHash}`;
    const gcSlot1Name = path.basename(`${lifecycleGcSlot0}.1`);

    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid1,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        sessionId: 'crashed-p',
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
      gcSlot0,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid3,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      lifecycleLockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid2,
        processInstanceId: crypto.randomUUID(),
        lockId: lifecycleDeadLockId,
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      lifecycleGcSlot0,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid3,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    const lateWorkerScript = `
      import fsp from 'node:fs/promises';
      import path from 'node:path';
      import readline from 'node:readline';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const gcSlot1Name = process.argv[3];
      const rl = readline.createInterface({ input: process.stdin });

      let proceedSlot1 = null;
      let paused = false;
      const origLink = fsp.link.bind(fsp);
      fsp.link = async (existingPath, newPath, ...rest) => {
        if (!paused && path.basename(String(newPath)) === gcSlot1Name) {
          paused = true;
          await new Promise((resolve) => {
            proceedSlot1 = resolve;
            process.stdout.write('PAUSED_BEFORE_SLOT1\\n');
          });
        }
        return origLink(existingPath, newPath, ...rest);
      };

      const manager = new BrowserProfileManager(rootDir);
      process.stdout.write('READY\\n');

      rl.on('line', async (line) => {
        const cmd = line.trim();
        if (cmd === 'GO') {
          const res = await manager.acquireProfileLock(profileId, 'late-worker');
          process.stdout.write('RESULT:' + JSON.stringify(res.ok ? { ok: true, lockId: res.lease.lockId } : { ok: false, code: res.code }) + '\\n');
          rl.close();
          process.exit(0);
        } else if (cmd === 'PROCEED' && proceedSlot1) {
          const fn = proceedSlot1;
          proceedSlot1 = null;
          fn();
        }
      });
    `;

    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', lateWorkerScript, rootDir, 'tenant-late-reclaim', gcSlot1Name],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });

    let resolveReady!: () => void;
    let resolvePaused!: () => void;
    let rejectPaused!: (err: Error) => void;
    let resolveResult!: (v: { ok: boolean; code?: string; lockId?: string }) => void;
    const readyP = new Promise<void>((r) => { resolveReady = r; });
    const pausedP = new Promise<void>((r, rej) => { resolvePaused = r; rejectPaused = rej; });
    const resultP = new Promise<{ ok: boolean; code?: string; lockId?: string }>((r) => { resolveResult = r; });
    const exitP = new Promise<void>((resolve, reject) => {
      child.on('exit', (code) => {
        rejectPaused(new Error(`late worker exited (${code}) before reaching PAUSED_BEFORE_SLOT1`));
        if (code === 0) resolve();
        else reject(new Error(`late worker exited ${code}: ${stderr}`));
      });
    });

    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'READY') resolveReady();
        else if (line === 'PAUSED_BEFORE_SLOT1') resolvePaused();
        else if (line.startsWith('RESULT:')) resolveResult(JSON.parse(line.slice('RESULT:'.length)) as { ok: boolean; code?: string; lockId?: string });
      }
    });

    try {
      await readyP;
      child.stdin.write('GO\n');
      await pausedP;

      // While late worker is paused right before claiming G.1, winner finishes full reclaim and holds live P
      const winner = await mgr.acquireProfileLock('tenant-late-reclaim', 'sess-winner');
      expect(winner.ok).toBe(true);
      if (!winner.ok) throw new Error('expected winner');

      // Resume late worker: it creates G.1, re-reads R (gone!), aborts without touching P, cleans up its own G.1
      child.stdin.write('PROCEED\n');
      const lateRes = await resultP;
      await exitP;

      expect(lateRes.ok).toBe(false);
      expect(lateRes.code).toBe('PROFILE_IN_USE');

      // Winner's primary lock is intact and zero reclaim/GC files remain
      const lockFilesWhileHeld = fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'));
      expect(lockFilesWhileHeld).toEqual(['.profile.lock']);
      const diskRecord = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { lockId: string };
      expect(diskRecord.lockId).toBe(winner.lease.lockId);

      await mgr.releaseProfileLock(winner.lease);
      expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('TOCTOU-3: heals chained dead GC slots (G + G.1 -> G.2) and fails closed on depth cap, live/symlink/corrupt GC slots', async () => {
    const baseDir = makeTempDir('opcorbit-prof-toctou-gc-guards-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-gc-guards' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-gc-guards');

    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');
    const deadPid = await getGuaranteedDeadPid();
    const sentinel = path.join(baseDir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'do-not-touch', 'utf8');

    const writeLockFile = (
      target: string,
      pid: number,
      lockId: string = crypto.randomUUID(),
      instanceId: string = crypto.randomUUID(),
    ) => {
      fs.writeFileSync(
        target,
        JSON.stringify({
          schemaVersion: 1,
          pid,
          processInstanceId: instanceId,
          lockId,
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    const cleanLockFiles = () => {
      for (const name of fs.readdirSync(created.profileDir)) {
        if (name.startsWith('.profile.lock')) {
          fs.unlinkSync(path.join(created.profileDir, name));
        }
      }
    };

    // (1) Chained mid-reclaim crash residue: P_dead + R_dead + G_dead + G.1_dead heals cleanly via G.2 with zero leftovers
    const reclaimIdChain = crypto.randomUUID();
    const gcHashChain = crypto.createHash('sha256').update(reclaimIdChain).digest('hex').slice(0, 16);
    writeLockFile(lockPath, deadPid);
    writeLockFile(reclaimPath, deadPid, reclaimIdChain);
    writeLockFile(path.join(created.profileDir, `.profile.lock.reclaim.${gcHashChain}`), deadPid);
    writeLockFile(path.join(created.profileDir, `.profile.lock.reclaim.${gcHashChain}.1`), deadPid);

    const healedChain = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-chain');
    expect(healedChain.ok).toBe(true);
    if (healedChain.ok) await mgr.releaseProfileLock(healedChain.lease);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // (2) Depth-cap Fail-Closed (32 dead slots G..G.31 -> PROFILE_IN_USE, zero disk modification, no G.32)
    const reclaimIdCap = crypto.randomUUID();
    const gcHashCap = crypto.createHash('sha256').update(reclaimIdCap).digest('hex').slice(0, 16);
    writeLockFile(lockPath, deadPid);
    writeLockFile(reclaimPath, deadPid, reclaimIdCap);
    for (let k = 0; k < 32; k += 1) {
      const slotName = k === 0 ? `.profile.lock.reclaim.${gcHashCap}` : `.profile.lock.reclaim.${gcHashCap}.${k}`;
      writeLockFile(path.join(created.profileDir, slotName), deadPid);
    }
    const beforeCapEntries = fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock')).sort();
    const capRes = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-cap');
    expect(capRes.ok).toBe(false);
    if (!capRes.ok) expect(capRes.code).toBe('PROFILE_IN_USE');
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock')).sort()).toEqual(beforeCapEntries);
    cleanLockFiles();

    // (3) Live G fails closed as PROFILE_IN_USE and stays untouched
    const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
    try {
      const livePid = liveHolder.pid!;
      const reclaimIdLiveG = crypto.randomUUID();
      const gcHashLiveG = crypto.createHash('sha256').update(reclaimIdLiveG).digest('hex').slice(0, 16);
      const liveGPath = path.join(created.profileDir, `.profile.lock.reclaim.${gcHashLiveG}`);
      writeLockFile(lockPath, deadPid);
      writeLockFile(reclaimPath, deadPid, reclaimIdLiveG);
      writeLockFile(liveGPath, livePid, 'live-g-lock-id');

      const resLiveG = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-live-g');
      expect(resLiveG.ok).toBe(false);
      if (!resLiveG.ok) expect(resLiveG.code).toBe('PROFILE_IN_USE');
      expect((JSON.parse(fs.readFileSync(liveGPath, 'utf8')) as { lockId: string }).lockId).toBe('live-g-lock-id');
      expect(fs.existsSync(`${liveGPath}.1`)).toBe(false);
      cleanLockFiles();

      // (4) Live R and live P negative controls
      writeLockFile(lockPath, deadPid);
      writeLockFile(reclaimPath, livePid, 'live-r-lock-id');
      const resLiveR = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-live-r');
      expect(resLiveR.ok).toBe(false);
      if (!resLiveR.ok) expect(resLiveR.code).toBe('PROFILE_IN_USE');
      expect((JSON.parse(fs.readFileSync(reclaimPath, 'utf8')) as { lockId: string }).lockId).toBe('live-r-lock-id');
      cleanLockFiles();

      writeLockFile(lockPath, livePid, 'live-p-lock-id');
      const resLiveP = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-live-p');
      expect(resLiveP.ok).toBe(false);
      if (!resLiveP.ok) expect(resLiveP.code).toBe('PROFILE_IN_USE');
      expect((JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { lockId: string }).lockId).toBe('live-p-lock-id');
      cleanLockFiles();
    } finally {
      liveHolder.kill('SIGKILL');
    }

    // (5) Symlink GC slot (slot 0 existing target, slot 0 dangling, slot 1 symlink) -> PROFILE_PATH_UNSAFE, never followed
    const reclaimIdSym = crypto.randomUUID();
    const gcHashSym = crypto.createHash('sha256').update(reclaimIdSym).digest('hex').slice(0, 16);
    const gcSym0 = path.join(created.profileDir, `.profile.lock.reclaim.${gcHashSym}`);
    const gcSym1 = `${gcSym0}.1`;

    writeLockFile(lockPath, deadPid);
    writeLockFile(reclaimPath, deadPid, reclaimIdSym);
    fs.symlinkSync(sentinel, gcSym0);
    const resSym0 = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-sym0');
    expect(resSym0.ok).toBe(false);
    if (!resSym0.ok) expect(resSym0.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('do-not-touch');
    expect(fs.existsSync(gcSym1)).toBe(false);
    fs.unlinkSync(gcSym0);

    fs.symlinkSync(path.join(baseDir, 'nonexistent-gc-target'), gcSym0);
    const resSym0Dangling = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-sym0-dangling');
    expect(resSym0Dangling.ok).toBe(false);
    if (!resSym0Dangling.ok) expect(resSym0Dangling.code).toBe('PROFILE_PATH_UNSAFE');
    fs.unlinkSync(gcSym0);

    writeLockFile(gcSym0, deadPid);
    fs.symlinkSync(sentinel, gcSym1);
    const resSym1 = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-sym1');
    expect(resSym1.ok).toBe(false);
    if (!resSym1.ok) expect(resSym1.code).toBe('PROFILE_PATH_UNSAFE');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('do-not-touch');
    cleanLockFiles();

    // (6) Corrupt GC slot (slot 0 & slot 1) -> PROFILE_IN_USE, untouched, does not advance
    const reclaimIdCorrupt = crypto.randomUUID();
    const gcHashCorrupt = crypto.createHash('sha256').update(reclaimIdCorrupt).digest('hex').slice(0, 16);
    const gcCorrupt0 = path.join(created.profileDir, `.profile.lock.reclaim.${gcHashCorrupt}`);
    const gcCorrupt1 = `${gcCorrupt0}.1`;

    writeLockFile(lockPath, deadPid);
    writeLockFile(reclaimPath, deadPid, reclaimIdCorrupt);
    fs.writeFileSync(gcCorrupt0, '{corrupt-gc-0', { mode: 0o600 });
    const resCorrupt0 = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-corrupt0');
    expect(resCorrupt0.ok).toBe(false);
    if (!resCorrupt0.ok) expect(resCorrupt0.code).toBe('PROFILE_IN_USE');
    expect(fs.readFileSync(gcCorrupt0, 'utf8')).toBe('{corrupt-gc-0');
    expect(fs.existsSync(gcCorrupt1)).toBe(false);

    writeLockFile(gcCorrupt0, deadPid);
    fs.writeFileSync(gcCorrupt1, '{corrupt-gc-1', { mode: 0o600 });
    const resCorrupt1 = await mgr.acquireProfileLock('tenant-gc-guards', 'sess-corrupt1');
    expect(resCorrupt1.ok).toBe(false);
    if (!resCorrupt1.ok) expect(resCorrupt1.code).toBe('PROFILE_IN_USE');
    expect(fs.readFileSync(gcCorrupt1, 'utf8')).toBe('{corrupt-gc-1');
    expect(fs.existsSync(`${gcCorrupt0}.2`)).toBe(false);
    cleanLockFiles();

    // (7) deleteProfile also heals chained dead GC slots (P + R + G + G.1) cleanly
    const reclaimIdDel = crypto.randomUUID();
    const gcHashDel = crypto.createHash('sha256').update(reclaimIdDel).digest('hex').slice(0, 16);
    writeLockFile(lockPath, deadPid);
    writeLockFile(reclaimPath, deadPid, reclaimIdDel);
    writeLockFile(path.join(created.profileDir, `.profile.lock.reclaim.${gcHashDel}`), deadPid);
    writeLockFile(path.join(created.profileDir, `.profile.lock.reclaim.${gcHashDel}.1`), deadPid);
    const delChained = await mgr.deleteProfile({ profileId: 'tenant-gc-guards' });
    expect(delChained.ok).toBe(true);
    expect(fs.existsSync(created.profileDir)).toBe(false);
  });

  it('TOCTOU-4: concurrent same-lease double-release coalesces into a single unlink and never deletes a successor live lock', async () => {
    const baseDir = makeTempDir('opcorbit-prof-toctou-double-rel-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr1 = new BrowserProfileManager(rootDir);
    const mgr2 = new BrowserProfileManager(rootDir);

    const created = await mgr1.createProfile({ profileId: 'tenant-double-release' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-double-release');

    const acquired1 = await mgr1.acquireProfileLock('tenant-double-release', 'sess-1');
    expect(acquired1.ok).toBe(true);
    if (!acquired1.ok) throw new Error('expected acquired1');

    const targetLockPath = acquired1.lease.lockPath;
    const origOpen = fsp.open.bind(fsp);
    const origUnlink = fsp.unlink.bind(fsp);
    const readDonePromises: Array<Promise<void>> = [];
    let openCalls = 0;
    let unlinkCalls = 0;
    let releaseSecondUnlink!: () => void;
    const secondUnlinkGate = new Promise<void>((resolve) => {
      releaseSecondUnlink = resolve;
    });

    fsp.open = ((filePath: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      const isReadLock =
        String(filePath) === targetLockPath &&
        typeof flags === 'number' &&
        (flags & fs.constants.O_CREAT) === 0;
      if (!isReadLock) {
        return origOpen(filePath, flags, mode);
      }
      // Register reader barrier SYNCHRONOUSLY before awaiting origOpen so scheduling order can never race it.
      openCalls += 1;
      let resolveDone!: () => void;
      readDonePromises.push(new Promise<void>((res) => { resolveDone = res; }));
      return origOpen(filePath, flags, mode).then(
        (handle) => {
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            try {
              return await origClose();
            } finally {
              resolveDone();
            }
          };
          return handle;
        },
        (err) => {
          resolveDone();
          throw err;
        },
      );
    }) as typeof fsp.open;

    fsp.unlink = (async (filePath: fs.PathLike) => {
      if (String(filePath) === targetLockPath) {
        unlinkCalls += 1;
        const myCall = unlinkCalls;
        if (myCall === 1) {
          await Promise.all(readDonePromises);
          return origUnlink(filePath);
        }
        await secondUnlinkGate;
        return origUnlink(filePath);
      }
      return origUnlink(filePath);
    }) as typeof fsp.unlink;

    try {
      // Trigger two concurrent releases for the exact same lease across two manager instances
      const rel1 = mgr1.releaseProfileLock(acquired1.lease);
      const rel2 = mgr2.releaseProfileLock(acquired1.lease);
      expect(rel1).toBe(rel2);

      await rel1;

      // Successor acquires a fresh live lock immediately after first release finishes
      const acquired2 = await mgr2.acquireProfileLock('tenant-double-release', 'sess-2');
      expect(acquired2.ok).toBe(true);
      if (!acquired2.ok) throw new Error('expected acquired2');

      // Allow any delayed duplicate unlink (on unpatched code) to execute now
      releaseSecondUnlink();
      await rel2;

      // Successor's live lock MUST remain intact on disk with exact lockId
      expect(fs.existsSync(targetLockPath)).toBe(true);
      expect(openCalls).toBe(1);
      expect(unlinkCalls).toBe(1);
      const diskAfter = JSON.parse(fs.readFileSync(targetLockPath, 'utf8')) as { lockId: string };
      expect(diskAfter.lockId).toBe(acquired2.lease.lockId);

      // A 3rd OS process must still be rejected with PROFILE_IN_USE
      const thirdProc = await runConcurrentOsProcessLockRace(rootDir, 'tenant-double-release', 1);
      expect(thirdProc).toHaveLength(1);
      expect(thirdProc[0]?.ok).toBe(false);
      expect(thirdProc[0]?.code).toBe('PROFILE_IN_USE');

      // Delayed post-release call for stale lease1 must be a no-op and never touch lease2
      await mgr1.releaseProfileLock(acquired1.lease);
      expect(openCalls).toBe(1);
      expect(unlinkCalls).toBe(1);
      expect(fs.existsSync(targetLockPath)).toBe(true);
      expect((JSON.parse(fs.readFileSync(targetLockPath, 'utf8')) as { lockId: string }).lockId).toBe(acquired2.lease.lockId);

      // Clean release of lease2 leaves 0 leftovers
      fsp.open = origOpen;
      fsp.unlink = origUnlink;
      await mgr2.releaseProfileLock(acquired2.lease);
      expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
    } finally {
      releaseSecondUnlink();
      fsp.open = origOpen;
      fsp.unlink = origUnlink;
    }
  });

  it('R1-01: releaseProfileLock rejects on EACCES (chmod 0500), keeps lease retryable, and cleans up cleanly after chmod 0700', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-01-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr1 = new BrowserProfileManager(rootDir);
    const mgr2 = new BrowserProfileManager(rootDir);

    const created = await mgr1.createProfile({ profileId: 'tenant-eacces-rel' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const acquired = await mgr1.acquireProfileLock('tenant-eacces-rel', 'sess-eacces');
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) throw new Error('expected acquired');

    fs.chmodSync(created.profileDir, 0o500);
    try {
      const rel1 = mgr1.releaseProfileLock(acquired.lease);
      const rel2 = mgr2.releaseProfileLock(acquired.lease);
      expect(rel1).toBe(rel2);

      const [r1, r2] = await Promise.allSettled([rel1, rel2]);
      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('rejected');
      expect(fs.existsSync(acquired.lease.lockPath)).toBe(true);

      // Same process and child OS process must still see the profile as in use
      const blockedSameProc = await mgr2.acquireProfileLock('tenant-eacces-rel', 'sess-blocked');
      expect(blockedSameProc.ok).toBe(false);
      if (!blockedSameProc.ok) expect(blockedSameProc.code).toBe('PROFILE_IN_USE');
    } finally {
      fs.chmodSync(created.profileDir, 0o700);
    }

    // Retry release after restoring permissions must unlink .profile.lock and free the profile
    await mgr1.releaseProfileLock(acquired.lease);
    expect(fs.existsSync(acquired.lease.lockPath)).toBe(false);

    // Subsequent same-process and child OS process acquires both succeed cleanly
    const reacquired = await mgr2.acquireProfileLock('tenant-eacces-rel', 'sess-after-retry');
    expect(reacquired.ok).toBe(true);
    if (reacquired.ok) await mgr2.releaseProfileLock(reacquired.lease);

    const childAcquire = await runConcurrentOsProcessLockRace(rootDir, 'tenant-eacces-rel', 1);
    expect(childAcquire).toHaveLength(1);
    expect(childAcquire[0]?.ok).toBe(true);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
  });

  it('R1-02: atomic temp + fsync + link publish prevents 0-byte P/R/G crash wedges and sweeps dead .profile.lock.tmp.*', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-02-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-atomic-link' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    // Simulate interruption right before link() publishes .profile.lock -> zero 0-byte .profile.lock left on disk
    // Sample-only inside the interceptor (R2-05): run all expect() assertions outside production try/catch.
    const origLink = fsp.link.bind(fsp);
    let intercepted = false;
    let sampledStagedRaw: string | null = null;
    let sampledStagedMode: number | null = null;
    let sampledTargetExistedBeforeLink: boolean | null = null;
    fsp.link = (async (existingPath: fs.PathLike, newPath: fs.PathLike) => {
      if (!intercepted && path.basename(String(newPath)) === '.profile.lock') {
        intercepted = true;
        sampledStagedRaw = fs.readFileSync(String(existingPath), 'utf8');
        sampledStagedMode = fs.statSync(String(existingPath)).mode & 0o777;
        sampledTargetExistedBeforeLink = fs.existsSync(String(newPath));
        const err = new Error('Simulated crash before link') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return origLink(existingPath, newPath);
    }) as typeof fsp.link;

    try {
      const failed = await mgr.acquireProfileLock('tenant-atomic-link', 'sess-crash');
      expect(failed.ok).toBe(false);
      expect(intercepted).toBe(true);
      expect(sampledStagedRaw).not.toBeNull();
      expect((sampledStagedRaw ?? '').length).toBeGreaterThan(20);
      expect(sampledStagedMode).toBe(0o600);
      expect(sampledTargetExistedBeforeLink).toBe(false);
      expect(fs.existsSync(path.join(created.profileDir, '.profile.lock'))).toBe(false);
      expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
    } finally {
      fsp.link = origLink;
    }

    // Even if SIGKILL left a 0-byte .profile.lock.tmp.<deadPid>.<hex> behind, acquire and delete still succeed cleanly
    const deadPid = await getGuaranteedDeadPid();
    const deadTmp = path.join(created.profileDir, `.profile.lock.tmp.${deadPid}.deadbeef01`);
    fs.writeFileSync(deadTmp, '', { mode: 0o600 });

    const recovered = await mgr.acquireProfileLock('tenant-atomic-link', 'sess-ok');
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(fs.statSync(recovered.lease.lockPath).mode & 0o777).toBe(0o600);
      await mgr.releaseProfileLock(recovered.lease);
    }
    expect(fs.existsSync(deadTmp)).toBe(false);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // deleteProfile also succeeds when dead 0-byte temp file is present
    fs.writeFileSync(deadTmp, '', { mode: 0o600 });
    const deleted = await mgr.deleteProfile({ profileId: 'tenant-atomic-link' });
    expect(deleted.ok).toBe(true);
    expect(fs.existsSync(created.profileDir)).toBe(false);
  });

  it('R1-03: deleteProfile live-helper fence rejects delete while live reclaim/GC/temp helper is active, preventing cross-inode dual-winner', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-03-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-del-fence' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const lockPath = path.join(created.profileDir, '.profile.lock');
    const deadPid = await getGuaranteedDeadPid();
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid,
        processInstanceId: crypto.randomUUID(),
        lockId: crypto.randomUUID(),
        sessionId: 'stale-p',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    // Child OS Process A reclaims P_dead, unlinks P_dead while holding live R_A, and pauses right BEFORE link(tmp, P_A)
    const reclaimWorkerScript = `
      import fsp from 'node:fs/promises';
      import path from 'node:path';
      import readline from 'node:readline';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const rl = readline.createInterface({ input: process.stdin });

      let unlinkedP = false;
      let pausedLink = false;
      let resumeLink = null;
      const origUnlink = fsp.unlink.bind(fsp);
      const origLink = fsp.link.bind(fsp);

      fsp.unlink = async (targetPath, ...rest) => {
        const res = await origUnlink(targetPath, ...rest);
        if (path.basename(String(targetPath)) === '.profile.lock') unlinkedP = true;
        return res;
      };
      fsp.link = async (existingPath, newPath, ...rest) => {
        if (unlinkedP && !pausedLink && path.basename(String(newPath)) === '.profile.lock') {
          pausedLink = true;
          await new Promise((resolve) => {
            resumeLink = resolve;
            process.stdout.write('PAUSED_AFTER_UNLINK_P\\n');
          });
        }
        return origLink(existingPath, newPath, ...rest);
      };

      const manager = new BrowserProfileManager(rootDir);
      let lease = null;
      process.stdout.write('READY\\n');

      rl.on('line', async (line) => {
        const cmd = line.trim();
        if (cmd === 'GO') {
          const res = await manager.acquireProfileLock(profileId, 'reclaimer-a');
          if (res.ok) lease = res.lease;
          process.stdout.write('RESULT:' + JSON.stringify(res.ok ? { ok: true, lockId: res.lease.lockId } : { ok: false, code: res.code }) + '\\n');
        } else if (cmd === 'RESUME' && resumeLink) {
          const fn = resumeLink;
          resumeLink = null;
          fn();
        } else if (cmd === 'RELEASE') {
          if (lease) await manager.releaseProfileLock(lease);
          rl.close();
          process.exit(0);
        }
      });
    `;

    const childA = spawn(
      process.execPath,
      ['--input-type=module', '-e', reclaimWorkerScript, rootDir, 'tenant-del-fence'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderrA = '';
    childA.stderr.on('data', (c: Buffer) => { stderrA += c.toString('utf8'); });

    let resolveReady!: () => void;
    let resolvePaused!: () => void;
    let rejectPaused!: (e: Error) => void;
    let resolveResA!: (v: { ok: boolean; code?: string; lockId?: string }) => void;
    const readyA = new Promise<void>((r) => { resolveReady = r; });
    const pausedA = new Promise<void>((r, rej) => { resolvePaused = r; rejectPaused = rej; });
    const resAP = new Promise<{ ok: boolean; code?: string; lockId?: string }>((r) => { resolveResA = r; });
    const exitA = new Promise<void>((resolve, reject) => {
      childA.on('exit', (code) => {
        rejectPaused(new Error(`childA exited (${code}) before PAUSED_AFTER_UNLINK_P: ${stderrA}`));
        if (code === 0) resolve();
        else reject(new Error(`childA exited ${code}: ${stderrA}`));
      });
    });

    let buf = '';
    childA.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'READY') resolveReady();
        else if (line === 'PAUSED_AFTER_UNLINK_P') resolvePaused();
        else if (line.startsWith('RESULT:')) resolveResA(JSON.parse(line.slice('RESULT:'.length)) as { ok: boolean; code?: string; lockId?: string });
      }
    });

    try {
      await readyA;
      childA.stdin.write('GO\n');
      await pausedA;

      // While Process A holds live R_A (and P_dead was just unlinked), Process B calls deleteProfile:
      // deleteProfile MUST fail closed with PROFILE_IN_USE (seeing live R_A), release P_B, and leave profileDir intact!
      const delWhileReclaiming = await mgr.deleteProfile({ profileId: 'tenant-del-fence' });
      expect(delWhileReclaiming.ok).toBe(false);
      if (!delWhileReclaiming.ok) expect(delWhileReclaiming.code).toBe('PROFILE_IN_USE');
      expect(fs.existsSync(created.profileDir)).toBe(true);

      // Resume Process A -> acquires live P_A cleanly, 0 dual-winner
      childA.stdin.write('RESUME\n');
      const resA = await resAP;
      expect(resA.ok).toBe(true);
      childA.stdin.write('RELEASE\n');
      await exitA;

      // Also verify deleteProfile fence blocks live G.k and live .profile.lock.tmp.<livePid>.* helpers
      const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
      try {
        const livePid = liveHolder.pid!;
        const liveGcPath = path.join(created.profileDir, '.profile.lock.reclaim.0123456789abcdef.1');
        fs.writeFileSync(
          liveGcPath,
          JSON.stringify({
            schemaVersion: 1,
            pid: livePid,
            processInstanceId: crypto.randomUUID(),
            lockId: crypto.randomUUID(),
            acquiredAt: new Date().toISOString(),
          }),
          { mode: 0o600 },
        );
        const delLiveGc = await mgr.deleteProfile({ profileId: 'tenant-del-fence' });
        expect(delLiveGc.ok).toBe(false);
        if (!delLiveGc.ok) expect(delLiveGc.code).toBe('PROFILE_IN_USE');
        expect(fs.existsSync(lockPath)).toBe(false);
        fs.unlinkSync(liveGcPath);

        const liveTmpPath = path.join(created.profileDir, `.profile.lock.tmp.${livePid}.abcdef01`);
        fs.writeFileSync(liveTmpPath, '', { mode: 0o600 });
        const delLiveTmp = await mgr.deleteProfile({ profileId: 'tenant-del-fence' });
        expect(delLiveTmp.ok).toBe(false);
        if (!delLiveTmp.ok) expect(delLiveTmp.code).toBe('PROFILE_IN_USE');
        expect(fs.existsSync(lockPath)).toBe(false);
        fs.unlinkSync(liveTmpPath);
      } finally {
        liveHolder.kill('SIGKILL');
      }

      // Once helpers are gone, deleteProfile succeeds cleanly
      const delOk = await mgr.deleteProfile({ profileId: 'tenant-del-fence' });
      expect(delOk.ok).toBe(true);
      expect(fs.existsSync(created.profileDir)).toBe(false);
    } finally {
      exitA.catch(() => undefined);
      if (childA.exitCode === null) childA.kill('SIGKILL');
    }
  });

  it('R1-04: createProfile stages in hidden sibling dir and never deletes a concurrently created live profile on rollback', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-04-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr1 = new BrowserProfileManager(rootDir);
    const mgr2 = new BrowserProfileManager(rootDir);

    const origRename = fsp.rename.bind(fsp);
    let pausedFirst = false;
    let resolvePaused!: () => void;
    let resumeFirst!: () => void;
    const pausedP = new Promise<void>((r) => { resolvePaused = r; });
    const resumeGate = new Promise<void>((r) => { resumeFirst = r; });

    fsp.rename = (async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      if (
        !pausedFirst &&
        path.basename(String(newPath)) === 'meta.json' &&
        path.basename(path.dirname(String(newPath))).startsWith('.creating-tenant-race-create-')
      ) {
        pausedFirst = true;
        resolvePaused();
        await resumeGate;
      }
      return origRename(oldPath, newPath);
    }) as typeof fsp.rename;

    try {
      const createA = mgr1.createProfile({ profileId: 'tenant-race-create', label: 'A' });
      await pausedP;

      // While createA is paused right before publishing its staging dir, mgr2 creates the profile, writes user data, and holds live P!
      const createB = await mgr2.createProfile({ profileId: 'tenant-race-create', label: 'B' });
      expect(createB.ok).toBe(true);
      if (!createB.ok) throw new Error('expected createB');
      const sentinelData = path.join(createB.userDataDir, 'live-session.txt');
      fs.writeFileSync(sentinelData, 'must-survive', 'utf8');
      const lockedB = await mgr2.acquireProfileLock('tenant-race-create', 'sess-b');
      expect(lockedB.ok).toBe(true);
      if (!lockedB.ok) throw new Error('expected lockedB');

      // Resume createA: must fail with PROFILE_ALREADY_EXISTS, clean ONLY its own staging dir, and leave B's profile + lock intact!
      resumeFirst();
      const resA = await createA;
      expect(resA.ok).toBe(false);
      if (!resA.ok) expect(resA.code).toBe('PROFILE_ALREADY_EXISTS');

      expect(fs.readFileSync(sentinelData, 'utf8')).toBe('must-survive');
      expect(fs.existsSync(lockedB.lease.lockPath)).toBe(true);
      expect((JSON.parse(fs.readFileSync(lockedB.lease.lockPath, 'utf8')) as { lockId: string }).lockId).toBe(lockedB.lease.lockId);
      expect(fs.readdirSync(rootDir).filter((n) => n.startsWith('.creating-'))).toEqual([]);

      await mgr2.releaseProfileLock(lockedB.lease);
    } finally {
      resumeFirst();
      fsp.rename = origRename;
    }
  });

  it('R1-05: real worker_threads isolate in same OS PID receives PROFILE_IN_USE against main-thread live lock while stale synthetic instance still heals', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-05-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-worker-thread' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const mainLock = await mgr.acquireProfileLock('tenant-worker-thread', 'main-thread-sess');
    expect(mainLock.ok).toBe(true);
    if (!mainLock.ok) throw new Error('expected mainLock');

    const runWorkerThreadAcquire = async (sessionId: string): Promise<{ ok: boolean; code?: string; lockId?: string }> => {
      const workerCode = `
        import { parentPort, workerData } from 'node:worker_threads';
        import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

        const manager = new BrowserProfileManager(workerData.rootDir);
        const res = await manager.acquireProfileLock(workerData.profileId, workerData.sessionId);
        if (res.ok) {
          const lockId = res.lease.lockId;
          await manager.releaseProfileLock(res.lease);
          parentPort.postMessage({ ok: true, lockId });
        } else {
          parentPort.postMessage({ ok: false, code: res.code });
        }
      `;
      return await new Promise((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: { rootDir, profileId: 'tenant-worker-thread', sessionId },
        });
        worker.on('message', (msg) => resolve(msg as { ok: boolean; code?: string; lockId?: string }));
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
        });
      });
    };

    // Same-PID worker thread MUST see main thread's live lock as LIVE (PROFILE_IN_USE) and never steal it
    const workerWhileHeld = await runWorkerThreadAcquire('worker-blocked');
    expect(workerWhileHeld.ok).toBe(false);
    expect(workerWhileHeld.code).toBe('PROFILE_IN_USE');
    const diskRecord = JSON.parse(fs.readFileSync(mainLock.lease.lockPath, 'utf8')) as { lockId: string };
    expect(diskRecord.lockId).toBe(mainLock.lease.lockId);

    // After main thread releases, worker thread acquires & releases cleanly
    await mgr.releaseProfileLock(mainLock.lease);
    const workerAfterRelease = await runWorkerThreadAcquire('worker-after-release');
    expect(workerAfterRelease.ok).toBe(true);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // Synthetic stale lock with same PID + foreign processInstanceId STILL self-heals
    fs.writeFileSync(
      path.join(created.profileDir, '.profile.lock'),
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        processInstanceId: `stale-pid-reuse-${crypto.randomUUID()}`,
        lockId: crypto.randomUUID(),
        sessionId: 'crashed-same-pid',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const healed = await mgr.acquireProfileLock('tenant-worker-thread', 'sess-healed');
    expect(healed.ok).toBe(true);
    if (healed.ok) await mgr.releaseProfileLock(healed.lease);
  });

  it('R1-06: releaseProfileLock awaits in-flight touchProfileOpened before unlinking P so older touch never overwrites successor meta.json', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-06-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-touch-race' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const lock1 = await mgr.acquireProfileLock('tenant-touch-race', 'sess-1');
    expect(lock1.ok).toBe(true);
    if (!lock1.ok) throw new Error('expected lock1');

    const origRename = fsp.rename.bind(fsp);
    let pausedRename = false;
    let resolveRenamePaused!: () => void;
    let releaseRenameGate!: () => void;
    const renamePausedP = new Promise<void>((r) => { resolveRenamePaused = r; });
    const renameGate = new Promise<void>((r) => { releaseRenameGate = r; });

    fsp.rename = (async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      if (!pausedRename && path.basename(String(newPath)) === 'meta.json') {
        pausedRename = true;
        resolveRenamePaused();
        await renameGate;
      }
      return origRename(oldPath, newPath);
    }) as typeof fsp.rename;

    try {
      const touch1P = mgr.touchProfileOpened(lock1.lease);
      await renamePausedP;

      // Start releaseProfileLock while touch1 is paused mid-rename:
      // release MUST wait for touch1 to finish BEFORE unlinking .profile.lock!
      let releaseFinished = false;
      const rel1P = mgr.releaseProfileLock(lock1.lease).then(() => { releaseFinished = true; });
      await new Promise((r) => setTimeout(r, 30));
      expect(releaseFinished).toBe(false);
      expect(fs.existsSync(lock1.lease.lockPath)).toBe(true);

      // Concurrent acquire must still be blocked while touch1/release1 are serialized
      const blocked = await mgr.acquireProfileLock('tenant-touch-race', 'sess-blocked');
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe('PROFILE_IN_USE');

      // Unblock touch1 rename -> touch1 finishes, then release1 unlinks P
      releaseRenameGate();
      const [touch1Res] = await Promise.all([touch1P, rel1P]);
      expect(touch1Res.ok).toBe(true);
      expect(releaseFinished).toBe(true);
      expect(fs.existsSync(lock1.lease.lockPath)).toBe(false);

      // Successor acquires lease2 and touches meta.json; timestamp is never overwritten by touch1
      fsp.rename = origRename;
      await new Promise((r) => setTimeout(r, 5));
      const lock2 = await mgr.acquireProfileLock('tenant-touch-race', 'sess-2');
      expect(lock2.ok).toBe(true);
      if (!lock2.ok) throw new Error('expected lock2');
      const touch2Res = await mgr.touchProfileOpened(lock2.lease);
      expect(touch2Res.ok).toBe(true);
      if (!touch2Res.ok) throw new Error('expected touch2Res');

      const finalMeta = JSON.parse(fs.readFileSync(path.join(created.profileDir, 'meta.json'), 'utf8')) as { lastOpenedAt: string };
      expect(finalMeta.lastOpenedAt).toBe(touch2Res.profile.lastOpenedAt);
      await mgr.releaseProfileLock(lock2.lease);
    } finally {
      releaseRenameGate();
      fsp.rename = origRename;
    }
  });

  it('R1-07: acquireProfileLock sweeps dead orphan reclaim/GC/tmp residue while never touching live or corrupt helpers', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r1-07-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-orphan-sweep' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const deadPid = await getGuaranteedDeadPid();
    const deadReclaim = path.join(created.profileDir, '.profile.lock.reclaim');
    const deadGc1 = path.join(created.profileDir, '.profile.lock.reclaim.0123456789abcdef.1');
    const deadTmp = path.join(created.profileDir, `.profile.lock.tmp.${deadPid}.abcdef12`);
    const writeDead = (target: string) => {
      fs.writeFileSync(
        target,
        JSON.stringify({
          schemaVersion: 1,
          pid: deadPid,
          processInstanceId: crypto.randomUUID(),
          lockId: crypto.randomUUID(),
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    writeDead(deadReclaim);
    writeDead(deadGc1);
    fs.writeFileSync(deadTmp, '', { mode: 0o600 });

    const acquired1 = await mgr.acquireProfileLock('tenant-orphan-sweep', 'sess-sweep');
    expect(acquired1.ok).toBe(true);
    if (acquired1.ok) await mgr.releaseProfileLock(acquired1.lease);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // Live and corrupt helpers MUST remain untouched during sweep
    const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
    try {
      const livePid = liveHolder.pid!;
      const liveGc = path.join(created.profileDir, '.profile.lock.reclaim.fedcba9876543210');
      const corruptGc = path.join(created.profileDir, '.profile.lock.reclaim.corruptslot');
      const liveTmp = path.join(created.profileDir, `.profile.lock.tmp.${livePid}.1234abcd`);
      fs.writeFileSync(
        liveGc,
        JSON.stringify({
          schemaVersion: 1,
          pid: livePid,
          processInstanceId: crypto.randomUUID(),
          lockId: 'keep-live-gc',
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(corruptGc, '{corrupt-orphan', { mode: 0o600 });
      fs.writeFileSync(liveTmp, '', { mode: 0o600 });

      const acquired2 = await mgr.acquireProfileLock('tenant-orphan-sweep', 'sess-preserve');
      expect(acquired2.ok).toBe(true);
      if (acquired2.ok) await mgr.releaseProfileLock(acquired2.lease);

      expect(fs.existsSync(liveGc)).toBe(true);
      expect(fs.readFileSync(corruptGc, 'utf8')).toBe('{corrupt-orphan');
      expect(fs.existsSync(liveTmp)).toBe(true);
    } finally {
      liveHolder.kill('SIGKILL');
    }
  });

  it('R2-01: immutable birth identity blocks worker_threads lock theft under stripped PATH, parent SIGKILL reparenting, and unreliable fallback', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r2-01-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-r2-birth' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    // (1) Stripped PATH (/opt/homebrew/bin:/usr/bin, missing /bin where macOS ps lives) in real OS process + worker_threads
    const strippedPathScript = `
      import { Worker } from 'node:worker_threads';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const mgr = new BrowserProfileManager(rootDir);
      const mainRes = await mgr.acquireProfileLock(profileId, 'main-stripped-path');
      if (!mainRes.ok) {
        process.stdout.write(JSON.stringify({ ok: false, stage: 'main', code: mainRes.code }) + '\\n');
        process.exit(0);
      }

      const workerCode = \`
        import { parentPort, workerData } from 'node:worker_threads';
        import { BrowserProfileManager } from \${JSON.stringify(${JSON.stringify(PROFILES_MODULE_URL)})};
        const m = new BrowserProfileManager(workerData.rootDir);
        const r = await m.acquireProfileLock(workerData.profileId, 'worker-stripped-path');
        if (r.ok) await m.releaseProfileLock(r.lease);
        parentPort.postMessage(r.ok ? { ok: true } : { ok: false, code: r.code });
      \`;
      const workerRes = await new Promise((resolve, reject) => {
        const w = new Worker(workerCode, { eval: true, workerData: { rootDir, profileId } });
        w.on('message', resolve);
        w.on('error', reject);
      });
      await mgr.releaseProfileLock(mainRes.lease);
      process.stdout.write(JSON.stringify({ ok: true, workerRes }) + '\\n');
    `;

    const strippedOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', strippedPathScript, rootDir, 'tenant-r2-birth'],
        {
          env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/bin' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });
      child.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`stripped PATH child failed (${code}): ${err}`))));
    });
    const strippedParsed = JSON.parse(strippedOut) as { ok: boolean; workerRes: { ok: boolean; code?: string } };
    expect(strippedParsed.ok).toBe(true);
    expect(strippedParsed.workerRes.ok).toBe(false);
    expect(strippedParsed.workerRes.code).toBe('PROFILE_IN_USE');

    // (2) Real parent exit reparenting (ppid changes to 1 / subreaper) + worker_threads MUST NOT steal main-thread live lock
    const resultFile = path.join(baseDir, 'reparent-result.json');
    const grandchildScript = `
      import fs from 'node:fs';
      import { Worker } from 'node:worker_threads';
      import { BrowserProfileManager } from ${JSON.stringify(PROFILES_MODULE_URL)};

      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const resultFile = process.argv[3];
      const initialPpid = process.ppid;

      const mgr = new BrowserProfileManager(rootDir);
      const mainLock = await mgr.acquireProfileLock(profileId, 'grandchild-main');
      if (!mainLock.ok) {
        fs.writeFileSync(resultFile, JSON.stringify({ error: 'main-lock-failed', code: mainLock.code }));
        process.exit(0);
      }

      // Signal intermediate parent to exit so this grandchild gets reparented
      fs.writeFileSync(resultFile + '.ready', String(initialPpid));
      const deadline = Date.now() + 5000;
      while (process.ppid === initialPpid && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const reparentedPpid = process.ppid;

      const workerCode = \`
        import { parentPort, workerData } from 'node:worker_threads';
        import { BrowserProfileManager } from \${JSON.stringify(${JSON.stringify(PROFILES_MODULE_URL)})};
        const m = new BrowserProfileManager(workerData.rootDir);
        const r = await m.acquireProfileLock(workerData.profileId, 'reparented-worker');
        if (r.ok) await m.releaseProfileLock(r.lease);
        parentPort.postMessage(r.ok ? { ok: true } : { ok: false, code: r.code });
      \`;
      const workerRes = await new Promise((resolve, reject) => {
        const w = new Worker(workerCode, { eval: true, workerData: { rootDir, profileId } });
        w.on('message', resolve);
        w.on('error', reject);
      });
      const diskLock = JSON.parse(fs.readFileSync(mainLock.lease.lockPath, 'utf8'));
      await mgr.releaseProfileLock(mainLock.lease);
      fs.writeFileSync(
        resultFile,
        JSON.stringify({ initialPpid, reparentedPpid, workerRes, intact: diskLock.lockId === mainLock.lease.lockId }),
      );
      process.exit(0);
    `;

    const middleParentScript = `
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';

      const gc = spawn(
        process.execPath,
        ['--input-type=module', '-e', ${JSON.stringify(grandchildScript)}, process.argv[1], process.argv[2], process.argv[3]],
        { detached: true, stdio: 'ignore' },
      );
      gc.unref();
      const readyFile = process.argv[3] + '.ready';
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      process.exit(0);
    `;

    await new Promise<void>((resolve, reject) => {
      const mid = spawn(
        process.execPath,
        ['--input-type=module', '-e', middleParentScript, rootDir, 'tenant-r2-birth', resultFile],
        { stdio: 'ignore' },
      );
      mid.on('error', reject);
      mid.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`middle parent exited ${code}`))));
    });

    const waitDeadline = Date.now() + 8000;
    while (!fs.existsSync(resultFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(fs.existsSync(resultFile)).toBe(true);
    const reparentRes = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as {
      initialPpid: number;
      reparentedPpid: number;
      workerRes: { ok: boolean; code?: string };
      intact: boolean;
    };
    expect(reparentRes.reparentedPpid).not.toBe(reparentRes.initialPpid);
    expect(reparentRes.workerRes.ok).toBe(false);
    expect(reparentRes.workerRes.code).toBe('PROFILE_IN_USE');
    expect(reparentRes.intact).toBe(true);

    // (3) Unreliable fallback identity (platform without OS birth metadata + unknown: disk record) MUST Fail-Closed
    const lockPath = path.join(created.profileDir, '.profile.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        processInstanceId: `unknown:${process.pid}:${crypto.randomUUID()}`,
        lockId: 'unknown-identity-lock',
        acquiredAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const unknownRes = await mgr.acquireProfileLock('tenant-r2-birth', 'sess-vs-unknown');
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) expect(unknownRes.code).toBe('PROFILE_IN_USE');
    fs.unlinkSync(lockPath);

    const unreliableFallbackScript = `
      import { Worker } from 'node:worker_threads';
      Object.defineProperty(process, 'platform', { value: 'aix' });
      const { BrowserProfileManager } = await import(${JSON.stringify(PROFILES_MODULE_URL)});
      const rootDir = process.argv[1];
      const profileId = process.argv[2];
      const mgr = new BrowserProfileManager(rootDir);
      const mainRes = await mgr.acquireProfileLock(profileId, 'fallback-main');
      if (!mainRes.ok) {
        process.stdout.write(JSON.stringify({ ok: false, code: mainRes.code }) + '\\n');
        process.exit(0);
      }
      const workerCode = \`
        import { parentPort, workerData } from 'node:worker_threads';
        Object.defineProperty(process, 'platform', { value: 'aix' });
        const { BrowserProfileManager } = await import(\${JSON.stringify(${JSON.stringify(PROFILES_MODULE_URL)})});
        const m = new BrowserProfileManager(workerData.rootDir);
        const r = await m.acquireProfileLock(workerData.profileId, 'fallback-worker');
        if (r.ok) await m.releaseProfileLock(r.lease);
        parentPort.postMessage(r.ok ? { ok: true } : { ok: false, code: r.code });
      \`;
      const workerRes = await new Promise((resolve, reject) => {
        const w = new Worker(workerCode, { eval: true, workerData: { rootDir, profileId } });
        w.on('message', resolve);
        w.on('error', reject);
      });
      await mgr.releaseProfileLock(mainRes.lease);
      process.stdout.write(JSON.stringify({ ok: true, workerRes }) + '\\n');
    `;

    const fallbackOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', unreliableFallbackScript, rootDir, 'tenant-r2-birth'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
      child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });
      child.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`fallback child failed (${code}): ${err}`))));
    });
    const fallbackParsed = JSON.parse(fallbackOut) as { ok: boolean; workerRes: { ok: boolean; code?: string } };
    expect(fallbackParsed.ok).toBe(true);
    expect(fallbackParsed.workerRes.ok).toBe(false);
    expect(fallbackParsed.workerRes.code).toBe('PROFILE_IN_USE');
  });

  it('R2-02/R2-03: external lifecycle lock L heals dead L+L.gc under dual-OS race, blocks sweep bypass of live G, and handles same-PID stale tmp', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r2-02-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    const created = await mgr.createProfile({ profileId: 'tenant-r2-lifecycle' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    const deadPid1 = await getGuaranteedDeadPid();
    const deadPid2 = await getGuaranteedDeadPid();
    const deadPid3 = await getGuaranteedDeadPid();
    const lockPath = path.join(created.profileDir, '.profile.lock');
    const reclaimPath = path.join(created.profileDir, '.profile.lock.reclaim');
    const profileHash = crypto.createHash('sha256').update('tenant-r2-lifecycle').digest('hex').slice(0, 16);
    const lifecycleLockPath = path.join(rootDir, `.profile-op.${profileHash}.lock`);

    // (1) Dual-OS race against dead external L + dead L.gc.<hash> + dead P + dead R + dead G -> strictly 1 ok + 1 PROFILE_IN_USE, 0 leftovers
    const deadLifecycleId = crypto.randomUUID();
    const deadLifecycleGcHash = crypto.createHash('sha256').update(deadLifecycleId).digest('hex').slice(0, 16);
    const deadReclaimId = crypto.randomUUID();
    const deadReclaimGcHash = crypto.createHash('sha256').update(deadReclaimId).digest('hex').slice(0, 16);

    const writeDeadRec = (target: string, pid: number, lockId = crypto.randomUUID()) => {
      fs.writeFileSync(
        target,
        JSON.stringify({
          schemaVersion: 1,
          pid,
          processInstanceId: crypto.randomUUID(),
          lockId,
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    writeDeadRec(lifecycleLockPath, deadPid1, deadLifecycleId);
    writeDeadRec(`${lifecycleLockPath}.gc.${deadLifecycleGcHash}`, deadPid2);
    writeDeadRec(lockPath, deadPid3);
    writeDeadRec(reclaimPath, deadPid1, deadReclaimId);
    writeDeadRec(path.join(created.profileDir, `.profile.lock.reclaim.${deadReclaimGcHash}`), deadPid2);

    const raceRes = await runConcurrentOsProcessLockRace(rootDir, 'tenant-r2-lifecycle', 2);
    expect(raceRes.filter((r) => r.ok)).toHaveLength(1);
    expect(raceRes.filter((r) => !r.ok && r.code === 'PROFILE_IN_USE')).toHaveLength(1);
    expect(fs.readdirSync(created.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);
    expect(fs.readdirSync(rootDir).filter((n) => n.startsWith('.profile-op.'))).toEqual([]);

    // (2) Codex R2-07 defense-in-depth: sweepDeadOrphanLockHelpers MUST NOT delete dead R0 when live G exists for R0.lockId
    const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
    try {
      const livePid = liveHolder.pid!;
      const r0LockId = crypto.randomUUID();
      const r0GcHash = crypto.createHash('sha256').update(r0LockId).digest('hex').slice(0, 16);
      const liveG0Path = path.join(created.profileDir, `.profile.lock.reclaim.${r0GcHash}`);
      writeDeadRec(reclaimPath, deadPid1, r0LockId);
      fs.writeFileSync(
        liveG0Path,
        JSON.stringify({
          schemaVersion: 1,
          pid: livePid,
          processInstanceId: crypto.randomUUID(),
          lockId: 'active-g-holder',
          acquiredAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );

      const acq = await mgr.acquireProfileLock('tenant-r2-lifecycle', 'sess-preserve-r0');
      expect(acq.ok).toBe(true);
      if (acq.ok) await mgr.releaseProfileLock(acq.lease);
      // Both dead R0 (protected by live G0) and live G0 MUST remain untouched!
      expect(fs.existsSync(reclaimPath)).toBe(true);
      expect(fs.existsSync(liveG0Path)).toBe(true);
      fs.unlinkSync(liveG0Path);
      fs.unlinkSync(reclaimPath);
    } finally {
      liveHolder.kill('SIGKILL');
    }

    // (3) Grok R2-03: planted same-PID non-matching/legacy temp residue (.profile.lock.tmp.<ownPid>.stale) is swept and does NOT wedge deleteProfile
    const ownPidStaleTmp = path.join(created.profileDir, `.profile.lock.tmp.${process.pid}.stale`);
    fs.writeFileSync(ownPidStaleTmp, '', { mode: 0o600 });
    const acqSweepTmp = await mgr.acquireProfileLock('tenant-r2-lifecycle', 'sess-sweep-own-tmp');
    expect(acqSweepTmp.ok).toBe(true);
    if (acqSweepTmp.ok) await mgr.releaseProfileLock(acqSweepTmp.lease);
    expect(fs.existsSync(ownPidStaleTmp)).toBe(false);

    fs.writeFileSync(ownPidStaleTmp, '', { mode: 0o600 });
    const delWithOwnStaleTmp = await mgr.deleteProfile({ profileId: 'tenant-r2-lifecycle' });
    expect(delWithOwnStaleTmp.ok).toBe(true);
    expect(fs.existsSync(created.profileDir)).toBe(false);
    expect(fs.readdirSync(rootDir)).toEqual([]);
  });

  it('R2-04: internal cleanup EACCES on acquireProfileLock/deleteProfile abort and temp unlink EIO are drained on recovery without wedging', async () => {
    const baseDir = makeTempDir('opcorbit-prof-r2-04-');
    const rootDir = path.join(baseDir, 'profiles');
    const mgr = new BrowserProfileManager(rootDir);

    // (1) acquireProfileLock post-lock SingletonLock failure + chmod 0500 EACCES during internal release rollback
    const created1 = await mgr.createProfile({ profileId: 'tenant-r2-drain-acq' });
    expect(created1.ok).toBe(true);
    if (!created1.ok) throw new Error('expected created1');

    const singletonLock = path.join(created1.userDataDir, 'SingletonLock');
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, singletonLock);

    // Flip profileDir to 0500 right after .profile.lock is published via fsp.link so internal release hits EACCES!
    const origLink = fsp.link.bind(fsp);
    let flippedForAcq = false;
    fsp.link = (async (existingPath: fs.PathLike, newPath: fs.PathLike) => {
      const res = await origLink(existingPath, newPath);
      if (!flippedForAcq && String(newPath) === path.join(created1.profileDir, '.profile.lock')) {
        flippedForAcq = true;
        fs.chmodSync(created1.profileDir, 0o500);
      }
      return res;
    }) as typeof fsp.link;

    try {
      const aborted = await mgr.acquireProfileLock('tenant-r2-drain-acq', 'sess-abort-eacces');
      expect(aborted.ok).toBe(false);
      expect(flippedForAcq).toBe(true);
      if (!aborted.ok) expect(aborted.code).toBe('PROFILE_PATH_UNSAFE');
      expect(fs.existsSync(path.join(created1.profileDir, '.profile.lock'))).toBe(true);
    } finally {
      fsp.link = origLink;
      fs.chmodSync(created1.profileDir, 0o700);
      fs.unlinkSync(singletonLock);
    }

    // After chmod 0700 + removing SingletonLock, next acquireProfileLock drains pending internal release and SUCCEEDS!
    const recovered1 = await mgr.acquireProfileLock('tenant-r2-drain-acq', 'sess-recovered-1');
    expect(recovered1.ok).toBe(true);
    if (recovered1.ok) await mgr.releaseProfileLock(recovered1.lease);
    expect(fs.readdirSync(created1.profileDir).filter((n) => n.startsWith('.profile.lock'))).toEqual([]);

    // (2) deleteProfile live-helper fence abort + chmod 0500 EACCES during internal release rollback
    const created2 = await mgr.createProfile({ profileId: 'tenant-r2-drain-del' });
    expect(created2.ok).toBe(true);
    if (!created2.ok) throw new Error('expected created2');

    const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });
    const liveTmp = path.join(created2.profileDir, `.profile.lock.tmp.${liveHolder.pid!}.abcdef99`);
    fs.writeFileSync(liveTmp, '', { mode: 0o600 });

    let flippedForDel = false;
    fsp.link = (async (existingPath: fs.PathLike, newPath: fs.PathLike) => {
      const res = await origLink(existingPath, newPath);
      if (!flippedForDel && String(newPath) === path.join(created2.profileDir, '.profile.lock')) {
        flippedForDel = true;
        fs.chmodSync(created2.profileDir, 0o500);
      }
      return res;
    }) as typeof fsp.link;

    try {
      const delAborted = await mgr.deleteProfile({ profileId: 'tenant-r2-drain-del' });
      expect(delAborted.ok).toBe(false);
      expect(flippedForDel).toBe(true);
      if (!delAborted.ok) expect(delAborted.code).toBe('PROFILE_PATH_UNSAFE');
      expect(fs.existsSync(path.join(created2.profileDir, '.profile.lock'))).toBe(true);
    } finally {
      fsp.link = origLink;
      fs.chmodSync(created2.profileDir, 0o700);
      liveHolder.kill('SIGKILL');
      if (fs.existsSync(liveTmp)) fs.unlinkSync(liveTmp);
    }

    // After chmod 0700 + removing live helper, next deleteProfile drains pending internal release and SUCCEEDS!
    const delRecovered = await mgr.deleteProfile({ profileId: 'tenant-r2-drain-del' });
    expect(delRecovered.ok).toBe(true);
    expect(fs.existsSync(created2.profileDir)).toBe(false);

    // (3) Codex R2-02: simulated EIO on temp file unlink in writeLockFileExclusive is recorded and drained on next op
    const origUnlink = fsp.unlink.bind(fsp);
    let injectedTmpEio = false;
    let leakedTmpPath: string | null = null;
    fsp.unlink = (async (targetPath: fs.PathLike) => {
      const s = String(targetPath);
      if (!injectedTmpEio && path.basename(s).startsWith('.profile.lock.tmp.') && path.dirname(s) === created1.profileDir) {
        injectedTmpEio = true;
        leakedTmpPath = s;
        const err = new Error('Simulated tmp unlink EIO') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return origUnlink(targetPath);
    }) as typeof fsp.unlink;

    try {
      const acqTmp = await mgr.acquireProfileLock('tenant-r2-drain-acq', 'sess-tmp-eio');
      expect(acqTmp.ok).toBe(true);
      expect(injectedTmpEio).toBe(true);
      expect(leakedTmpPath).not.toBeNull();
      expect(fs.existsSync(leakedTmpPath!)).toBe(true);
      if (acqTmp.ok) await mgr.releaseProfileLock(acqTmp.lease);
    } finally {
      fsp.unlink = origUnlink;
    }

    // Next operation drains pendingTempCleanups and deletes the leaked temp file cleanly
    const delAfterDrain = await mgr.deleteProfile({ profileId: 'tenant-r2-drain-acq' });
    expect(delAfterDrain.ok).toBe(true);
    expect(fs.existsSync(created1.profileDir)).toBe(false);
    expect(fs.readdirSync(rootDir)).toEqual([]);
  });
});
