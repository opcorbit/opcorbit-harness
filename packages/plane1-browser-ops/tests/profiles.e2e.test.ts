/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BrowserOpsEngine,
  BrowserOpsEventEmitter,
  createBrowserOpsToolExecutor,
  issueHumanConfirmationReceipt,
  resolveDefaultProfileRootDir,
} from '../src/index.ts';

interface StartedServer {
  server: http.Server;
  port: number;
  baseUrl: string;
}

const tempDirs: string[] = [];
const enginesToCleanup: BrowserOpsEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<StartedServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind HTTP test server');
  }
  return { server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

describe('BrowserOpsEngine — Persistent Profiles, CDP 3xx SSRF & Popup Guards E2E (Real Playwright · Zero Mocks)', () => {
  let safeServer: StartedServer;
  let blockedServer: StartedServer;
  let blockedHits = 0;

  beforeAll(async () => {
    blockedServer = await startServer((_req, res) => {
      blockedHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('SECRET_BLOCKED_TARGET_REACHED');
    });

    safeServer = await startServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://safe.opcorbit.test');
      const pathname = reqUrl.pathname;

      if (pathname === '/login') {
        const tenant = reqUrl.searchParams.get('tenant') ?? 'unknown';
        // Use Max-Age=86400 (never hardcoded near-future Expires) to stay +400d time-travel deterministic
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': `erp_session=${encodeURIComponent(tenant)}; Path=/; Max-Age=86400; SameSite=Lax`,
        });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>ERP Login ${tenant}</title></head>
<body>
  <h1 id="status">LOGGED_IN:${tenant}</h1>
  <script>localStorage.setItem('erp_tenant', ${JSON.stringify(tenant)});</script>
</body>
</html>`);
        return;
      }

      if (pathname === '/whoami') {
        const cookieHeader = req.headers.cookie ?? '';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>ERP WhoAmI</title></head>
<body>
  <div id="cookie-val">${cookieHeader}</div>
  <div id="ls-val"></div>
  <script>document.getElementById('ls-val').textContent = localStorage.getItem('erp_tenant') || 'NONE';</script>
</body>
</html>`);
        return;
      }

      // Safe 2-hop 302 redirect preserving cookies
      if (pathname === '/safe-hop1') {
        res.writeHead(302, {
          location: '/safe-hop2',
          'set-cookie': 'hop1_ck=v1; Path=/; Max-Age=86400',
        });
        res.end();
        return;
      }
      if (pathname === '/safe-hop2') {
        res.writeHead(302, {
          location: '/safe-final',
          'set-cookie': 'hop2_ck=v2; Path=/; Max-Age=86400',
        });
        res.end();
        return;
      }
      if (pathname === '/safe-final') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Safe Final</title></head><body><div id="ck">${req.headers.cookie ?? ''}</div></body></html>`);
        return;
      }

      // Blocked 2-hop 302 redirect targeting blocked.opcorbit.test (unapproved host mapped to blockedServer)
      if (pathname === '/blocked-hop1') {
        res.writeHead(302, { location: '/blocked-hop2' });
        res.end();
        return;
      }
      if (pathname === '/blocked-hop2') {
        res.writeHead(302, { location: `http://blocked.opcorbit.test:${blockedServer.port}/secret` });
        res.end();
        return;
      }

      // Page triggering 2-hop blocked <img> and fetch() subresources
      if (pathname === '/subresource-302') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Subresource 302 Probe</title></head>
<body>
  <img id="bad-img" src="/blocked-hop1" />
  <div id="fetch-result">PENDING</div>
  <script>
    fetch('/blocked-hop1')
      .then(() => { document.getElementById('fetch-result').textContent = 'ALLOWED'; })
      .catch(() => { document.getElementById('fetch-result').textContent = 'BLOCKED'; });
  </script>
</body>
</html>`);
        return;
      }

      // Page opening direct blocked popup and 2-hop 302 blocked popup
      if (pathname === '/popups') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
<head><title>Popup Guard Fixture</title></head>
<body>
  <button id="open-direct-popup" type="button" onclick="window.open('http://blocked.opcorbit.test:${blockedServer.port}/popup-direct', '_blank')">Direct Popup</button>
  <button id="open-hop-popup" type="button" onclick="window.open('/blocked-hop1', '_blank')">Hop Popup</button>
</body>
</html>`);
        return;
      }

      if (pathname === '/captcha') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Security Check</title></head>
<body>
  <h1>请完成安全验证</h1>
  <div class="cf-turnstile" data-sitekey="demo-key"></div>
</body>
</html>`);
        return;
      }

      if (pathname === '/checkout') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>External ERP Checkout</title></head>
<body>
  <form id="pay-form">
    <button id="pay-submit-btn" type="submit">Pay &amp; Submit 确认下单</button>
  </form>
  <div id="order-state">UNPAID</div>
  <script>
    document.getElementById('pay-form').addEventListener('submit', function (e) {
      e.preventDefault();
      document.getElementById('order-state').textContent = 'PAID_CONFIRMED';
    });
  </script>
</body>
</html>`);
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Safe Home</title></head><body>OK</body></html>');
    });
  });

  afterEach(async () => {
    while (enginesToCleanup.length > 0) {
      const eng = enginesToCleanup.pop();
      if (eng) {
        await eng.closeAllSessions({ purgeArtifacts: true }).catch(() => undefined);
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => safeServer.server.close(() => resolve()));
    await new Promise<void>((resolve) => blockedServer.server.close(() => resolve()));
  });

  it('NEG-P4: persists Cookie/localStorage across restarts, isolates profiles, protects against sessionId=profiles/Profiles purge, and blocks overlapping profileRootDir', async () => {
    const baseDir = makeTempDir('opcorbit-e2e-neg-p4-');
    const artifactDir = path.join(baseDir, 'browser-ops');
    const expectedProfileRoot = resolveDefaultProfileRootDir(artifactDir);

    const engine1 = new BrowserOpsEngine({ artifactDir, headless: true });
    enginesToCleanup.push(engine1);
    expect(engine1.profileRootDir).toBe(expectedProfileRoot);

    // Lazy creation: profileRootDir does not exist yet
    expect(fs.existsSync(expectedProfileRoot)).toBe(false);

    const executeTool = createBrowserOpsToolExecutor(engine1);

    // Create tenant-a and tenant-b via tool executor
    const createA = await executeTool('browser_create_profile', {
      profileId: 'tenant-a',
      label: 'Tenant A ERP',
      tenantId: 'corp-a',
    });
    expect(createA.ok).toBe(true);
    if (!createA.ok || createA.action !== 'createProfile') throw new Error('expected createA');

    const createB = await executeTool('browser_create_profile', {
      profileId: 'tenant-b',
      label: 'Tenant B ERP',
      tenantId: 'corp-b',
    });
    expect(createB.ok).toBe(true);

    // Open tenant-a and persist Max-Age=86400 cookie + localStorage
    const openA1 = await executeTool('browser_open_with_profile', {
      sessionId: 'sess-a1',
      profileId: 'tenant-a',
      url: `${safeServer.baseUrl}/login?tenant=corp-a`,
    });
    expect(openA1.ok).toBe(true);

    const previewA = await engine1.previewState({ sessionId: 'sess-a1' });
    expect(previewA.ok).toBe(true);
    if (previewA.ok) {
      expect(previewA.profileId).toBe('tenant-a');
    }

    // Close tenant-a WITH purgeArtifacts=true -> session artifacts purged, profile user-data & Cookies preserved!
    const closeA1 = await engine1.closeSession({ sessionId: 'sess-a1', purgeArtifacts: true });
    expect(closeA1.ok).toBe(true);
    expect(closeA1.browserDisconnected).toBe(true);
    expect(closeA1.artifactsPurged).toBe(true);

    // Disk Cookies file inside tenant-a/user-data must exist
    const cookiesDb = path.join(createA.userDataDir, 'Default', 'Cookies');
    const networkCookiesDb = path.join(createA.userDataDir, 'Default', 'Network', 'Cookies');
    expect(fs.existsSync(cookiesDb) || fs.existsSync(networkCookiesDb)).toBe(true);

    // Ephemeral sessions with sessionId='profiles' and 'Profiles' + purgeArtifacts=true MUST NOT touch sibling profileRootDir
    for (const trickySessionId of ['profiles', 'Profiles']) {
      const ephOpen = await engine1.openUrl({
        sessionId: trickySessionId,
        url: `${safeServer.baseUrl}/`,
      });
      expect(ephOpen.ok).toBe(true);
      const ephClose = await engine1.closeSession({
        sessionId: trickySessionId,
        purgeArtifacts: true,
      });
      expect(ephClose.ok).toBe(true);
      expect(ephClose.artifactsPurged).toBe(true);
    }

    // Reopen tenant-a on a brand-new engine -> Cookie + localStorage preserved!
    const engine2 = new BrowserOpsEngine({ artifactDir, headless: true });
    enginesToCleanup.push(engine2);

    const openA2 = await engine2.openWithProfile({
      sessionId: 'sess-a2',
      profileId: 'tenant-a',
      url: `${safeServer.baseUrl}/whoami`,
    });
    expect(openA2.ok).toBe(true);

    const snapA2 = await engine2.snapshot({ sessionId: 'sess-a2' });
    expect(snapA2.ok).toBe(true);
    if (snapA2.ok) {
      expect(snapA2.textExcerpt).toContain('erp_session=corp-a');
      expect(snapA2.textExcerpt).toContain('corp-a');
    }

    // Concurrently open tenant-b -> physically isolated (zero Cookie / localStorage cross-talk)
    const openB = await engine2.openWithProfile({
      sessionId: 'sess-b1',
      profileId: 'tenant-b',
      url: `${safeServer.baseUrl}/whoami`,
    });
    expect(openB.ok).toBe(true);

    const snapB = await engine2.snapshot({ sessionId: 'sess-b1' });
    expect(snapB.ok).toBe(true);
    if (snapB.ok) {
      expect(snapB.textExcerpt).not.toContain('erp_session=corp-a');
      expect(snapB.textExcerpt).toContain('NONE');
    }

    await engine2.closeAllSessions({ purgeArtifacts: true });

    // Explicitly misconfigured overlapping profileRootDir === artifactDir/s1 MUST fail closed
    const overlappingEngine = new BrowserOpsEngine({
      artifactDir,
      profileRootDir: path.join(artifactDir, 's1'),
      headless: true,
    });
    enginesToCleanup.push(overlappingEngine);

    const blockedOpenUrl = await overlappingEngine.openUrl({
      sessionId: 's1',
      url: `${safeServer.baseUrl}/`,
    });
    expect(blockedOpenUrl.ok).toBe(false);
    if (!blockedOpenUrl.ok) expect(blockedOpenUrl.code).toBe('PROFILE_PATH_UNSAFE');

    const blockedOpenProfile = await overlappingEngine.openWithProfile({
      sessionId: 's1',
      profileId: 'tenant-overlap',
      createIfMissing: true,
    });
    expect(blockedOpenProfile.ok).toBe(false);
    if (!blockedOpenProfile.ok) expect(blockedOpenProfile.code).toBe('PROFILE_PATH_UNSAFE');
  });

  it('NEG-P2 (Launch TOCTOU): closes persistent context, releases lock, and returns PROFILE_PATH_UNSAFE if user-data is swapped to a symlink during launch', async () => {
    const baseDir = makeTempDir('opcorbit-e2e-neg-p2-toctou-');
    const artifactDir = path.join(baseDir, 'browser-ops');

    class ToctouSwapEngine extends BrowserOpsEngine {
      swapTargetDir: string | null = null;
      launchedContext: BrowserContext | null = null;

      protected override async launchPersistentBrowserContext(
        realUserDataDir: string,
      ): Promise<BrowserContext> {
        const ctx = await super.launchPersistentBrowserContext(realUserDataDir);
        this.launchedContext = ctx;
        if (this.swapTargetDir) {
          // Simulate check-then-swap attack right as persistent context launches
          const backupDir = `${realUserDataDir}.orig`;
          fs.renameSync(realUserDataDir, backupDir);
          fs.symlinkSync(this.swapTargetDir, realUserDataDir);
        }
        return ctx;
      }
    }

    const engine = new ToctouSwapEngine({ artifactDir, headless: true });
    enginesToCleanup.push(engine);

    const createdA = await engine.createProfile({ profileId: 'tenant-victim' });
    const createdB = await engine.createProfile({ profileId: 'tenant-other' });
    expect(createdA.ok && createdB.ok).toBe(true);
    if (!createdA.ok || !createdB.ok) throw new Error('expected profiles');

    engine.swapTargetDir = createdB.userDataDir;
    const opened = await engine.openWithProfile({
      sessionId: 'sess-toctou',
      profileId: 'tenant-victim',
      url: `${safeServer.baseUrl}/`,
    });

    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.code).toBe('PROFILE_PATH_UNSAFE');
    }
    expect(engine.getActiveSessionCount()).toBe(0);
    expect(fs.existsSync(path.join(createdA.profileDir, '.profile.lock'))).toBe(false);
    expect(engine.launchedContext).not.toBeNull();
    expect(engine.launchedContext?.browser()?.isConnected() ?? false).toBe(false);
  });

  it('NEG-P5 (Lifecycle, Concurrency & Crash): enforces cross-engine lock, sessionId uniqueness, CDP rejection, delete audit event, and SIGKILL context.on(close) recovery', async () => {
    const baseDir = makeTempDir('opcorbit-e2e-neg-p5-');
    const artifactDir = path.join(baseDir, 'browser-ops');
    const events = new BrowserOpsEventEmitter();

    const engine1 = new BrowserOpsEngine({ artifactDir, headless: true }, events);
    const engine2 = new BrowserOpsEngine({ artifactDir, headless: true });
    enginesToCleanup.push(engine1, engine2);

    // CDP mode rejects openWithProfile fail-closed
    const cdpEngine = new BrowserOpsEngine({
      artifactDir,
      cdpEndpointUrl: 'http://127.0.0.1:9222',
    });
    const cdpRejected = await cdpEngine.openWithProfile({
      sessionId: 'sess-cdp',
      profileId: 'tenant-cdp',
    });
    expect(cdpRejected.ok).toBe(false);
    if (!cdpRejected.ok) expect(cdpRejected.code).toBe('PROFILE_UNSUPPORTED_IN_CDP_MODE');

    // Missing profile without createIfMissing -> PROFILE_NOT_FOUND
    const missing = await engine1.openWithProfile({
      sessionId: 'sess-missing',
      profileId: 'nonexistent-profile',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('PROFILE_NOT_FOUND');

    const created = await engine1.createProfile({
      profileId: 'tenant-live',
      tenantId: 'corp-live',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');

    // Concurrent same sessionId -> exactly 1 succeeds, 1 returns SESSION_ALREADY_ACTIVE
    const [sameA, sameB] = await Promise.all([
      engine1.openWithProfile({
        sessionId: 'sess-shared-id',
        profileId: 'tenant-live',
        url: `${safeServer.baseUrl}/`,
      }),
      engine1.openWithProfile({
        sessionId: 'sess-shared-id',
        profileId: 'tenant-live',
        url: `${safeServer.baseUrl}/`,
      }),
    ]);
    expect([sameA, sameB].filter((r) => r.ok)).toHaveLength(1);
    const sameLoser = [sameA, sameB].find((r) => !r.ok);
    expect(sameLoser && !sameLoser.ok ? sameLoser.code : null).toBe('SESSION_ALREADY_ACTIVE');

    // Second engine trying to open same profile -> PROFILE_IN_USE
    const engine2Open = await engine2.openWithProfile({
      sessionId: 'sess-engine2',
      profileId: 'tenant-live',
      url: `${safeServer.baseUrl}/`,
    });
    expect(engine2Open.ok).toBe(false);
    if (!engine2Open.ok) expect(engine2Open.code).toBe('PROFILE_IN_USE');

    // Deleting active profile -> PROFILE_IN_USE
    const deleteWhileOpen = await engine1.deleteProfile({ profileId: 'tenant-live' });
    expect(deleteWhileOpen.ok).toBe(false);
    if (!deleteWhileOpen.ok) expect(deleteWhileOpen.code).toBe('PROFILE_IN_USE');

    // Simulate external SIGKILL of the live persistent Chromium browser process -> context.on('close') releases lock & session!
    const findBrowserPid = (userDataDir: string): number | null => {
      const psOut = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
      for (const line of psOut.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const spaceIdx = trimmed.indexOf(' ');
        if (spaceIdx <= 0) continue;
        const pid = Number(trimmed.slice(0, spaceIdx));
        const args = trimmed.slice(spaceIdx + 1);
        if (
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          pid !== process.pid &&
          args.includes(`--user-data-dir=${userDataDir}`) &&
          !args.includes('--type=')
        ) {
          return pid;
        }
      }
      return null;
    };

    const chromiumPid = findBrowserPid(created.userDataDir);
    expect(chromiumPid).not.toBeNull();
    process.kill(chromiumPid!, 'SIGKILL');

    const cleanedAfterKill = await waitForCondition(
      () =>
        engine1.getActiveSessionCount() === 0 &&
        !fs.existsSync(path.join(created.profileDir, '.profile.lock')),
      6000,
    );
    expect(cleanedAfterKill).toBe(true);

    // Profile can immediately be reopened after SIGKILL recovery (stale SingletonLock auto-cleaned)
    const reopened = await engine1.openWithProfile({
      sessionId: 'sess-after-kill',
      profileId: 'tenant-live',
      url: `${safeServer.baseUrl}/`,
    });
    expect(reopened.ok).toBe(true);

    const closed = await engine1.closeSession({ sessionId: 'sess-after-kill' });
    expect(closed.ok).toBe(true);
    expect(closed.browserDisconnected).toBe(true);
    expect(closed.activeSessionsRemaining).toBe(0);
    expect(fs.existsSync(path.join(created.profileDir, '.profile.lock'))).toBe(false);

    // Delete now succeeds and emits structured action_completed audit event
    const deleted = await engine1.deleteProfile({ profileId: 'tenant-live' });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) {
      expect(deleted.deleted).toBe(true);
      expect(deleted.tenantId).toBe('corp-live');
    }
    const auditEvents = events
      .getRecentEvents('profile:tenant-live', 10)
      .filter((ev) => ev.type === 'action_completed' && ev.payload.action === 'deleteProfile');
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.payload.tenantId).toBe('corp-live');
  });

  it('NEG-P6: inherits full BrowserActionGuard in persistent profile (SSRF/DNS rebinding, 2-hop 302 nav/img/fetch 0 hits, popup guard, CAPTCHA pause, 29-word HMAC confirmation)', async () => {
    blockedHits = 0;
    const baseDir = makeTempDir('opcorbit-e2e-neg-p6-');
    const artifactDir = path.join(baseDir, 'browser-ops');
    const confirmationSecret = 'e2e-neg-p6-confirmation-secret-32bytes';

    const engine = new BrowserOpsEngine({
      artifactDir,
      headless: true,
      launchArgs: [
        '--host-resolver-rules=MAP safe.opcorbit.test 127.0.0.1, MAP blocked.opcorbit.test 127.0.0.1, MAP rebind.opcorbit.test 127.0.0.1',
      ],
      policy: {
        allowLocalhost: false,
        allowedDomains: ['safe.opcorbit.test', 'rebind.opcorbit.test'],
        confirmationSecret,
        dnsLookup: async (hostname) => {
          if (hostname === 'safe.opcorbit.test') {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          if (hostname === 'rebind.opcorbit.test') {
            return [{ address: '10.0.0.8', family: 4 }];
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
      },
    });
    enginesToCleanup.push(engine);

    const created = await engine.createProfile({ profileId: 'tenant-guard' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected tenant-guard');

    // (1) Pre-launch SSRF / dangerous protocol / DNS Rebinding blocked with 0 active sessions & 0 lock
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      `http://rebind.opcorbit.test:${safeServer.port}/`,
    ]) {
      const blocked = await engine.openWithProfile({
        sessionId: 'sess-ssrf',
        profileId: 'tenant-guard',
        url: badUrl,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe('POLICY_URL_BLOCKED');
      expect(engine.getActiveSessionCount()).toBe(0);
      expect(fs.existsSync(path.join(created.profileDir, '.profile.lock'))).toBe(false);
    }

    // (2a) 2-hop 302 navigation to blocked host -> blockedHits === 0, structured POLICY_URL_BLOCKED, session closed & lock released
    const blockedHopNav = await engine.openWithProfile({
      sessionId: 'sess-hop-nav',
      profileId: 'tenant-guard',
      url: `http://safe.opcorbit.test:${safeServer.port}/blocked-hop1`,
    });
    expect(blockedHopNav.ok).toBe(false);
    if (!blockedHopNav.ok) expect(blockedHopNav.code).toBe('POLICY_URL_BLOCKED');
    expect(blockedHits).toBe(0);
    expect(engine.getActiveSessionCount()).toBe(0);
    expect(fs.existsSync(path.join(created.profileDir, '.profile.lock'))).toBe(false);

    // (2b) Safe 2-hop 302 preserves cookies cleanly
    const safeHopNav = await engine.openWithProfile({
      sessionId: 'sess-safe-hop',
      profileId: 'tenant-guard',
      url: `http://safe.opcorbit.test:${safeServer.port}/safe-hop1`,
    });
    expect(safeHopNav.ok).toBe(true);
    if (safeHopNav.ok) {
      expect(safeHopNav.url).toContain('/safe-final');
    }
    const safeHopSnap = await engine.snapshot({ sessionId: 'sess-safe-hop' });
    expect(safeHopSnap.ok).toBe(true);
    if (safeHopSnap.ok) {
      expect(safeHopSnap.textExcerpt).toContain('hop1_ck=v1');
      expect(safeHopSnap.textExcerpt).toContain('hop2_ck=v2');
    }

    // (2c) 2-hop 302 <img> & fetch() subresources -> blockedHits === 0 & fetch blocked
    const subResOpen = await engine.openUrl({
      sessionId: 'sess-safe-hop',
      url: `http://safe.opcorbit.test:${safeServer.port}/subresource-302`,
      waitUntil: 'networkidle',
    });
    expect(subResOpen.ok).toBe(true);
    const subSnap = await engine.snapshot({ sessionId: 'sess-safe-hop' });
    expect(subSnap.ok).toBe(true);
    if (subSnap.ok) {
      expect(subSnap.textExcerpt).toContain('BLOCKED');
    }
    expect(blockedHits).toBe(0);

    // (3) Direct and 2-hop window.open() popups -> blockedHits === 0 AND popups auto-closed (pages.length === 1)
    const popupPage = await engine.openUrl({
      sessionId: 'sess-safe-hop',
      url: `http://safe.opcorbit.test:${safeServer.port}/popups`,
    });
    expect(popupPage.ok).toBe(true);

    expect((await engine.click({ sessionId: 'sess-safe-hop', selector: '#open-direct-popup' })).ok).toBe(true);
    expect((await engine.click({ sessionId: 'sess-safe-hop', selector: '#open-hop-popup' })).ok).toBe(true);

    // Wait for popup guard to auto-close both blocked popups
    const internalSessions = (
      engine as unknown as { sessions: Map<string, { context: BrowserContext }> }
    ).sessions;
    const activeCtx = internalSessions.get('sess-safe-hop')?.context;
    expect(activeCtx).toBeDefined();
    const popupsClosed = await waitForCondition(() => activeCtx!.pages().length === 1, 5000);
    expect(popupsClosed).toBe(true);
    expect(activeCtx!.pages().length).toBe(1);
    expect(blockedHits).toBe(0);

    // (4) CAPTCHA page pauses in paused_captcha without bypass
    const captchaRes = await engine.openUrl({
      sessionId: 'sess-safe-hop',
      url: `http://safe.opcorbit.test:${safeServer.port}/captcha`,
    });
    expect(captchaRes.ok).toBe(false);
    if (!captchaRes.ok) expect(captchaRes.code).toBe('CAPTCHA_HUMAN_TAKEOVER_REQUIRED');
    const previewCaptcha = await engine.previewState({ sessionId: 'sess-safe-hop' });
    expect(previewCaptcha.ok && previewCaptcha.status === 'paused_captcha').toBe(true);

    // (5) External Pay & Submit 确认下单 requires single-use HMAC receipt (blocked -> allowed once -> replay rejected)
    const checkoutUrl = `http://safe.opcorbit.test:${safeServer.port}/checkout`;
    const checkoutOpen = await engine.openUrl({
      sessionId: 'sess-safe-hop',
      url: checkoutUrl,
    });
    expect(checkoutOpen.ok).toBe(true);

    const noReceipt = await engine.click({
      sessionId: 'sess-safe-hop',
      selector: '#pay-submit-btn',
    });
    expect(noReceipt.ok).toBe(false);
    if (!noReceipt.ok) expect(noReceipt.code).toBe('NEEDS_HUMAN_CONFIRMATION');

    const receipt = issueHumanConfirmationReceipt(confirmationSecret, {
      sessionId: 'sess-safe-hop',
      action: 'click',
      targetUrl: checkoutUrl,
      selector: '#pay-submit-btn',
      approvedBy: 'owner-approver',
    });

    const withReceipt = await engine.click({
      sessionId: 'sess-safe-hop',
      selector: '#pay-submit-btn',
      humanConfirmationReceipt: receipt,
    });
    expect(withReceipt.ok).toBe(true);

    const snapPaid = await engine.snapshot({ sessionId: 'sess-safe-hop' });
    expect(snapPaid.ok && snapPaid.textExcerpt.includes('PAID_CONFIRMED')).toBe(true);

    // Replay of same receipt MUST fail closed
    const replayed = await engine.click({
      sessionId: 'sess-safe-hop',
      selector: '#pay-submit-btn',
      humanConfirmationReceipt: receipt,
    });
    expect(replayed.ok).toBe(false);
    if (!replayed.ok) expect(replayed.code).toBe('INVALID_CONFIRMATION_RECEIPT');

    await engine.closeSession({ sessionId: 'sess-safe-hop', purgeArtifacts: true });
    expect(blockedHits).toBe(0);
  });
});
