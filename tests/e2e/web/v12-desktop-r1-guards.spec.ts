/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-Chromium Playwright Regression Spec for PR #2 R1 Desktop Fixes:
 * - P1-01: C01 revoke wipes in-memory Bearer token/session/auth state & blocks F04 /api/v1/artifacts requests (count === 0)
 * - P1-02: Formal BYOK switch rejected on Wave 0 401 + clearClientCache -> 0 formal banner, 1 verbatim 54-char BYOS banner, session cleared, error shown
 * - P1-03: F04 & F05 drawers NEVER occlude any of the 54/54 BYOS characters at both 980px and 1380px viewports (drawerRect.top >= bannerRect.bottom)
 * - P2-01: Trailing-slash loopback origin (`http://127.0.0.1:3000/`) normalizes cleanly for F04 auth & DELETE /api/v1/session sign-out
 * - P2-02: Switching backend origin mid-login resets loginPending immediately (button never stuck disabled)
 * - P2-04: F04 Cmd+K quick palette opens without unmounting F04, preserves IME input, and restores focus on Escape
 * - P2-05: Typing in login modal triggers 0 redundant Plane 1 hydration GET requests
 */

import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BYOS_54_CHAR_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';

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
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status > 0 && res.status < 500) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function assertZeroByosOcclusion(page: Page, drawerTestId: string): Promise<void> {
  const metrics = await page.evaluate(
    ({ expectedNotice, drawerId }) => {
      const topBar = document.querySelector<HTMLElement>(
        '[data-testid="byos-persistent-top-bar"]',
      );
      const notice = document.querySelector<HTMLElement>(
        '[data-testid="byos-verbatim-notice"]',
      );
      const drawerBackdrop = document.querySelector<HTMLElement>(
        `[data-testid="${drawerId}"]`,
      );
      const drawerPanel = drawerBackdrop?.querySelector<HTMLElement>(
        '.desktop-overlay-drawer',
      );
      if (!topBar || !notice || !drawerBackdrop || !drawerPanel) {
        return { ok: false, reason: 'missing_elements' };
      }

      const text = (notice.textContent ?? '').trim();
      const bannerRect = topBar.getBoundingClientRect();
      const backdropRect = drawerBackdrop.getBoundingClientRect();
      const drawerRect = drawerPanel.getBoundingClientRect();

      const textNode = Array.from(notice.childNodes).find(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0,
      );
      if (!textNode) {
        return { ok: false, reason: 'missing_text_node' };
      }

      let occludedChars = 0;
      const totalChars = text.length;
      const range = document.createRange();
      for (let i = 0; i < totalChars; i += 1) {
        range.setStart(textNode, i);
        range.setEnd(textNode, i + 1);
        const rect = range.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hitsDrawer =
          cx >= drawerRect.left &&
          cx <= drawerRect.right &&
          cy >= drawerRect.top &&
          cy <= drawerRect.bottom;
        const hitsBackdrop =
          cx >= backdropRect.left &&
          cx <= backdropRect.right &&
          cy >= backdropRect.top &&
          cy <= backdropRect.bottom;
        const topEl = document.elementFromPoint(cx, cy);
        const coveredByDrawer =
          topEl !== null && drawerBackdrop.contains(topEl);
        if (hitsDrawer || hitsBackdrop || coveredByDrawer) {
          occludedChars += 1;
        }
      }

      return {
        ok: true,
        textMatches: text === expectedNotice,
        totalChars,
        occludedChars,
        bannerBottom: bannerRect.bottom,
        backdropTop: backdropRect.top,
        drawerTop: drawerRect.top,
      };
    },
    { expectedNotice: BYOS_54_CHAR_NOTICE, drawerId: drawerTestId },
  );

  expect(metrics.ok).toBe(true);
  if (metrics.ok) {
    expect(metrics.textMatches).toBe(true);
    expect(metrics.totalChars).toBe(54);
    expect(metrics.occludedChars).toBe(0);
    expect(metrics.backdropTop!).toBeGreaterThanOrEqual(metrics.bannerBottom! - 0.5);
    expect(metrics.drawerTop!).toBeGreaterThanOrEqual(metrics.bannerBottom! - 0.5);
  }
}

async function assertSingleVisibleByosNotice(page: Page): Promise<void> {
  const notice = page.getByTestId('byos-verbatim-notice');
  await expect(page.getByText(BYOS_54_CHAR_NOTICE, { exact: true })
    .filter({ visible: true })).toHaveCount(1);
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText(BYOS_54_CHAR_NOTICE);
  const visibleCharacters = await notice.evaluate((element) => {
    const text = element.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE) return 0;

    const range = document.createRange();
    let visible = 0;
    for (let i = 0; i < text.textContent!.length; i += 1) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const rect = range.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (rect.width > 0 && rect.height > 0 &&
          rect.left >= 0 && rect.right <= window.innerWidth &&
          rect.top >= 0 && rect.bottom <= window.innerHeight && element.contains(hit)) {
        visible += 1;
      }
    }
    return visible;
  });
  expect(visibleCharacters).toBe(54);
}

test.describe('Desktop R1 Guards (P1-01, P1-02, P1-03, P2-01..P2-05)', () => {
  let previewProc: ChildProcess | null = null;
  let desktopUrl = '';

  test.beforeAll(async () => {
    const port = await allocateFreePort();
    desktopUrl = `http://127.0.0.1:${port}`;
    previewProc = spawn(
      'pnpm',
      ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      {
        cwd: path.join(REPO_ROOT, 'apps', 'desktop'),
        stdio: 'ignore',
      },
    );
    await waitForHttpReady(desktopUrl);
  });

  test.afterAll(async () => {
    if (previewProc && !previewProc.killed) {
      previewProc.kill('SIGTERM');
    }
  });

  test('Issue #9: one unobscured 54-character BYOS notice in ready and fail-closed views', async ({ page }) => {
    let state: 'ready' | 'unavailable' | 'missing-mode' | 'invalid-mode' | 'readonly' = 'ready';
    await page.addInitScript((apiBaseUrl) => {
      const w = window as unknown as Record<string, unknown>;
      w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = { apiBaseUrl };
      w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => 'mock-session' };
    }, desktopUrl);

    await page.route(`${desktopUrl}/api/plane1/**`, (route) => {
      const pathname = new URL(route.request().url()).pathname;
      switch (pathname) {
        case '/api/plane1/health':
          if (state === 'unavailable') return route.fulfill({ status: 503, json: { ok: false } });
          if (state === 'readonly') {
            return route.fulfill({ json: {
              ok: true,
              plane: 'plane1',
              executionMode: 'byos_internal_self_use',
              ip01: {
                deploymentId: 'preview-01',
                state: 'readonly_pending_verification',
                reason: 'audit_integrity_unverified',
                bootGeneration: 1,
                channels: ['offline-stub'],
                mode: 'byos_internal_self_use',
                notice: BYOS_54_CHAR_NOTICE,
                retryInterceptionSupported: false,
                externalCustomerDeliveryBlocked: true,
              },
            } });
          }
          return route.fulfill({ json: {
            ok: true,
            wiredPackages: [],
            executionMode: state === 'missing-mode' ? undefined
              : state === 'invalid-mode' ? 'unrecognized' : 'byos_internal_self_use',
          } });
        case '/api/plane1/bots': return route.fulfill({ json: { bots: [], engines: [] } });
        case '/api/plane1/worktrees': return route.fulfill({ json: { worktrees: [] } });
        case '/api/plane1/quota': return route.fulfill({ json: { buckets: [] } });
        case '/api/plane1/decisions': return route.fulfill({ json: { decisions: [] } });
        default: return route.fulfill({ json: { browserOps: {
          currentUrl: null,
          pageTitle: 'idle',
          status: 'idle',
          screenshotUrl: null,
          capturedAt: null,
          actionTrace: [],
          pendingIrreversibleAction: null,
        } } });
      }
    });

    for (const width of [980, 1380]) {
      await page.setViewportSize({ width, height: 820 });
      state = 'ready';
      await page.goto(desktopUrl, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
      await expect(page.getByTestId('desktop-status-banner')).toHaveCount(0);
      await expect(page.getByTestId('byos-boundary-banner')).toHaveCount(0);
      await assertSingleVisibleByosNotice(page);

      state = 'unavailable';
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.getByTestId('desktop-status-banner')).toContainText('HTTP 503');
      await expect(page.getByTestId('byos-boundary-banner')).toHaveCount(0);
      await assertSingleVisibleByosNotice(page);

      for (const malformed of ['missing-mode', 'invalid-mode'] as const) {
        state = malformed;
        await page.reload({ waitUntil: 'networkidle' });
        await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
        await assertSingleVisibleByosNotice(page);
      }

      state = 'readonly';
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: '只读待核' })).toBeVisible();
      await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
      await expect(page.getByTestId('composer-textarea')).toHaveCount(0);
      await expect(page.getByTestId('ip01-gate-notice')).toHaveText(BYOS_54_CHAR_NOTICE);
      await expect(page.getByTestId('ip01-gate-notice')).toBeHidden();
      await assertSingleVisibleByosNotice(page);

      await page.getByTestId('desktop-open-f04-btn').click();
      await expect(page.getByTestId('desktop-drawer-f04')).toBeVisible();
      await assertZeroByosOcclusion(page, 'desktop-drawer-f04');
    }
  });

  test('PR #16 P1: ordinary workspace preserves unsent composer draft across offline to online reconnect', async ({ page }) => {
    await page.addInitScript((apiBaseUrl) => {
      const w = window as unknown as Record<string, unknown>;
      w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = { apiBaseUrl };
      w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = { getSessionToken: () => 'mock-session' };
    }, desktopUrl);

    let healthFails = false;
    await page.route(`${desktopUrl}/api/plane1/**`, (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/plane1/health') {
        if (healthFails) return route.fulfill({ status: 503, json: { ok: false } });
        return route.fulfill({ json: { ok: true, wiredPackages: [], executionMode: 'byos_internal_self_use' } });
      }
      if (pathname === '/api/plane1/bots') return route.fulfill({ json: { bots: [], engines: [] } });
      if (pathname === '/api/plane1/worktrees') return route.fulfill({ json: { worktrees: [] } });
      if (pathname === '/api/plane1/quota') return route.fulfill({ json: { buckets: [] } });
      if (pathname === '/api/plane1/decisions') return route.fulfill({ json: { decisions: [] } });
      return route.fulfill({ json: { browserOps: {
        currentUrl: null, pageTitle: 'idle', status: 'idle', screenshotUrl: null,
        capturedAt: null, actionTrace: [], pendingIrreversibleAction: null,
      } } });
    });

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    const composer = page.getByTestId('composer-textarea');
    await composer.fill('Unsent ordinary draft before offline-online toggle');
    await expect(composer).toHaveValue('Unsent ordinary draft before offline-online toggle');

    const rechecked = page.waitForResponse((res) => res.url().includes('/api/plane1/health?reconnect=1'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });
    expect((await rechecked).status()).toBe(200);
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect(composer).toHaveValue('Unsent ordinary draft before offline-online toggle');

    // Negative control: if health actually fails closed on reconnect, cockpit still unmounts safely.
    healthFails = true;
    const failed = page.waitForResponse((res) => res.url().includes('/api/plane1/health?reconnect=1'));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await failed).status()).toBe(503);
    await expect(page.getByTestId('plane1-cockpit-shell')).toHaveCount(0);
  });

  test('Issue #9: a standalone host gate keeps its error and skips the repeated notice', async ({ page }) => {
    await page.setViewportSize({ width: 980, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    const stage = page.getByTestId('desktop-stage-scroll');
    await expect(stage.getByTestId('desktop-plane1-offline-state')).toBeVisible();
    // Exercise the embedding boundary with a standalone gate that uses its own markup.
    await stage.evaluate((element, notice) => {
      const gate = document.createElement('section');
      gate.setAttribute('role', 'alert');
      const error = document.createElement('h2');
      error.textContent = '运行时缺少权威执行模式';
      const copy = document.createElement('p');
      copy.textContent = notice;
      gate.append(error, copy);
      element.append(gate);
    }, BYOS_54_CHAR_NOTICE);
    const gate = stage.getByRole('alert');
    await expect(gate).toContainText('运行时缺少权威执行模式');
    await expect(gate).toBeVisible();
    const gateNotice = gate.getByText(BYOS_54_CHAR_NOTICE, { exact: true });
    await expect(gateNotice).toBeHidden();
    await assertSingleVisibleByosNotice(page);

    // The first leaf remains the duplicate when later content quotes the same text.
    await stage.evaluate((element, notice) => {
      const quote = document.createElement('p');
      quote.dataset.testid = 'later-notice-quote';
      quote.textContent = notice;
      element.append(quote);
    }, BYOS_54_CHAR_NOTICE);
    await expect(stage.getByTestId('later-notice-quote')).toBeVisible();
    await expect(gateNotice).toBeHidden();
  });

  test.describe('Issue #9: stage 01 embedded notice regressions', () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 980, height: 820 });
      await page.goto(desktopUrl, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('desktop-plane1-offline-state')).toBeVisible();
    });

    test('reviewer keeps the report quote below the marked gate notice', async ({ page }) => {
      const stage = page.getByTestId('desktop-stage-scroll');
      await stage.evaluate((element, notice) => {
        const reviewer = document.createElement('main');
        const gateNotice = document.createElement('div');
        gateNotice.dataset.testid = 'ip01-gate-notice';
        const copy = document.createElement('span');
        copy.textContent = notice;
        gateNotice.append(copy);
        const report = document.createElement('section');
        const quote = document.createElement('p');
        quote.dataset.testid = 'reviewer-report-quote';
        quote.textContent = notice;
        report.append(quote);
        reviewer.append(gateNotice, report);
        element.append(reviewer);
      }, BYOS_54_CHAR_NOTICE);

      await expect(stage.getByTestId('reviewer-report-quote')).toBeVisible();
      await expect(stage.getByTestId('ip01-gate-notice')).toBeHidden();
      await expect(page.getByTestId('byos-verbatim-notice')).toHaveText(BYOS_54_CHAR_NOTICE);
    });

    test('preserves distinct boundary and gate notices', async ({ page }) => {
      const stage = page.getByTestId('desktop-stage-scroll');
      await stage.evaluate((element) => {
        const boundary = document.createElement('header');
        boundary.dataset.testid = 'byos-boundary-banner';
        boundary.dataset.executionMode = 'byok';
        const copy = document.createElement('span');
        copy.dataset.testid = 'byos-boundary-notice-text';
        copy.textContent = '企业 BYOK 正式受控通道';
        boundary.append(copy);
        const gateNotice = document.createElement('div');
        gateNotice.dataset.testid = 'ip01-gate-notice';
        gateNotice.textContent = '运行时缺少权威执行模式';
        element.append(boundary, gateNotice);
      });

      await expect(stage.getByTestId('byos-boundary-notice-text')).toBeVisible();
      await expect(stage.getByTestId('ip01-gate-notice')).toBeVisible();
      await assertSingleVisibleByosNotice(page);
    });

    test('owner keeps a quote inside the wrapped cockpit shell', async ({ page }) => {
      const stage = page.getByTestId('desktop-stage-scroll');
      await stage.evaluate((element, notice) => {
        const ownerHost = document.createElement('div');
        const shell = document.createElement('div');
        shell.dataset.testid = 'plane1-cockpit-shell';
        const quote = document.createElement('p');
        quote.dataset.testid = 'owner-cockpit-quote';
        quote.textContent = notice;
        shell.append(quote);
        ownerHost.append(shell);
        element.append(ownerHost);
      }, BYOS_54_CHAR_NOTICE);

      await expect(stage.getByTestId('owner-cockpit-quote')).toBeVisible();
      await expect(page.getByTestId('byos-verbatim-notice')).toHaveText(BYOS_54_CHAR_NOTICE);
    });
  });

  test('P1-03: 54/54 BYOS characters have 0 occlusion under F04 and F05 drawers at both 980px and 1380px', async ({
    page,
  }) => {
    for (const width of [980, 1380]) {
      await page.setViewportSize({ width, height: 820 });
      await page.goto(desktopUrl, { waitUntil: 'networkidle' });

      await page.getByTestId('desktop-open-f04-btn').click();
      await expect(page.getByTestId('desktop-drawer-f04')).toBeVisible();
      await assertZeroByosOcclusion(page, 'desktop-drawer-f04');
      await page.getByTestId('desktop-close-governance-drawer-btn').click();
      await expect(page.getByTestId('desktop-drawer-f04')).toHaveCount(0);

      await page.getByTestId('desktop-open-f05-btn').click();
      await expect(page.getByTestId('desktop-drawer-f05')).toBeVisible();
      await assertZeroByosOcclusion(page, 'desktop-drawer-f05');
      await page.getByTestId('desktop-close-governance-drawer-btn').click();
      await expect(page.getByTestId('desktop-drawer-f05')).toHaveCount(0);
    }
  });

  test('P1-01, P1-02, P2-01, P2-02, P2-04, P2-05: C01 wipe, BYOK 401 fail-closed, origin normalization, origin-switch reset, F04 Cmd+K focus, and stable Plane 1 hydration', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49888';
    let plane1GetCount = 0;
    let revokeCount = 0;
    let artifactsAfterRevoke = 0;
    let deleteSessionCount = 0;
    let delayLoginMs = 0;

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byos_internal_self_use',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=test`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_test_desktop_guards_123456',
        };
      },
      { p1Url: plane1Origin },
    );

    // Mock Plane 1 local runtime
    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        plane1GetCount += 1;
      }
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: 'byos_internal_self_use',
            wiredPackages: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', role: 'Chief of Staff', pendingDecisionCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, worktrees: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, decisions: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, botId: 'bot_cos', messages: [], sessions: [] }),
        });
        return;
      }
      if (pathname.includes('/browser-ops/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode') {
        if (req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              executionMode: 'byos_internal_self_use',
              formalExecutorReady: { byok: true, n1x_vllm: false },
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, executionMode: 'byok' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });

    // Mock Wave 0 Control Plane on 127.0.0.1:3000 & 127.0.0.1:3195
    await page.route(/^http:\/\/127\.0\.0\.1:(3000|3195)\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, status: 'ok' }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        if (delayLoginMs > 0) {
          await new Promise((r) => setTimeout(r, delayLoginMs));
        }
        const postBody = req.postDataJSON() as { executionMode?: string; action?: string };
        // P1-02: switching to byok returns 401 + clearClientCache: true
        if (postBody.executionMode === 'byok') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'SESSION_EXPIRED_REAUTH_REQUIRED',
              message: 'Wave 0 控制面拒绝 BYOK 切换并要求清缓存重登',
              clearClientCache: true,
            }),
          });
          return;
        }
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              sessionToken: 'tok_wave0_live_test_abcdef123456',
              sessionId: 'sess_wave0_001',
              executionMode: 'byos_internal_self_use',
              actor: {
                actorId: 'approver_a',
                tenantId: 'tenant_synth_001',
                role: 'opportunity_approver',
                authorizedProjectIds: ['proj_synth_pilot_a'],
              },
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'DELETE') {
        deleteSessionCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      if (url.pathname === '/control/v1/revoke' && req.method() === 'POST') {
        revokeCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            commandId: 'cmd_c01_test_001',
            newControlEpoch: 3,
            policyEpoch: 3,
            effectiveAt: new Date().toISOString(),
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/artifacts' && req.method() === 'GET') {
        if (revokeCount > 0) {
          artifactsAfterRevoke += 1;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              artifacts: [
                {
                  artifactId: 'art_alpha_visible_001',
                  releaseId: 'rel_alpha_001',
                  version: 2,
                  approvalStatus: 'approved',
                },
              ],
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 404, body: '{}' });
    });

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    // Wait briefly for initial hydration to settle, then snapshot Plane 1 GET count
    await page.waitForTimeout(200);
    const plane1GetsBeforeTyping = plane1GetCount;

    // P2-01 + P2-05: Open login modal, type trailing-slash origin & 5 chars passcode -> 0 extra Plane 1 GETs!
    await page.getByTestId('masthead-auth-trigger').click();
    const modal = page.getByTestId('desktop-relogin-modal');
    await expect(modal).toBeVisible();
    const urlInput = modal.locator('input').nth(0);
    await urlInput.fill('http://127.0.0.1:3000/');
    const passcodeInput = modal.locator('input[type="password"]');
    await passcodeInput.type('abcde');
    await page.waitForTimeout(150);
    expect(plane1GetCount).toBe(plane1GetsBeforeTyping);

    // Sign in with trailing-slash draft -> normalized origin matches F04 & sign-out DELETE!
    await modal.locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');

    // Open F04 -> recognizes authenticated state even though draft had trailing slash (P2-01)
    await page.getByTestId('desktop-open-f04-btn').click();
    await expect(page.getByTestId('f04-server-binding-status')).toContainText('已连接权威服务');

    // P2-04: Type IME note inside F04, test BOTH button click AND real keyboard Meta+K + elementFromPoint hit test!
    const imeInput = page.locator('#f04-chinese-ime-input');
    await imeInput.fill('复核意见保留测试');
    await page.getByRole('button', { name: '打开 Cmd+K 快捷面板测试焦点恢复' }).click();
    await expect(page.getByTestId('desktop-command-palette-modal')).toBeVisible();
    await expect(page.getByTestId('desktop-drawer-f04')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('desktop-command-palette-modal')).toHaveCount(0);
    await expect(imeInput).toHaveValue('复核意见保留测试');

    // Real keyboard Meta+K while focused in F04 IME input at 1380px -> opens z-index 80 desktop modal (NOT occluded global z-index 50 palette!)
    await page.setViewportSize({ width: 1380, height: 820 });
    await imeInput.focus();
    await page.keyboard.press('Meta+k');
    await expect(page.getByTestId('desktop-command-palette-modal')).toBeVisible();
    await expect(page.getByTestId('command-palette')).toHaveCount(0);
    const paletteInput = page.getByTestId('desktop-command-palette-input');
    await expect(paletteInput).toBeFocused();
    const hitCheck = await page.evaluate(() => {
      const input = document.querySelector<HTMLElement>(
        '[data-testid="desktop-command-palette-input"]',
      );
      const modalEl = document.querySelector<HTMLElement>(
        '[data-testid="desktop-command-palette-modal"]',
      );
      const drawerEl = document.querySelector<HTMLElement>(
        '[data-testid="desktop-drawer-f04"]',
      );
      if (!input || !modalEl || !drawerEl) return { ok: false };
      const r = input.getBoundingClientRect();
      const topEl = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2,
      );
      return {
        ok: true,
        hitsModal: topEl !== null && modalEl.contains(topEl),
        hitsDrawer: topEl !== null && drawerEl.contains(topEl),
      };
    });
    expect(hitCheck).toEqual({ ok: true, hitsModal: true, hitsDrawer: false });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('desktop-command-palette-modal')).toHaveCount(0);
    await expect(imeInput).toBeFocused();
    await expect(imeInput).toHaveValue('复核意见保留测试');

    // Close F04 and test P2-01 sign-out DELETE fires with normalized origin
    await page.getByTestId('desktop-close-governance-drawer-btn').click();
    await page.getByTestId('desktop-signout-btn').click();
    await expect.poll(() => deleteSessionCount).toBe(1);

    // Re-authenticate for P1-02 test (BYOK switch -> Wave 0 returns 401 + clearClientCache: true)
    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');

    await page.getByLabel('运行路径选择').selectOption('byok');
    await expect(page.getByTestId('execution-mode-reauth-dialog')).toBeVisible();
    await page.getByRole('button', { name: '确认再授权并切换' }).click();

    // P1-02 Assertions: 0 formal banner, 1 verbatim 54-char BYOS banner, session cleared, error notice visible!
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(page.getByTestId('desktop-status-banner')).toContainText('拒绝');

    // Re-authenticate for P1-01 test (C01 revoke wipes session + blocks F04 /api/v1/artifacts requests === 0)
    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');

    await page.getByTestId('desktop-c01-revoke-btn').click();
    await expect.poll(() => revokeCount).toBe(1);
    // Must exit authenticated state immediately
    await expect(page.getByTestId('masthead-auth-trigger')).not.toContainText('已认证');
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);

    // Open F04 drawer after C01 revoke -> /api/v1/artifacts request count strictly 0 & save button disabled!
    await page.getByTestId('desktop-open-f04-btn').click();
    await page.waitForTimeout(250);
    expect(artifactsAfterRevoke).toBe(0);
    await expect(page.getByTestId('f04-save-btn')).toBeDisabled();
    await expect(page.getByTestId('f04-server-binding-status')).toContainText('未完成服务端认证');
    await page.getByTestId('desktop-close-governance-drawer-btn').click();

    // P2-02: Delayed login while switching origin 3000 -> 3195 immediately resets loginPending
    delayLoginMs = 400;
    await page.getByTestId('masthead-auth-trigger').click();
    const relogin2 = page.getByTestId('desktop-relogin-modal');
    await relogin2.locator('input[type="password"]').fill('slowpass');
    const submitBtn = relogin2.locator('button[type="submit"]');
    await submitBtn.click();
    await expect(submitBtn).toBeDisabled();
    await relogin2.locator('input').nth(0).fill('http://127.0.0.1:3195');
    await expect(submitBtn).toBeEnabled();
    await page.waitForTimeout(500);
    await expect(submitBtn).toBeEnabled();
  });

  test('P1-01 Dual-Order F04 Race: late GET ?mode=preview and /api/v1/artifacts responses after C01 revoke NEVER re-render content or stale artifacts', async ({
    page,
  }) => {
    const sampleContent = 'R2-TEST-ONLY-LATE-PREVIEW-CONTENT-LINE';
    const sampleSha = await (async () => {
      const cryptoMod = await import('node:crypto');
      return cryptoMod.createHash('sha256').update(sampleContent, 'utf8').digest('hex');
    })();

    const lateGates: {
      releasePreview: (() => void) | null;
      releaseList: (() => void) | null;
    } = {
      releasePreview: null,
      releaseList: null,
    };
    let holdPreview = false;
    let holdList = false;

    let currentEpoch = 2;

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, status: 'ok' }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              sessionToken: 'tok_race_test_001',
              sessionId: 'sess_race_001',
              executionMode: 'byos_internal_self_use',
              actor: {
                actorId: 'approver_a',
                tenantId: 'tenant_synth_001',
                role: 'opportunity_approver',
                authorizedProjectIds: ['proj_synth_pilot_a'],
              },
            },
            meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
          }),
        });
        return;
      }
      if (url.pathname === '/control/v1/revoke' && req.method() === 'POST') {
        currentEpoch += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            commandId: `cmd_c01_race_${currentEpoch}`,
            newControlEpoch: currentEpoch,
            policyEpoch: currentEpoch,
            effectiveAt: new Date().toISOString(),
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/artifacts' && req.method() === 'GET') {
        if (holdList) {
          await new Promise<void>((resolve) => {
            lateGates.releaseList = resolve;
          });
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                artifacts: [
                  {
                    artifactId: 'art_late_race_001',
                    releaseId: 'rel_late_race_001',
                    opportunityId: 'opp_alpha_001',
                    projectId: 'proj_synth_pilot_a',
                    version: 2,
                    sha256Digest: sampleSha,
                    byteLength: Buffer.byteLength(sampleContent, 'utf8'),
                    evidenceVersion: 1,
                    policyEpoch: currentEpoch,
                    approvalStatus: 'approved_internal_only',
                    createdAt: new Date().toISOString(),
                  },
                ],
              },
              meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
            }),
          });
        } catch {
          // Request already aborted by client AbortController (expected in Order A)
        }
        return;
      }
      if (
        url.pathname === '/api/v1/artifacts/art_late_race_001' &&
        req.method() === 'GET'
      ) {
        const isPreview = url.searchParams.get('mode') === 'preview';
        if (isPreview && holdPreview) {
          await new Promise<void>((resolve) => {
            lateGates.releasePreview = resolve;
          });
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            headers: { 'x-content-sha256': sampleSha },
            body: JSON.stringify({
              ok: true,
              data: {
                artifact: {
                  artifactId: 'art_late_race_001',
                  releaseId: 'rel_late_race_001',
                  opportunityId: 'opp_alpha_001',
                  projectId: 'proj_synth_pilot_a',
                  version: 2,
                  approvalStatus: 'approved_internal_only',
                  sha256Digest: sampleSha,
                  byteLength: Buffer.byteLength(sampleContent, 'utf8'),
                  evidenceVersion: 1,
                  policyEpoch: currentEpoch,
                  releaseEpoch: currentEpoch,
                },
                receipt: {
                  serverReleaseReceiptId: `rcpt_race_${currentEpoch}`,
                  serverReleasedSha256: sampleSha,
                  originalReleaseEpoch: currentEpoch,
                },
                contentUtf8: sampleContent,
              },
              meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
            }),
          });
        } catch {
          // Request already aborted by client AbortController (expected in Order A)
        }
        return;
      }
      if (
        url.pathname === '/api/v1/artifacts/art_late_race_001/verify-reopen' &&
        req.method() === 'POST'
      ) {
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                verification: {
                  artifactId: 'art_late_race_001',
                  releaseId: 'rel_late_race_001',
                  serverReleaseReceiptId: `rcpt_race_${currentEpoch}`,
                  serverReleasedSha256: sampleSha,
                  reopenedLocalSha256: sampleSha,
                  reopenedByteLength: Buffer.byteLength(sampleContent, 'utf8'),
                  verified: true,
                  verifiedAt: new Date().toISOString(),
                  currentReleaseEpoch: currentEpoch,
                },
              },
              meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
            }),
          });
        } catch {
          // Request aborted
        }
        return;
      }
      await route.fulfill({ status: 404, body: '{}' });
    });

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });

    const signIn = async () => {
      await page.getByTestId('masthead-auth-trigger').click();
      const modal = page.getByTestId('desktop-relogin-modal');
      await modal.locator('input[type="password"]').fill('pass123');
      await modal.locator('button[type="submit"]').click();
      await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    };

    // Order A: Keep F04 MOUNTED while C01 revoke completes BEFORE delayed GET ?mode=preview & delayed list resolve -> 0 content & 0 stale artifact!
    await signIn();
    await page.getByTestId('desktop-open-f04-btn').click();
    await expect(page.getByLabel('选择服务端不可变工件')).toContainText('art_late_race_001');
    await page.getByTestId('f04-save-btn').click();
    await expect(page.getByTestId('f04-server-binding-status')).toContainText('已连接权威服务');
    await expect(page.getByTestId('f04-artifact-panel')).toContainText('rel_late_race_001');

    // Close preview, arm delayed preview + delayed list, start reopen + list refresh
    await page.getByTestId('f04-close-btn').click();
    holdPreview = true;
    holdList = true;
    await page.getByRole('button', { name: /刷新授权工件/ }).click();
    await page.getByTestId('f04-reopen-btn').click();
    await expect.poll(() => lateGates.releasePreview !== null).toBe(true);
    await expect.poll(() => lateGates.releaseList !== null).toBe(true);

    // Execute C01 revoke while F04 stays MOUNTED, THEN release late responses
    await page.getByTestId('desktop-c01-revoke-btn').dispatchEvent('click');
    await expect(page.getByTestId('masthead-auth-trigger')).not.toContainText('已认证');
    lateGates.releasePreview?.();
    lateGates.releaseList?.();
    await page.waitForTimeout(300);

    await expect(page.getByTestId('f04-reopened-content')).toHaveCount(0);
    await expect(page.getByLabel('选择服务端不可变工件')).not.toContainText('art_late_race_001');
    await expect(page.getByTestId('f04-save-btn')).toBeDisabled();

    // Order B: Preview arrives first -> content visible -> C01 revoke completes -> content immediately cleared to 0!
    holdPreview = false;
    holdList = false;
    lateGates.releasePreview = null;
    lateGates.releaseList = null;
    await page.getByTestId('desktop-close-governance-drawer-btn').click();
    await signIn();
    await page.getByTestId('desktop-open-f04-btn').click();
    await expect(page.getByLabel('选择服务端不可变工件')).toContainText('art_late_race_001');
    await page.getByTestId('f04-save-btn').click();
    await expect(page.getByTestId('f04-artifact-panel')).toContainText('rel_late_race_001');
    await page.getByTestId('f04-close-btn').click();
    await page.getByTestId('f04-reopen-btn').click();
    await expect(page.getByTestId('f04-reopened-content')).toContainText(sampleContent);

    await page.getByTestId('desktop-c01-revoke-btn').dispatchEvent('click');
    await expect(page.getByTestId('masthead-auth-trigger')).not.toContainText('已认证');
    await expect(page.getByTestId('f04-reopened-content')).toHaveCount(0);
    await expect(page.getByTestId('f04-save-btn')).toBeDisabled();
  });

  test('P1-02 Zero Split-Brain + True Composer Freeze + No-Bootstrap Fail-Closed + P1-04 Visible Cockpit Error Alert', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49889';
    let wave0SessionMode = 'byos_internal_self_use';
    let wave0ModeSwitchCalls = 0;
    let plane1TurnCalls = 0;
    let readinessState = { byok: false, n1x_vllm: false };
    let delayReadinessMs = 0;
    let failStep2LocalMode = false;
    let failWave0Rollback = false;
    let browserPendingCleared = false;

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byos_internal_self_use',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=p102`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_p102_splitbrain_guard_12345',
        };
        w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
          requestHumanConfirmToken: async () => 'p1tkt.v1.mock.ticket',
        };
      },
      { p1Url: plane1Origin },
    );

    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            plane: 'plane1',
            executionMode: 'byos_internal_self_use',
            formalExecutorReady: readinessState,
            packagesWired: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'GET') {
        if (delayReadinessMs > 0) {
          await new Promise((r) => setTimeout(r, delayReadinessMs));
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: 'byos_internal_self_use',
            formalExecutorReady: readinessState,
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'POST') {
        if (failStep2LocalMode) {
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
              executionMode: 'byos_internal_self_use',
              message: '本地运行时第二步拒绝切换 BYOK（模拟竞态失效）',
            }),
          });
          return;
        }
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
            executionMode: 'byos_internal_self_use',
            message: '正式执行器未就绪',
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/turns' && req.method() === 'POST') {
        plane1TurnCalls += 1;
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, message: 'should never be called while frozen' }),
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', role: 'Chief of Staff', pendingDecisionCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, worktrees: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, decisions: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, botId: 'bot_cos', messages: [], sessions: [] }),
        });
        return;
      }
      if (pathname.endsWith('/preview')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: `${plane1Origin}/__local-browser-target`,
              pageTitle: 'Target',
              status: browserPendingCleared ? 'ready' : 'awaiting_confirmation',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: browserPendingCleared
                ? null
                : {
                    actionId: 'trc_stale_404_demo',
                    title: '放行 click (#delete-prod-btn)',
                    targetUrl: `${plane1Origin}/__local-browser-target`,
                    actionSummary: 'click #delete-prod-btn — irreversible',
                    riskNote: 'explicit_requireHumanConfirm',
                  },
            },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/browser-ops/issue_confirmation_receipt') {
        browserPendingCleared = true;
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            code: 'ERR_BROWSER_PENDING_ACTION_NOT_FOUND',
            message: '服务端待确认动作已失效或不存在（404）',
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              executionMode: wave0SessionMode,
              session: {
                sessionId: 'sess_p102_001',
                executionMode: wave0SessionMode,
                policyEpoch: 2,
                controlEpoch: 2,
              },
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as { executionMode?: string; passcode?: string };
        if (body.passcode) {
          wave0SessionMode = 'byos_internal_self_use';
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                sessionToken: 'tok_p102_wave0_abcdef123456',
                sessionId: 'sess_p102_001',
                executionMode: 'byos_internal_self_use',
                actor: {
                  actorId: 'approver_a',
                  tenantId: 'tenant_synth_001',
                  role: 'opportunity_approver',
                  authorizedProjectIds: ['proj_synth_pilot_a'],
                },
              },
              meta: { policyEpoch: 2, controlEpoch: 2 },
            }),
          });
          return;
        }
        // Mode switch call
        if (failWave0Rollback && body.executionMode === 'byos_internal_self_use') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, message: 'rollback failed' }),
          });
          return;
        }
        wave0ModeSwitchCalls += 1;
        wave0SessionMode = body.executionMode ?? wave0SessionMode;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { executionMode: wave0SessionMode },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    // Sign into Wave 0
    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');

    // ① & ②: Local formalExecutorReady is false -> trying BYOK & N1X makes 0 Wave 0 switch calls (ZERO split-brain!)
    for (const mode of ['byok', 'n1x_vllm'] as const) {
      await page.getByLabel('运行路径选择').selectOption(mode);
      await page.getByRole('button', { name: '确认再授权并切换' }).click();
      await expect(page.getByTestId('desktop-status-banner')).toContainText('尚未就绪');
      expect(wave0SessionMode).toBe('byos_internal_self_use');
      expect(wave0ModeSwitchCalls).toBe(0);
      await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
      await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    }

    // ③: During delayed switch, composer textarea is hard-disabled, cannot be focused via Tab, and Enter produces 0 /api/plane1/turns calls!
    const composer = page.getByTestId('composer-textarea');
    await composer.fill('attempt send during freeze');
    delayReadinessMs = 600;
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(composer).toBeDisabled();
    await page.keyboard.press('Tab');
    const focusedComposerDuringFreeze = await composer.evaluate(
      (el) => document.activeElement === el,
    );
    expect(focusedComposerDuringFreeze).toBe(false);
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(0);
    await expect(composer).toBeEnabled({ timeout: 3000 });
    delayReadinessMs = 0;

    // P1-04 / Grok P2-4: Visible role="alert" cockpit error when Browser Ops confirmation returns 404, and refreshed authoritative state clears stale card!
    await page.getByTestId('header-toggle-browser-btn').click();
    await expect(page.getByTestId('browser-irreversible-gate')).toBeVisible();
    await page.getByTestId('browser-irreversible-approve-btn').click();
    await expect(page.getByTestId('cockpit-error-alert')).toBeVisible();
    await expect(page.getByTestId('cockpit-error-alert')).toHaveAttribute('role', 'alert');
    await expect(page.getByTestId('cockpit-error-alert')).toContainText('404');
    await expect(page.getByTestId('browser-irreversible-gate')).toHaveCount(0);

    // ⑤: Pre-check passes (byok: true), Wave 0 switches, Step 2 local POST returns 409 & Wave 0 rollback fails -> wipes session + locks composer!
    readinessState = { byok: true, n1x_vllm: false };
    failStep2LocalMode = true;
    failWave0Rollback = true;
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(composer).toBeDisabled();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    expect(plane1TurnCalls).toBe(0);
  });

  test('P1-02 (④): Without local Plane 1 bootstrap, Wave 0 only NEVER flips banner to formal N1X or mutates Wave 0 session', async ({
    page,
  }) => {
    let wave0SwitchCalls = 0;
    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as { passcode?: string };
        if (body.passcode) {
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                sessionToken: 'tok_nobootstrap_abcdef123456',
                sessionId: 'sess_noboot_001',
                executionMode: 'byos_internal_self_use',
                actor: {
                  actorId: 'approver_a',
                  tenantId: 'tenant_synth_001',
                  role: 'opportunity_approver',
                  authorizedProjectIds: ['proj_synth_pilot_a'],
                },
              },
              meta: { policyEpoch: 2, controlEpoch: 2 },
            }),
          });
          return;
        }
        wave0SwitchCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { executionMode: 'n1x_vllm' } }),
        });
        return;
      }
      await route.fulfill({ status: 404, body: '{}' });
    });

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('desktop-plane1-offline-state')).toBeVisible();

    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');

    await page.getByLabel('运行路径选择').selectOption('n1x_vllm');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();

    expect(wave0SwitchCalls).toBe(0);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('desktop-status-banner')).toContainText('未连通');
  });

  test('P1-02 R3 + Grok P2-1/P2-2: Unknown Step 1/2 readback adjudication (0 false rollback), re-login local mode sync, and stable top-bar banner after turns/bot switch', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49891';
    let wave0SessionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' =
      'byos_internal_self_use';
    let localServerMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' =
      'byos_internal_self_use';
    let wave0PostSwitchCalls: Array<string> = [];
    let wave0LoginModes: Array<string> = [];
    let plane1TurnCalls = 0;

    let dropNextStep1ResponseAfterCommit = false;
    let dropNextStep2ResponseAfterCommit = false;
    let failNextWave0Compensation = false;

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byos_internal_self_use',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=p102-r3`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_p102_r3_readback_001',
        };
        w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
          requestHumanConfirmToken: async () => 'p1tkt.v1.mock.r3',
        };
      },
      { p1Url: plane1Origin },
    );

    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            plane: 'plane1',
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
            packagesWired: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
        };
        // Commit locally first (exact mirror of Plane1RuntimeServer)
        localServerMode = body.executionMode;
        if (dropNextStep2ResponseAfterCommit) {
          dropNextStep2ResponseAfterCommit = false;
          await route.abort('connectionreset');
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/turns' && req.method() === 'POST') {
        plane1TurnCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: 'event: turn_started\ndata: {"runId":"run_r3_1"}\n\nevent: byos\ndata: {"event":{"type":"text_delta","delta":"ack"}}\n\n',
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [
              { id: 'bot_cos', name: 'CoS', role: 'Chief of Staff', pendingDecisionCount: 0 },
              { id: 'bot_eng', name: 'Eng', role: 'Engineer', pendingDecisionCount: 0 },
            ],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: { active: false, ownerBotId: null, ownerBotName: null, runId: null },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, worktrees: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, decisions: [] }),
        });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, botId: 'bot_cos', messages: [], sessions: [] }),
        });
        return;
      }
      if (pathname.endsWith('/preview')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              executionMode: wave0SessionMode,
              session: {
                sessionId: 'sess_p102_r3',
                executionMode: wave0SessionMode,
                policyEpoch: 2,
                controlEpoch: 2,
              },
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode?: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
          passcode?: string;
        };
        if (body.passcode) {
          const requestedMode = body.executionMode ?? 'byos_internal_self_use';
          wave0LoginModes.push(requestedMode);
          wave0SessionMode = requestedMode;
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                sessionToken: 'tok_p102_r3_wave0_001',
                sessionId: 'sess_p102_r3',
                executionMode: wave0SessionMode,
                actor: {
                  actorId: 'approver_a',
                  tenantId: 'tenant_synth_001',
                  role: 'opportunity_approver',
                  authorizedProjectIds: ['proj_synth_pilot_a'],
                },
              },
              meta: { policyEpoch: 2, controlEpoch: 2 },
            }),
          });
          return;
        }
        const target = body.executionMode ?? wave0SessionMode;
        wave0PostSwitchCalls.push(target);
        if (failNextWave0Compensation && target === 'byos_internal_self_use') {
          failNextWave0Compensation = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, message: 'simulated rollback 500' }),
          });
          return;
        }
        wave0SessionMode = target;
        if (dropNextStep1ResponseAfterCommit) {
          dropNextStep1ResponseAfterCommit = false;
          await route.abort('connectionreset');
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { executionMode: wave0SessionMode },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    const signIn = async () => {
      await page.getByTestId('masthead-auth-trigger').click();
      const modal = page.getByTestId('desktop-relogin-modal');
      await modal.locator('input[type="password"]').fill('pass123');
      await modal.locator('button[type="submit"]').click();
      await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    };

    await signIn();
    const composer = page.getByTestId('composer-textarea');

    // ④-A: Forward BYOS -> byok succeeds -> sending message & switching bot NEVER snaps top bar back to BYOS!
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(0);
    expect(wave0SessionMode).toBe('byok');
    expect(localServerMode).toBe('byok');

    await composer.fill('trigger adapter state notification under byok');
    await composer.press('Enter');
    await expect.poll(() => plane1TurnCalls).toBe(1);
    await page.locator('[data-bot-id="bot_eng"]').click();
    await page.waitForTimeout(150);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(0);

    // ①: Step 2 byok -> BYOS commits locally then response drops -> dual-side readback confirms BOTH == BYOS, 0 rollback POSTs!
    wave0PostSwitchCalls = [];
    dropNextStep2ResponseAfterCommit = true;
    await page.getByLabel('运行路径选择').selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    expect(wave0SessionMode).toBe('byos_internal_self_use');
    expect(localServerMode).toBe('byos_internal_self_use');
    // Strictly 1 forward POST ('byos_internal_self_use'), ZERO false rollback POSTs back to 'byok'!
    expect(wave0PostSwitchCalls).toEqual(['byos_internal_self_use']);

    // ④-B: After reverse byok -> BYOS, sending message & switching bot NEVER snaps top bar back to formal!
    await composer.fill('trigger adapter state notification under BYOS');
    await composer.press('Enter');
    await expect.poll(() => plane1TurnCalls).toBe(2);
    await page.locator('[data-bot-id="bot_cos"]').click();
    await page.waitForTimeout(150);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);

    // ②: Step 1 byos -> byok commits on Wave 0 then response drops (unknown) + compensation returns 500 ->
    //     readback discovers divergence, compensation fails -> session wiped & composer locked (0 turns)!
    const turnsBeforeUnknownStep1 = plane1TurnCalls;
    dropNextStep1ResponseAfterCommit = true;
    failNextWave0Compensation = true;
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(composer).toBeDisabled();
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(turnsBeforeUnknownStep1);

    // ③: Re-login after split-brain wipe (local is BYOS while Wave 0 drifted to byok) ->
    //     handleDesktopSignIn reads local GET /api/plane1/execution-mode ('byos_internal_self_use') FIRST,
    //     creates Wave 0 session in BYOS, verifies match, unlocks composer, and keeps 54-char BYOS banner!
    wave0LoginModes = [];
    await signIn();
    expect(wave0LoginModes).toEqual(['byos_internal_self_use']);
    expect(wave0SessionMode).toBe('byos_internal_self_use');
    expect(localServerMode).toBe('byos_internal_self_use');
    await expect(composer).toBeEnabled();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
  });

  test('P1-02 R4 Attempt 4: Compensation timeout fail-closed despite transient GET, login/switch mutual exclusion & Esc cancel, missing login executionMode fail-closed, and late hydrateAll /health drop', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49893';
    let wave0SessionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' = 'byok';
    let localServerMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' = 'byok';
    let plane1TurnCalls = 0;

    // Scenario controls
    const gates: {
      releaseQuota: (() => void) | null;
      releaseDelayedLogin: (() => void) | null;
    } = { releaseQuota: null, releaseDelayedLogin: null };
    let holdInitialQuota = true;
    let holdNextLogin = false;
    let omitExecutionModeOnLogin = false;
    let failSessionGetOnReadback = false;
    let failLocalPostWith409 = false;
    let dropCompensationPostAfterTransientByos = false;
    let transientWave0GetMode: 'byos_internal_self_use' | 'byok' | null = null;

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byok',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=p102-r4`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_p102_r4_attempt4_001',
        };
        w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
          requestHumanConfirmToken: async () => 'p1tkt.v1.mock.r4',
        };
      },
      { p1Url: plane1Origin },
    );

    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            plane: 'plane1',
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
            packagesWired: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        if (holdInitialQuota) {
          holdInitialQuota = false;
          await new Promise<void>((resolve) => {
            gates.releaseQuota = resolve;
          });
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: {
              active: false,
              ownerBotId: null,
              ownerBotName: null,
              runId: null,
            },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'POST') {
        if (failLocalPostWith409) {
          failLocalPostWith409 = false;
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
              executionMode: localServerMode,
              message: '本地运行时拒绝切换（409）',
            }),
          });
          return;
        }
        const body = req.postDataJSON() as {
          executionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
        };
        localServerMode = body.executionMode;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/turns' && req.method() === 'POST') {
        plane1TurnCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: 'event: turn_started\ndata: {"runId":"run_r4"}\n\n',
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', role: 'CoS', pendingDecisionCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"worktrees":[]}' });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"decisions":[]}' });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"ok":true,"botId":"bot_cos","messages":[],"sessions":[]}',
        });
        return;
      }
      if (pathname.endsWith('/preview')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'GET') {
        if (failSessionGetOnReadback) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, message: 'session readback unavailable' }),
          });
          return;
        }
        const reportedMode = transientWave0GetMode ?? wave0SessionMode;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              executionMode: reportedMode,
              session: {
                sessionId: 'sess_r4_001',
                executionMode: reportedMode,
                policyEpoch: 2,
                controlEpoch: 2,
              },
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode?: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
          passcode?: string;
        };
        if (body.passcode) {
          if (holdNextLogin) {
            holdNextLogin = false;
            await new Promise<void>((resolve) => {
              gates.releaseDelayedLogin = resolve;
            });
          }
          const requestedMode = body.executionMode ?? 'byos_internal_self_use';
          wave0SessionMode = requestedMode;
          try {
            await route.fulfill({
              status: 201,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: true,
                data: {
                  sessionToken: 'tok_r4_attempt4_001',
                  sessionId: 'sess_r4_001',
                  ...(omitExecutionModeOnLogin ? {} : { executionMode: wave0SessionMode }),
                  actor: {
                    actorId: 'approver_a',
                    tenantId: 'tenant_synth_001',
                    role: 'opportunity_approver',
                    authorizedProjectIds: ['proj_synth_pilot_a'],
                  },
                },
                meta: { policyEpoch: 2, controlEpoch: 2 },
              }),
            });
          } catch {
            // Expected if client aborted in-flight login on Esc
          }
          return;
        }
        const target = body.executionMode ?? wave0SessionMode;
        if (
          dropCompensationPostAfterTransientByos &&
          target === 'byos_internal_self_use'
        ) {
          dropCompensationPostAfterTransientByos = false;
          // Simulate Wave 0 in-memory transient BYOS visible to GET before PG failure rolls back to BYOK!
          transientWave0GetMode = 'byos_internal_self_use';
          wave0SessionMode = 'byok';
          await route.abort('connectionreset');
          return;
        }
        wave0SessionMode = target;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { executionMode: wave0SessionMode },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.setViewportSize({ width: 1380, height: 820 });
    // Do NOT wait for networkidle because /quota is intentionally held to test P1-02c!
    await page.goto(desktopUrl, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();
    await expect.poll(() => gates.releaseQuota !== null).toBe(true);

    // 1) P1-02c: While initial hydrateAll /quota is delayed (after /health returned byok),
    //    sign in at byok, switch byok -> BYOS, THEN release delayed /quota -> top bar MUST stay BYOS!
    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);

    await page.getByLabel('运行路径选择').selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);

    // Release delayed initial /quota (carrying stale /health=byok) -> top bar MUST NOT flip back to formal!
    gates.releaseQuota?.();
    await page.waitForTimeout(250);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);

    // 2) P1-02b (Mutual Exclusion + Esc Abort): Hold re-login 201 -> verify mode-switch <select> disabled ->
    //    press Escape (aborts login + bumps shared gen) -> switch BYOS -> byok -> release late 201 -> stays byok!
    holdNextLogin = true;
    await page.getByTestId('masthead-auth-trigger').click();
    const modal = page.getByTestId('desktop-relogin-modal');
    await modal.locator('input[type="password"]').fill('pass123');
    await modal.locator('button[type="submit"]').click();
    await expect.poll(() => gates.releaseDelayedLogin !== null).toBe(true);
    // Mode selector MUST be disabled while loginPending is true
    await expect(page.getByLabel('运行路径选择')).toBeDisabled();

    // Press Escape -> closes modal, aborts in-flight login, re-enables mode selector
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('desktop-relogin-modal')).toHaveCount(0);
    await expect(page.getByLabel('运行路径选择')).toBeEnabled();

    // Switch BYOS -> byok cleanly, THEN release late 201 (which had requested BYOS) -> top bar stays byok!
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    gates.releaseDelayedLogin?.();
    await page.waitForTimeout(200);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(0);

    // Switch back to BYOS cleanly for Target 1 test
    await page.getByLabel('运行路径选择').selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);

    // 3) P1-02a (Compensation Unknown/Timeout Fail-Closed despite transient GET returning BYOS/BYOS!):
    //    BYOS -> byok: Step 1 Wave 0 commits byok (200), Step 2 local returns 409, compensation POST drops (unknown)
    //    while transient GET /api/v1/session reports BYOS (before PG rollback reverts Wave 0 to byok!) ->
    //    Desktop MUST fail-closed: wipe session, keep composer hard-disabled, 0 turns sent!
    failLocalPostWith409 = true;
    dropCompensationPostAfterTransientByos = true;
    await page.getByLabel('运行路径选择').selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    const composer = page.getByTestId('composer-textarea');
    await expect(composer).toBeDisabled();
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(0);
    transientWave0GetMode = null;

    // 4) P1-02b (Missing executionMode in login 201 — NO client fallback!):
    //    Login returns 201 without executionMode and secondary GET /api/v1/session returns 500 ->
    //    Desktop MUST fail-closed (not fall back to requested mode), wipe session, and keep composer disabled!
    omitExecutionModeOnLogin = true;
    failSessionGetOnReadback = true;
    await page.getByTestId('masthead-auth-trigger').click();
    await page.getByTestId('desktop-relogin-modal').locator('input[type="password"]').fill('pass123');
    await page.getByTestId('desktop-relogin-modal').locator('button[type="submit"]').click();
    await expect(page.getByTestId('desktop-status-banner')).toContainText('缺少权威 executionMode');
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(composer).toBeDisabled();
    expect(plane1TurnCalls).toBe(0);
  });

  test('P1-02 R5 Attempt 5: F04 401 during compensation/diagnostic window preserves split-lock, split-lock blocks unilateral BYOS retry, and channel switch closes/blocks re-login modal & origin edit', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49894';
    let wave0SessionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' =
      'byos_internal_self_use';
    let localServerMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' =
      'byos_internal_self_use';
    let plane1TurnCalls = 0;
    let localModePostCalls = 0;

    let failNextLocalMode409 = false;
    let holdNextLocalModePost = false;
    let holdNextLocalDiagGet = false;
    let return401OnNextWave0Compensation = false;
    let holdNextWave0Compensation = false;
    let abortNextWave0Step1 = false;
    let holdNextF04Artifacts401 = false;

    const gates: {
      releaseLocalDiagGet: (() => void) | null;
      releaseF04Artifacts401: (() => void) | null;
      releaseWave0Comp: (() => void) | null;
      releaseLocalModePost: (() => void) | null;
    } = {
      releaseLocalDiagGet: null,
      releaseF04Artifacts401: null,
      releaseWave0Comp: null,
      releaseLocalModePost: null,
    };
    const resetGate = (key: keyof typeof gates) => {
      gates[key] = null;
    };
    const releaseGate = (key: keyof typeof gates) => {
      const fn = gates[key];
      gates[key] = null;
      fn?.();
    };

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byos_internal_self_use',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=p102-r5`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_p102_r5_attempt5_001',
        };
        w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
          requestHumanConfirmToken: async () => 'p1tkt.v1.mock.r5',
        };
      },
      { p1Url: plane1Origin },
    );

    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            plane: 'plane1',
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
            packagesWired: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'GET') {
        if (holdNextLocalDiagGet) {
          holdNextLocalDiagGet = false;
          await new Promise<void>((resolve) => {
            gates.releaseLocalDiagGet = resolve;
          });
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              executionMode: localServerMode,
              formalExecutorReady: { byok: true, n1x_vllm: false },
            }),
          });
        } catch {
          // Expected if aborted
        }
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'POST') {
        localModePostCalls += 1;
        if (failNextLocalMode409) {
          failNextLocalMode409 = false;
          await route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'ERR_FORMAL_EXECUTOR_UNAVAILABLE',
              executionMode: localServerMode,
              message: '本地运行时第二步拒绝切换（409）',
            }),
          });
          return;
        }
        const body = req.postDataJSON() as {
          executionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
        };
        localServerMode = body.executionMode;
        if (holdNextLocalModePost) {
          holdNextLocalModePost = false;
          await new Promise<void>((resolve) => {
            gates.releaseLocalModePost = resolve;
          });
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/turns' && req.method() === 'POST') {
        plane1TurnCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: 'event: turn_started\ndata: {"runId":"run_r5"}\n\n',
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', role: 'CoS', pendingDecisionCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: {
              active: false,
              ownerBotId: null,
              ownerBotName: null,
              runId: null,
            },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"worktrees":[]}' });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"decisions":[]}' });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"ok":true,"botId":"bot_cos","messages":[],"sessions":[]}',
        });
        return;
      }
      if (pathname.endsWith('/preview')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/artifacts' && req.method() === 'GET') {
        if (holdNextF04Artifacts401) {
          holdNextF04Artifacts401 = false;
          await new Promise<void>((resolve) => {
            gates.releaseF04Artifacts401 = resolve;
          });
          try {
            await route.fulfill({
              status: 401,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'UNAUTHORIZED',
                message: 'F04 session expired during compensation window',
                clearClientCache: true,
              }),
            });
          } catch {
            // Expected if F04 aborted on synchronous session wipe
          }
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              artifacts: [
                {
                  artifactId: 'art_r5_guard_001',
                  releaseId: 'rel_r5_guard_001',
                  opportunityId: 'opp_alpha_001',
                  projectId: 'proj_synth_pilot_a',
                  version: 1,
                  sha256Digest: 'a'.repeat(64),
                  byteLength: 16,
                  evidenceVersion: 1,
                  policyEpoch: 2,
                  approvalStatus: 'approved_internal_only',
                  createdAt: new Date().toISOString(),
                },
              ],
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              executionMode: wave0SessionMode,
              session: {
                sessionId: 'sess_r5_001',
                executionMode: wave0SessionMode,
                policyEpoch: 2,
                controlEpoch: 2,
              },
            },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode?: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
          passcode?: string;
        };
        if (body.passcode) {
          wave0SessionMode = body.executionMode ?? 'byos_internal_self_use';
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                sessionToken: 'tok_r5_attempt5_001',
                sessionId: 'sess_r5_001',
                executionMode: wave0SessionMode,
                actor: {
                  actorId: 'approver_a',
                  tenantId: 'tenant_synth_001',
                  role: 'opportunity_approver',
                  authorizedProjectIds: ['proj_synth_pilot_a'],
                },
              },
              meta: { policyEpoch: 2, controlEpoch: 2 },
            }),
          });
          return;
        }
        const target = body.executionMode ?? wave0SessionMode;
        if (abortNextWave0Step1) {
          abortNextWave0Step1 = false;
          await route.abort('connectionreset');
          return;
        }
        if (holdNextWave0Compensation && target === 'byos_internal_self_use') {
          holdNextWave0Compensation = false;
          await new Promise<void>((resolve) => {
            gates.releaseWave0Comp = resolve;
          });
          try {
            await route.fulfill({
              status: 401,
              contentType: 'application/json',
              body: JSON.stringify({
                ok: false,
                code: 'UNAUTHORIZED',
                message: 'session expired during compensation',
                clearClientCache: true,
              }),
            });
          } catch {
            // Expected if aborted by F04 401
          }
          return;
        }
        if (return401OnNextWave0Compensation && target === 'byos_internal_self_use') {
          return401OnNextWave0Compensation = false;
          // Arm delayed local diagnostic GET right before returning compensation 401
          holdNextLocalDiagGet = true;
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'UNAUTHORIZED',
              message: 'compensation 401 session expired',
              clearClientCache: true,
            }),
          });
          return;
        }
        wave0SessionMode = target;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { executionMode: wave0SessionMode },
            meta: { policyEpoch: 2, controlEpoch: 2 },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    const signIn = async () => {
      await page.getByTestId('masthead-auth-trigger').click();
      const modal = page.getByTestId('desktop-relogin-modal');
      await modal.locator('input[type="password"]').fill('pass123');
      await modal.locator('button[type="submit"]').click();
      await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    };

    const composer = page.getByTestId('composer-textarea');
    const modeSelect = page.getByLabel('运行路径选择');

    // =========================================================================
    // Target 1-A1: Compensation returns 401 -> local diagnostic GET delayed ->
    //              in-flight F04 refresh returns 401 -> diagnostic GET completes
    //              => synchronous lock+wipe already active, F04 refresh disabled,
    //                 composer stays disabled & 0 turns until re-login!
    // =========================================================================
    await signIn();
    await page.getByTestId('desktop-open-f04-btn').click();
    await expect(page.getByTestId('desktop-drawer-f04')).toBeVisible();
    await expect(page.getByLabel('选择服务端不可变工件')).toContainText('art_r5_guard_001');

    // Start an F04 refresh that will return 401 during the diagnostic window
    holdNextF04Artifacts401 = true;
    await page.getByRole('button', { name: /刷新授权工件/ }).click();
    await expect.poll(() => gates.releaseF04Artifacts401 !== null).toBe(true);

    // Trigger BYOS -> byok switch (Step 1 200 -> Step 2 local 409 -> compensation 401 -> delayed diag GET)
    failNextLocalMode409 = true;
    return401OnNextWave0Compensation = true;
    await modeSelect.selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();

    // Wait for non-blocking local diagnostic GET to be held
    await expect.poll(() => gates.releaseLocalDiagGet !== null).toBe(true);

    // EVEN BEFORE diagnostic GET resolves: session is ALREADY wiped, F04 refresh disabled, modeSelect disabled!
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /刷新授权工件/ })).toBeDisabled();
    await expect(modeSelect).toBeDisabled();

    // Release F04 401 while diagnostic GET is STILL pending, THEN release diagnostic GET
    releaseGate('releaseF04Artifacts401');
    await page.waitForTimeout(120);
    releaseGate('releaseLocalDiagGet');
    await page.waitForTimeout(150);

    // Close F04 drawer -> composer MUST remain hard-disabled, 0 turns!
    await page.getByTestId('desktop-close-governance-drawer-btn').click();
    await expect(composer).toBeDisabled();
    await expect(modeSelect).toBeDisabled();
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(0);

    // =========================================================================
    // Target 1-A2: F04 401 fires MID-COMPENSATION POST (directly invoking
    //              single-arg invalidateControlPlaneSession via onAuthInvalidated)
    //              => existing split-brain lock MUST be preserved (never nulled)!
    // =========================================================================
    await signIn();
    await expect(composer).toBeEnabled();
    await page.getByTestId('desktop-open-f04-btn').click();
    await expect(page.getByLabel('选择服务端不可变工件')).toContainText('art_r5_guard_001');

    resetGate('releaseF04Artifacts401');
    resetGate('releaseWave0Comp');
    holdNextF04Artifacts401 = true;
    await page.getByRole('button', { name: /刷新授权工件/ }).click();
    await expect.poll(() => gates.releaseF04Artifacts401 !== null).toBe(true);

    failNextLocalMode409 = true;
    holdNextWave0Compensation = true;
    await modeSelect.selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseWave0Comp !== null).toBe(true);

    // Fire F04 401 while compensation POST is still in flight -> calls onAuthInvalidated(reason)
    releaseGate('releaseF04Artifacts401');
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    releaseGate('releaseWave0Comp');
    await page.waitForTimeout(150);
    await page.getByTestId('desktop-close-governance-drawer-btn').click();

    await expect(composer).toBeDisabled();
    await expect(modeSelect).toBeDisabled();
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(0);

    // =========================================================================
    // Target 2: From authenticated dual BYOK, Step 1 fails/unknown -> wipes &
    //           locks -> without re-login, attempting to select/confirm BYOS
    //           MUST be blocked (selector disabled, 0 local POSTs, composer frozen)!
    // =========================================================================
    await signIn();
    await expect(composer).toBeEnabled();
    // Switch cleanly to dual BYOK first
    await modeSelect.selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    expect(wave0SessionMode).toBe('byok');
    expect(localServerMode).toBe('byok');

    // Attempt BYOK -> BYOS with Step 1 connectionreset (unknown) -> wipes & sets split-lock
    abortNextWave0Step1 = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('desktop-signout-btn')).toHaveCount(0);
    await expect(composer).toBeDisabled();
    await expect(modeSelect).toBeDisabled();

    // Without re-login, try programmatically changing selector to BYOS -> MUST do nothing!
    const localPostsBeforeBlockedRetry = localModePostCalls;
    await modeSelect.evaluate((el) => {
      const sel = el as HTMLSelectElement;
      sel.value = 'byos_internal_self_use';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.getByTestId('execution-mode-reauth-dialog')).toHaveCount(0);
    expect(localModePostCalls).toBe(localPostsBeforeBlockedRetry);
    await expect(composer).toBeDisabled();
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(0);

    // =========================================================================
    // Target 3: Authenticated dual BYOK -> open re-login modal (unsubmitted) ->
    //           confirm BYOK -> BYOS with delayed local 200 -> modal closes
    //           synchronously, auth triggers disabled & origin edit blocked
    //           during switch -> after local 200 completes, both sides & top bar
    //           are BYOS with 54-char notice visible!
    // =========================================================================
    await signIn();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    await expect(composer).toBeEnabled();

    // Open re-login modal (leave unsubmitted!)
    await page.getByTestId('masthead-auth-trigger').click();
    await expect(page.getByTestId('desktop-relogin-modal')).toBeVisible();

    // Confirm BYOK -> BYOS while delaying local POST 200
    resetGate('releaseLocalModePost');
    holdNextLocalModePost = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseLocalModePost !== null).toBe(true);

    // Modal MUST have closed synchronously; all auth triggers disabled; clicking cannot reopen modal!
    await expect(page.getByTestId('desktop-relogin-modal')).toHaveCount(0);
    await expect(page.getByTestId('masthead-auth-trigger')).toBeDisabled();
    await expect(page.getByTestId('rail-auth-trigger')).toBeDisabled();
    await page.getByTestId('masthead-auth-trigger').dispatchEvent('click');
    await expect(page.getByTestId('desktop-relogin-modal')).toHaveCount(0);
    await expect(composer).toBeDisabled();

    // Release delayed local POST 200 -> both sides & top bar agree on BYOS with 54-char notice!
    releaseGate('releaseLocalModePost');
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    expect(wave0SessionMode).toBe('byos_internal_self_use');
    expect(localServerMode).toBe('byos_internal_self_use');
    await expect(page.getByTestId('masthead-auth-trigger')).toBeEnabled();
    await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    await expect(composer).toBeEnabled();
  });

  test('P1-02 R6 Attempt 5b: Sign-out disabled during switch, C01 interrupt at Step 1/Step 2 fails closed with split-lock (non-empty draft Enter = 0 turns until dual-verified re-login), C01 blocks concurrent switch, and non-switching C01 does not falsely lock', async ({
    page,
  }) => {
    const plane1Origin = 'http://127.0.0.1:49895';
    let wave0SessionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' = 'byok';
    let localServerMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm' = 'byok';
    let plane1TurnCalls = 0;
    let currentEpoch = 2;

    let holdNextWave0Step1 = false;
    let holdNextLocalStep2AfterWrite = false;
    let holdNextC01Revoke = false;

    const gates: {
      releaseWave0Step1: (() => void) | null;
      releaseLocalStep2: (() => void) | null;
      releaseC01Revoke: (() => void) | null;
    } = {
      releaseWave0Step1: null,
      releaseLocalStep2: null,
      releaseC01Revoke: null,
    };
    const resetGate = (key: keyof typeof gates) => {
      gates[key] = null;
    };
    const releaseGate = (key: keyof typeof gates) => {
      const fn = gates[key];
      gates[key] = null;
      fn?.();
    };

    await page.addInitScript(
      ({ p1Url }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__OPCORBIT_PLANE1_BOOTSTRAP_CONFIG__ = {
          apiBaseUrl: p1Url,
          executionMode: 'byok',
          browserTargetUrl: `${p1Url}/__local-browser-target?tag=p102-r6`,
        };
        w.__OPCORBIT_PLANE1_HOST_BRIDGE__ = {
          getSessionToken: () => 'p1tok_p102_r6_attempt5b_001',
        };
        w.__OPCORBIT_PLANE1_HUMAN_CONFIRM_BRIDGE__ = {
          requestHumanConfirmToken: async () => 'p1tkt.v1.mock.r6',
        };
      },
      { p1Url: plane1Origin },
    );

    await page.route(`${plane1Origin}/api/plane1/**`, async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/plane1/health') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            plane: 'plane1',
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
            packagesWired: [],
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            executionMode: localServerMode,
            formalExecutorReady: { byok: true, n1x_vllm: false },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/execution-mode' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
        };
        // Commit locally BEFORE delaying response (exact R6 Codex + Grok counterexample!)
        localServerMode = body.executionMode;
        if (holdNextLocalStep2AfterWrite) {
          holdNextLocalStep2AfterWrite = false;
          await new Promise<void>((resolve) => {
            gates.releaseLocalStep2 = resolve;
          });
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              executionMode: localServerMode,
              formalExecutorReady: { byok: true, n1x_vllm: false },
            }),
          });
        } catch {
          // Expected if client aborted in-flight switch on C01 revoke
        }
        return;
      }
      if (pathname === '/api/plane1/turns' && req.method() === 'POST') {
        plane1TurnCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: 'event: turn_started\ndata: {"runId":"run_r6"}\n\n',
        });
        return;
      }
      if (pathname === '/api/plane1/bots') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            bots: [{ id: 'bot_cos', name: 'CoS', role: 'CoS', pendingDecisionCount: 0 }],
            engines: [],
            defaultEngineSelection: { engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/quota') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            buckets: [],
            singleActiveOwnership: {
              active: false,
              ownerBotId: null,
              ownerBotName: null,
              runId: null,
            },
          }),
        });
        return;
      }
      if (pathname === '/api/plane1/worktrees') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"worktrees":[]}' });
        return;
      }
      if (pathname === '/api/plane1/decisions') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"decisions":[]}' });
        return;
      }
      if (pathname === '/api/plane1/messages') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"ok":true,"botId":"bot_cos","messages":[],"sessions":[]}',
        });
        return;
      }
      if (pathname.endsWith('/preview')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            sessionId: 'cockpit-browser-main',
            browserOps: {
              currentUrl: null,
              pageTitle: 'idle',
              status: 'idle',
              screenshotUrl: null,
              screenshotCapturedAt: null,
              actionTrace: [],
              pendingIrreversibleAction: null,
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.route(/^http:\/\/127\.0\.0\.1:3000\//, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/api/v1/health') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/control/v1/revoke' && req.method() === 'POST') {
        if (holdNextC01Revoke) {
          holdNextC01Revoke = false;
          await new Promise<void>((resolve) => {
            gates.releaseC01Revoke = resolve;
          });
        }
        currentEpoch += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            commandId: `cmd_c01_r6_${currentEpoch}`,
            newControlEpoch: currentEpoch,
            policyEpoch: currentEpoch,
            effectiveAt: new Date().toISOString(),
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'DELETE') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              executionMode: wave0SessionMode,
              session: {
                sessionId: 'sess_r6_001',
                executionMode: wave0SessionMode,
                policyEpoch: currentEpoch,
                controlEpoch: currentEpoch,
              },
            },
            meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
          }),
        });
        return;
      }
      if (url.pathname === '/api/v1/session' && req.method() === 'POST') {
        const body = req.postDataJSON() as {
          executionMode?: 'byos_internal_self_use' | 'byok' | 'n1x_vllm';
          passcode?: string;
        };
        if (body.passcode) {
          wave0SessionMode = body.executionMode ?? 'byos_internal_self_use';
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: {
                sessionToken: `tok_r6_attempt5b_${currentEpoch}`,
                sessionId: 'sess_r6_001',
                executionMode: wave0SessionMode,
                actor: {
                  actorId: 'approver_a',
                  tenantId: 'tenant_synth_001',
                  role: 'opportunity_approver',
                  authorizedProjectIds: ['proj_synth_pilot_a'],
                },
              },
              meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
            }),
          });
          return;
        }
        const target = body.executionMode ?? wave0SessionMode;
        wave0SessionMode = target;
        if (holdNextWave0Step1) {
          holdNextWave0Step1 = false;
          await new Promise<void>((resolve) => {
            gates.releaseWave0Step1 = resolve;
          });
        }
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: true,
              data: { executionMode: wave0SessionMode },
              meta: { policyEpoch: currentEpoch, controlEpoch: currentEpoch },
            }),
          });
        } catch {
          // Expected if aborted by C01 revoke
        }
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });

    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(desktopUrl, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('plane1-cockpit-shell')).toBeVisible();

    const signIn = async () => {
      await page.getByTestId('masthead-auth-trigger').click();
      const modal = page.getByTestId('desktop-relogin-modal');
      await modal.locator('input[type="password"]').fill('pass123');
      await modal.locator('button[type="submit"]').click();
      await expect(page.getByTestId('masthead-auth-trigger')).toContainText('已认证');
    };

    const composer = page.getByTestId('composer-textarea');
    const modeSelect = page.getByLabel('运行路径选择');
    const signOutBtn = page.getByTestId('desktop-signout-btn');
    const c01Btn = page.getByTestId('desktop-c01-revoke-btn');

    // =========================================================================
    // Scenario A (Sign-out disabled across BOTH Step 1 and Step 2 windows)
    // =========================================================================
    await signIn();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);

    // A1: Hold Wave 0 Step 1 (BYOK -> BYOS) -> sign-out button MUST be disabled!
    await composer.fill('non-empty draft during step1 signout guard');
    resetGate('releaseWave0Step1');
    holdNextWave0Step1 = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseWave0Step1 !== null).toBe(true);
    await expect(signOutBtn).toBeDisabled();
    await expect(composer).toBeDisabled();
    await expect(composer).toHaveValue('non-empty draft during step1 signout guard');
    const turnsBeforeA1 = plane1TurnCalls;
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(turnsBeforeA1);
    releaseGate('releaseWave0Step1');
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);

    // Switch back to dual BYOK for A2
    await modeSelect.selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);

    // A2: Hold local Step 2 AFTER localServerMode already committed BYOS -> sign-out MUST be disabled!
    await composer.fill('non-empty draft during step2 signout guard');
    resetGate('releaseLocalStep2');
    holdNextLocalStep2AfterWrite = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseLocalStep2 !== null).toBe(true);
    expect(localServerMode).toBe('byos_internal_self_use');
    await expect(signOutBtn).toBeDisabled();
    await expect(composer).toBeDisabled();
    releaseGate('releaseLocalStep2');
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);

    // =========================================================================
    // Scenario B (C01 revoke interrupting Step 1 AND Step 2 -> fail-closed split-lock!)
    // =========================================================================
    // B1: Dual BYOK -> BYOS with Step 1 held -> click C01 revoke -> release Step 1 ->
    //     session wiped, split-lock held, non-empty draft Enter = 0 turns!
    await modeSelect.selectOption('byok');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);
    await composer.fill('non-empty draft step1 c01 interrupt');

    resetGate('releaseWave0Step1');
    holdNextWave0Step1 = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseWave0Step1 !== null).toBe(true);

    // Emergency C01 remains clickable during switch, synchronously locks & wipes
    await expect(c01Btn).toBeEnabled();
    await c01Btn.dispatchEvent('click');
    await expect(signOutBtn).toHaveCount(0);
    releaseGate('releaseWave0Step1');
    await page.waitForTimeout(150);

    await expect(modeSelect).toBeDisabled();
    await expect(composer).toBeDisabled();
    await expect(composer).toHaveValue('non-empty draft step1 c01 interrupt');
    const turnsBeforeB1 = plane1TurnCalls;
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(turnsBeforeB1);

    // Re-login reconciles both sides back to localServerMode ('byok') and unlocks
    await signIn();
    await expect(modeSelect).toBeEnabled();
    await expect(composer).toBeEnabled();
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(1);

    // B2: Exact Codex + Grok R6 P1 counterexample — Dual BYOK -> BYOS, Wave 0 commits BYOS (200),
    //     local Step 2 ALREADY writes localServerMode = 'byos_internal_self_use' and holds response ->
    //     click C01 revoke -> release delayed Step 2 -> MUST stay split-locked (non-empty draft Enter = 0 turns),
    //     and ONLY after valid re-login reconciling BYOS does sending unlock with 54-char BYOS notice!
    await composer.fill('non-empty draft step2 c01 interrupt');
    resetGate('releaseLocalStep2');
    holdNextLocalStep2AfterWrite = true;
    await modeSelect.selectOption('byos_internal_self_use');
    await page.getByRole('button', { name: '确认再授权并切换' }).click();
    await expect.poll(() => gates.releaseLocalStep2 !== null).toBe(true);
    expect(wave0SessionMode).toBe('byos_internal_self_use');
    expect(localServerMode).toBe('byos_internal_self_use');

    await c01Btn.dispatchEvent('click');
    await expect(signOutBtn).toHaveCount(0);
    releaseGate('releaseLocalStep2');
    await page.waitForTimeout(150);

    await expect(modeSelect).toBeDisabled();
    await expect(composer).toBeDisabled();
    await expect(composer).toHaveValue('non-empty draft step2 c01 interrupt');
    const turnsBeforeB2 = plane1TurnCalls;
    await composer.dispatchEvent('keydown', { key: 'Enter', bubbles: true });
    expect(plane1TurnCalls).toBe(turnsBeforeB2);

    // Valid re-login reads local BYOS, logs in as BYOS, verifies dual-side match -> unlocks & shows 54-char BYOS notice!
    await signIn();
    await expect(page.getByTestId('byos-verbatim-notice')).toHaveCount(1);
    await expect(page.getByTestId('formal-channel-notice')).toHaveCount(0);
    await expect(modeSelect).toBeEnabled();
    await expect(composer).toBeEnabled();
    await expect(composer).toHaveValue('non-empty draft step2 c01 interrupt');
    await composer.press('Enter');
    await expect.poll(() => plane1TurnCalls).toBe(turnsBeforeB2 + 1);

    // =========================================================================
    // Scenario C (C01-first blocks concurrent channel switch; non-switching C01 does NOT falsely lock)
    // =========================================================================
    resetGate('releaseC01Revoke');
    holdNextC01Revoke = true;
    await c01Btn.click();
    await expect.poll(() => gates.releaseC01Revoke !== null).toBe(true);

    // While C01 revoke is pending, mode selector MUST be disabled and cannot open switch dialog!
    await expect(modeSelect).toBeDisabled();
    await modeSelect.evaluate((el) => {
      const sel = el as HTMLSelectElement;
      sel.value = 'byok';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.getByTestId('execution-mode-reauth-dialog')).toHaveCount(0);

    // Release normal non-switching C01 revoke -> session wiped, NO false split-lock, local BYOS still usable!
    releaseGate('releaseC01Revoke');
    await expect(signOutBtn).toHaveCount(0);
    await expect(modeSelect).toBeEnabled();
    await expect(composer).toBeEnabled();
    await composer.fill('non-empty draft after normal non-switching c01');
    const turnsBeforeC = plane1TurnCalls;
    await composer.press('Enter');
    await expect.poll(() => plane1TurnCalls).toBe(turnsBeforeC + 1);
  });
});
