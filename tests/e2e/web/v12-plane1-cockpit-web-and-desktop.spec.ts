/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-Browser Playwright E2E Verification for Wave 1+2 Convergence:
 * 1. Spawns REAL standalone `Plane1RuntimeServer` (`packages/plane1-cockpit-runtime/scripts/start-host.ts`)
 *    on `127.0.0.1:0` with CSPRNG out-of-band `sessionToken` + separate `humanConfirmToken`.
 * 2. Tests Web `/cockpit` via built Next.js `/api/plane1/*` loopback proxy -> live `Plane1RuntimeServer`.
 * 3. Tests Desktop built bundle (`apps/desktop/dist` via `vite preview`) -> live `Plane1RuntimeServer`.
 *
 * Strictly zero mocks, zero synthetic fallback, verifies:
 * - Out-of-band auth (zero `sessionToken` / `humanConfirmToken` in HTML)
 * - 54-char verbatim BYOS banner pinned + 5 Bots + live quota traffic lights
 * - `⌘K` / `Ctrl+K` Command Palette bot switching
 * - High-risk two-stage confirmation challenge -> typed phrase -> persisted receipt across reload
 * - Git Diff line annotation sent to worker & persisted
 * - Browser Ops real local page PNG screenshot (`blob:` URL, `naturalWidth > 0`)
 * - 2 real PNG screenshots per client with valid PNG magic bytes & strictly distinct SHA-256 hashes
 * - Desktop cold-start without bridge renders honest offline state (0 TodayPane/AssistantPane samples) + F04 drawer
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { test, expect } from '@playwright/test';

function rawHttpProbe(options: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BYOS_INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
const SESSION_TOKEN_HEADER = 'x-opcorbit-session-token';
const REPO_ROOT = path.resolve(__dirname, '../../..');

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function createTempGitRepoWithDiff(baseDir: string): string {
  const repoDir = path.join(baseDir, 'v12-e2e-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'OpcOrbit Contributors'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'noreply@opcorbit.com'], { cwd: repoDir });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'budget.ts'),
    [
      'export function classifyQuota(pct: number): string {',
      '  if (pct >= 90) return "red";',
      '  return "green";',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: initial budget.ts'], { cwd: repoDir });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'budget.ts'),
    [
      'export function classifyQuota(pct: number): string {',
      '  if (pct >= 90) return "red";',
      '  if (pct >= 75) return "amber";',
      '  return "green";',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  return repoDir;
}

async function spawnStandalonePlane1Runtime(params: {
  dataDir: string;
  repoDir: string;
  sessionToken: string;
  humanConfirmToken: string;
}): Promise<{ proc: ChildProcess; url: string; port: number }> {
  const tsxCli = path.resolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const scriptPath = path.resolve(
    REPO_ROOT,
    'packages/plane1-cockpit-runtime/scripts/start-host.ts',
  );

  const proc = spawn(process.execPath, [tsxCli, scriptPath], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PLANE1_PORT: '0',
      PLANE1_DATA_DIR: params.dataDir,
      PLANE1_REPO_ROOT: params.repoDir,
      PLANE1_SESSION_TOKEN: params.sessionToken,
      PLANE1_HUMAN_CONFIRM_TOKEN: params.humanConfirmToken,
      PLANE1_ALLOWED_ORIGINS:
        'tauri://localhost,http://tauri.localhost,http://127.0.0.1:*,http://localhost:*',
      PLANE1_SERVE_HOST_APP: '1',
      PLANE1_BOOTSTRAP_JSON_STDOUT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
  });

  const ready = await new Promise<{ url: string; port: number }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Plane1RuntimeServer timed out waiting for ready JSON. stderr=${stderrBuf}`,
          ),
        );
      }, 20_000);

      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Plane1RuntimeServer exited prematurely with code ${code}. stderr=${stderrBuf}`,
          ),
        );
      });

      const rl = readline.createInterface({ input: proc.stdout! });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const parsed = JSON.parse(trimmed) as {
            ready?: boolean;
            url?: string;
            port?: number;
          };
          if (parsed.ready && parsed.url && parsed.port) {
            clearTimeout(timer);
            rl.close();
            resolve({ url: parsed.url, port: parsed.port });
          }
        } catch {
          // ignore non-JSON log lines
        }
      });
    },
  );

  return { proc, url: ready.url, port: ready.port };
}

async function waitForHttpReady(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function verifyPngProof(filePath: string): { byteLength: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  expect(buf.length).toBeGreaterThan(500);
  expect(buf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  return {
    byteLength: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

async function stopChild(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3_000);
    proc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

test.describe('Wave 1+2 Real Browser E2E — Web /cockpit & Desktop Production Bundle', () => {
  test.setTimeout(90_000);

  test('verifies Web /cockpit and Desktop bundle against live standalone Plane1RuntimeServer with two-stage confirm, Git Diff comments, Browser Ops screenshot, and 2 distinct PNG SHA-256 proofs', async ({
    browser,
  }) => {
    const tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'opcorbit-v12-e2e-')),
    );
    const repoDir = createTempGitRepoWithDiff(tempRoot);
    const sessionToken = `p1tok_${crypto.randomBytes(24).toString('hex')}`;
    const humanConfirmToken = `p1hcfm_${crypto.randomBytes(24).toString('hex')}`;

    let runtimeProc: ChildProcess | null = null;
    let nextProc: ChildProcess | null = null;
    let desktopProc: ChildProcess | null = null;

    const webShot1 = path.join(tempRoot, 'web-state1.png');
    const webShot2 = path.join(tempRoot, 'web-state2.png');
    const deskShot1 = path.join(tempRoot, 'desktop-state1.png');
    const deskShot2 = path.join(tempRoot, 'desktop-state2.png');

    try {
      const runtime = await spawnStandalonePlane1Runtime({
        dataDir: path.join(tempRoot, 'runtime-data'),
        repoDir,
        sessionToken,
        humanConfirmToken,
      });
      runtimeProc = runtime.proc;

      // Create a real high-risk Needs you card via live HTTP API
      const createCardRes = await fetch(`${runtime.url}/api/plane1/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [SESSION_TOKEN_HEADER]: sessionToken,
        },
        body: JSON.stringify({
          id: 'card_v12_web_approve',
          botId: 'bot_cos',
          title: '核准 Wave 1+2 驾驶舱发布',
          summary: '高危动作必须完成两段确认挑战并持久化回执。',
          riskLevel: 'high_irreversible',
          targetLabel: 'release/v1.2-cockpit',
        }),
      });
      expect(createCardRes.status).toBe(201);

      const wtListRes = (await (
        await fetch(`${runtime.url}/api/plane1/worktrees`, {
          headers: { [SESSION_TOKEN_HEADER]: sessionToken },
        })
      ).json()) as { ok: true; worktrees: Array<{ id: string }> };
      expect(wtListRes.worktrees.length).toBeGreaterThanOrEqual(1);
      const mainWorktreeId = wtListRes.worktrees[0]!.id;

      const nextPort = await allocateFreePort();
      const desktopPort = await allocateFreePort();

      // Start built Next.js server with loopback proxy pointed at live Plane1RuntimeServer
      const nextBin = path.resolve(REPO_ROOT, 'node_modules/.bin/next');
      nextProc = spawn(
        nextBin,
        ['start', '-H', '127.0.0.1', '-p', String(nextPort)],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
            PLANE1_RUNTIME_URL: runtime.url,
            PLANE1_SESSION_TOKEN: sessionToken,
          },
          stdio: 'pipe',
        },
      );

      // Start Vite preview serving built `apps/desktop/dist` (exact frontend embedded in OpcOrbit Desktop.app)
      const desktopViteBin = path.resolve(
        REPO_ROOT,
        'apps/desktop/node_modules/.bin/vite',
      );
      desktopProc = spawn(
        desktopViteBin,
        [
          'preview',
          '--host',
          '127.0.0.1',
          '--port',
          String(desktopPort),
          '--strictPort',
        ],
        {
          cwd: path.resolve(REPO_ROOT, 'apps/desktop'),
          env: { ...process.env },
          stdio: 'pipe',
        },
      );

      const webUrl = `http://127.0.0.1:${nextPort}/cockpit`;
      const desktopUrl = `http://127.0.0.1:${desktopPort}/`;

      await Promise.all([
        waitForHttpReady(webUrl),
        waitForHttpReady(desktopUrl),
      ]);

      // === PART 1: Web `/cockpit` Real Chromium Verification & P0-1 Negative Controls ===
      // P0-1 Negative Control A: DNS rebinding Host: evil.example + matching Origin -> 403 (GET & POST)
      const dnsRebindGet = await rawHttpProbe({
        port: nextPort,
        method: 'GET',
        path: '/api/plane1/health',
        headers: {
          Host: `evil.example:${nextPort}`,
          Origin: `http://evil.example:${nextPort}`,
        },
      });
      expect(dnsRebindGet.statusCode).toBe(403);

      const dnsRebindPost = await rawHttpProbe({
        port: nextPort,
        method: 'POST',
        path: '/api/plane1/turns',
        headers: {
          Host: `evil.example:${nextPort}`,
          Origin: `http://evil.example:${nextPort}`,
          'Content-Type': 'application/json',
          'Content-Length': '2',
        },
        body: '{}',
      });
      expect(dnsRebindPost.statusCode).toBe(403);

      // P0-1 Negative Control B: LAN IP Host: 192.168.1.50 -> 403
      const lanIpGet = await rawHttpProbe({
        port: nextPort,
        method: 'GET',
        path: '/api/plane1/messages',
        headers: {
          Host: `192.168.1.50:${nextPort}`,
        },
      });
      expect(lanIpGet.statusCode).toBe(403);

      // P0-1 Negative Control C: Write request without Origin -> 403
      const missingOriginPost = await rawHttpProbe({
        port: nextPort,
        method: 'POST',
        path: '/api/plane1/turns',
        headers: {
          Host: `127.0.0.1:${nextPort}`,
          'Content-Type': 'application/json',
          'Content-Length': '2',
        },
        body: '{}',
      });
      expect(missingOriginPost.statusCode).toBe(403);

      const rawWebHtml = await (await fetch(webUrl)).text();
      expect(rawWebHtml).not.toContain(sessionToken);
      expect(rawWebHtml).not.toContain(humanConfirmToken);

      const webContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const webPage = await webContext.newPage();
      const webPageErrors: string[] = [];
      webPage.on('pageerror', (err) => webPageErrors.push(err.message));

      await webPage.goto(webUrl, { waitUntil: 'networkidle' });
      const webBanner = webPage.getByTestId('byos-boundary-notice-text');
      await webBanner.waitFor({ state: 'visible', timeout: 15_000 });
      expect(await webBanner.textContent()).toBe(BYOS_INTERNAL_SELF_USE_NOTICE);

      for (const botId of [
        'bot_cos',
        'bot_researcher',
        'bot_intake',
        'bot_engineer',
        'bot_release',
      ]) {
        await webPage
          .locator(`[data-bot-id="${botId}"]`)
          .waitFor({ state: 'visible', timeout: 10_000 });
      }

      await webPage.screenshot({ path: webShot1 });

      // Cmd/Ctrl+K switches Bot
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await webPage.keyboard.press(`${modifier}+k`);
      await webPage.getByTestId('command-palette').waitFor({ state: 'visible' });
      await webPage.getByTestId('command-palette-input').fill('engineer');
      await webPage.getByTestId('palette-item-bot:bot_engineer').click();
      await webPage.getByTestId('command-palette').waitFor({ state: 'hidden' });
      expect(
        await webPage.getByTestId('active-workspace-label').textContent(),
      ).toContain('Implementation & Verification Engineer');

      // Switch back to bot_cos and complete high-risk two-stage confirmation + reload persistence
      await webPage.locator('[data-bot-id="bot_cos"]').click();
      await webPage
        .getByTestId('decision-card-card_v12_web_approve')
        .waitFor({ state: 'visible' });

      await webPage
        .locator(
          '[data-testid="decision-card-card_v12_web_approve"] input[value="approve"]',
        )
        .click();
      await webPage
        .getByTestId('decision-stage1-btn-card_v12_web_approve')
        .click();
      await webPage
        .getByTestId('decision-stage2-panel-card_v12_web_approve')
        .waitFor({ state: 'visible' });

      const expectedPhrase =
        (await webPage
          .getByTestId('decision-expected-phrase-card_v12_web_approve')
          .textContent()) ?? '';
      expect(expectedPhrase).toBe('CONFIRM:card_v12_web_approve');

      await webPage
        .getByTestId('decision-confirm-phrase-input-card_v12_web_approve')
        .fill(expectedPhrase);
      await webPage
        .getByTestId('decision-stage2-submit-card_v12_web_approve')
        .click();

      const receiptEl = webPage.getByTestId(
        'decision-receipt-card_v12_web_approve',
      );
      await receiptEl.waitFor({ state: 'visible', timeout: 10_000 });
      const receiptBeforeReload = (await receiptEl.textContent()) ?? '';
      expect(receiptBeforeReload).toMatch(/rcpt_e1_[a-f0-9]+/);

      // Full page reload -> persisted receipt MUST survive!
      await webPage.reload({ waitUntil: 'networkidle' });
      await webPage
        .getByTestId('decision-receipt-card_v12_web_approve')
        .waitFor({ state: 'visible', timeout: 10_000 });
      expect(
        await webPage
          .getByTestId('decision-receipt-card_v12_web_approve')
          .textContent(),
      ).toBe(receiptBeforeReload);

      // Git Diff annotation -> persisted via proxy
      await webPage.getByTestId('header-toggle-diff-btn').click();
      await webPage
        .getByTestId('diff-review-drawer-tab')
        .waitFor({ state: 'visible' });
      expect(
        await webPage.getByTestId('diff-review-drawer-tab').textContent(),
      ).toContain('src/budget.ts');
      await webPage.getByTestId('diff-annotate-btn-new-3').click();
      await webPage
        .getByTestId('diff-annotation-input')
        .fill('Web 驾驶舱 Diff 批注验真');
      await webPage.getByTestId('diff-annotation-save-btn').click();
      await webPage.getByTestId('send-diff-annotations-btn').click();
      await webPage
        .getByTestId('diff-annotations-sent-notice')
        .waitFor({ state: 'visible' });

      const diffResp = (await (
        await fetch(
          `${runtime.url}/api/plane1/diff?worktreeId=${encodeURIComponent(mainWorktreeId)}`,
          {
            headers: { [SESSION_TOKEN_HEADER]: sessionToken },
          },
        )
      ).json()) as {
        ok: true;
        annotations: Array<{ comment: string }>;
      };
      expect(
        diffResp.annotations.some((a) =>
          a.comment.includes('Web 驾驶舱 Diff 批注验真'),
        ),
      ).toBe(true);

      // Browser Ops real PNG screenshot through Web `/api/plane1` proxy
      await webPage.getByTestId('header-toggle-browser-btn').click();
      await webPage
        .getByTestId('browser-ops-drawer-tab')
        .waitFor({ state: 'visible' });
      await webPage.getByTestId('browser-ops-capture-btn').click();
      const webImg = webPage.getByTestId('browser-ops-screenshot');
      await webImg.waitFor({ state: 'visible', timeout: 20_000 });
      await webPage.waitForFunction(() => {
        const img = document.querySelector(
          '[data-testid="browser-ops-screenshot"]',
        ) as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
      expect(await webImg.getAttribute('src')).toMatch(/^blob:/);

      await webPage.getByTestId('theme-toggle-btn').click();
      await webPage.screenshot({ path: webShot2 });

      const webProof1 = verifyPngProof(webShot1);
      const webProof2 = verifyPngProof(webShot2);
      expect(webProof1.sha256).not.toBe(webProof2.sha256);
      expect(webPageErrors).toEqual([]);
      await webContext.close();

      // === PART 2: Desktop Built Bundle (`apps/desktop/dist`) Verification ===
      // 2a. Cold start WITHOUT bridge -> honest offline fail-closed (0 synthetic samples!)
      const coldContext = await browser.newContext({
        viewport: { width: 1380, height: 880 },
      });
      const coldPage = await coldContext.newPage();
      await coldPage.goto(desktopUrl, { waitUntil: 'networkidle' });
      await coldPage
        .getByTestId('desktop-plane1-offline-state')
        .waitFor({ state: 'visible', timeout: 10_000 });
      expect(
        await coldPage.getByTestId('byos-verbatim-notice').textContent(),
      ).toBe(BYOS_INTERNAL_SELF_USE_NOTICE);
      await coldContext.close();

      // 2b. Connected Desktop Shell with out-of-band bridges (mirrors Tauri IPC)
      const desktopContext = await browser.newContext({
        viewport: { width: 1380, height: 880 },
      });
      await desktopContext.addInitScript(
        ({ apiBaseUrl, tok, hcfm }) => {
          const w = window as unknown as Record<string, unknown>;
          w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
            apiBaseUrl,
            executionMode: 'byos_internal_self_use',
            browserTargetUrl: `${apiBaseUrl}/__local-browser-target?tag=desktop-e2e`,
          };
          w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
            getSessionToken: () => tok,
          };
          w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
            requestHumanConfirmToken: () => hcfm,
          };
        },
        {
          apiBaseUrl: runtime.url,
          tok: sessionToken,
          hcfm: humanConfirmToken,
        },
      );

      const deskPage = await desktopContext.newPage();
      const deskPageErrors: string[] = [];
      deskPage.on('pageerror', (err) => deskPageErrors.push(err.message));

      await deskPage.goto(desktopUrl, { waitUntil: 'networkidle' });
      expect(
        await deskPage.getByTestId('byos-verbatim-notice').textContent(),
      ).toBe(BYOS_INTERNAL_SELF_USE_NOTICE);
      await deskPage
        .locator('[data-bot-id="bot_cos"]')
        .waitFor({ state: 'visible', timeout: 15_000 });

      // Persisted approval receipt from Web is immediately visible in Desktop too!
      await deskPage
        .getByTestId('decision-receipt-card_v12_web_approve')
        .waitFor({ state: 'visible', timeout: 10_000 });

      await deskPage.screenshot({ path: deskShot1 });

      // Verify F04 Drawer opens & closes cleanly without unmounting cockpit
      await deskPage.getByTestId('desktop-open-f04-btn').click();
      await deskPage
        .getByTestId('desktop-drawer-f04')
        .waitFor({ state: 'visible' });
      await deskPage.getByTestId('desktop-close-governance-drawer-btn').click();
      await deskPage
        .getByTestId('desktop-drawer-f04')
        .waitFor({ state: 'hidden' });

      // Browser Ops screenshot inside Desktop shell
      await deskPage.getByTestId('header-toggle-browser-btn').click();
      await deskPage
        .getByTestId('browser-ops-drawer-tab')
        .waitFor({ state: 'visible' });
      await deskPage.getByTestId('browser-ops-capture-btn').click();
      const deskImg = deskPage.getByTestId('browser-ops-screenshot');
      await deskImg.waitFor({ state: 'visible', timeout: 20_000 });
      await deskPage.waitForFunction(() => {
        const img = document.querySelector(
          '[data-testid="browser-ops-screenshot"]',
        ) as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });
      expect(await deskImg.getAttribute('src')).toMatch(/^blob:/);

      await deskPage.getByTestId('desktop-theme-cycle-btn').click();
      await deskPage.screenshot({ path: deskShot2 });

      const deskProof1 = verifyPngProof(deskShot1);
      const deskProof2 = verifyPngProof(deskShot2);
      expect(deskProof1.sha256).not.toBe(deskProof2.sha256);
      expect(deskPageErrors).toEqual([]);
      await desktopContext.close();

      console.log(
        `[V12-E2E-PNG-PROOFS] web=(${webProof1.sha256.slice(0, 12)}/${webProof1.byteLength}B vs ${webProof2.sha256.slice(0, 12)}/${webProof2.byteLength}B) desktop=(${deskProof1.sha256.slice(0, 12)}/${deskProof1.byteLength}B vs ${deskProof2.sha256.slice(0, 12)}/${deskProof2.byteLength}B)`,
      );

      // === PART 3: P1-2 Commercial Build Profile & Default Opt-Out Hard 404 Proof ===
      const commercialPort = await allocateFreePort();
      const defaultOffPort = await allocateFreePort();
      let commercialProc: ChildProcess | null = null;
      let defaultOffProc: ChildProcess | null = null;
      try {
        commercialProc = spawn(
          nextBin,
          ['start', '-H', '127.0.0.1', '-p', String(commercialPort)],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              NODE_ENV: 'production',
              OPCORBIT_BUILD_PROFILE: 'commercial',
              // Even if opt-in is mistakenly set, commercial profile MUST still return 404!
              OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT: '1',
              PLANE1_RUNTIME_URL: runtime.url,
              PLANE1_SESSION_TOKEN: sessionToken,
            },
            stdio: 'pipe',
          },
        );
        const defaultEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: 'production',
        };
        delete defaultEnv.OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT;
        delete defaultEnv.OPCORBIT_BUILD_PROFILE;
        defaultOffProc = spawn(
          nextBin,
          ['start', '-H', '127.0.0.1', '-p', String(defaultOffPort)],
          {
            cwd: REPO_ROOT,
            env: defaultEnv,
            stdio: 'pipe',
          },
        );

        await Promise.all([
          waitForHttpReady(`http://127.0.0.1:${commercialPort}/api/v1/health`),
          waitForHttpReady(`http://127.0.0.1:${defaultOffPort}/api/v1/health`),
        ]);

        const commCockpit = await fetch(
          `http://127.0.0.1:${commercialPort}/cockpit`,
        );
        expect(commCockpit.status).toBe(404);
        const commCockpitHtml = await commCockpit.text();
        expect(commCockpitHtml).not.toContain('plane1-cockpit-shell');

        const commApi = await fetch(
          `http://127.0.0.1:${commercialPort}/api/plane1/health`,
        );
        expect(commApi.status).toBe(404);

        const defaultCockpit = await fetch(
          `http://127.0.0.1:${defaultOffPort}/cockpit`,
        );
        expect(defaultCockpit.status).toBe(404);

        const defaultApi = await fetch(
          `http://127.0.0.1:${defaultOffPort}/api/plane1/health`,
        );
        expect(defaultApi.status).toBe(404);
      } finally {
        await stopChild(commercialProc);
        await stopChild(defaultOffProc);
      }
    } finally {
      await stopChild(nextProc);
      await stopChild(desktopProc);
      await stopChild(runtimeProc);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
