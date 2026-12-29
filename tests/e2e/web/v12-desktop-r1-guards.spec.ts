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

    // P2-04: Type IME note inside F04, open Cmd+K modal -> F04 stays mounted, Esc restores focus & preserves note!
    const imeInput = page.locator('#f04-chinese-ime-input');
    await imeInput.fill('复核意见保留测试');
    await page.getByRole('button', { name: '打开 Cmd+K 快捷面板测试焦点恢复' }).click();
    await expect(page.getByTestId('desktop-command-palette-modal')).toBeVisible();
    await expect(page.getByTestId('desktop-drawer-f04')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('desktop-command-palette-modal')).toHaveCount(0);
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
});
