// SPDX-License-Identifier: Apache-2.0
// Full-stack Chromium E2E verifying UnifiedWorkbench desktop hygiene & Portal/fixed BYOS capsule (E-T1-01 & E-T1-02).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { INTERNAL_SELF_USE_NOTICE } from '../../../../contracts/identity';
import { containsMandatoryByosNotice, inspectUiCopy } from '../../../../contracts/ui-copy-guard';

const BUILD_SCRIPT = path.resolve(__dirname, 'mac-embed-build.mjs');
const OUTPUT_DIR = path.resolve(
  process.env.WB30_MAC_OUTPUT_DIR ?? path.resolve(tmpdir(), 'opcorbit-wb30-mac-embed'),
);
const BUNDLE_DIR = path.resolve(OUTPUT_DIR, 'bundle');

interface HarnessRenderConfig {
  readonly chromeVariant: 'desktop' | 'web';
  readonly executionChannel: 'byos_internal_self_use' | 'byok' | 'offline-stub';
  readonly fixturePreset?: 'default' | 'raw-ids-and-english-bots';
  readonly runtimePreset?: 'default' | 'live-status-and-tasks' | 'empty-tasks' | 'bot-only-tasks' | 'delayed-run-recovery' | 'midflight-cancel-run';
  readonly unverifiedDecisionSource?: boolean;
  readonly simulateIp01Offline?: boolean;
  readonly modelExecutionChannelOverride?: 'byos_internal_self_use' | 'byok' | 'offline-stub' | null;
  readonly omitBotOverview?: boolean;
  readonly omitDirectory?: boolean;
  readonly theme?: 'light' | 'dark';
  readonly withTopStatusBar?: boolean;
  readonly runtimeHealth?: 'connected' | 'reconnecting' | 'disconnected';
  readonly customTitle?: string;
  readonly httpWorkspaceReads?: boolean;
  readonly emptyThreads?: boolean;
  readonly evidenceFactText?: string;
  readonly omitEvidence?: boolean;
  readonly failWorkspaceIndex?: 'network' | 'forbidden-403' | 'not-found-404';
  readonly failBotModelNetwork?: boolean;
  readonly failRunFast?: boolean;
  readonly dualRunPartialFail?: boolean;
  readonly failDecisionSource503?: boolean;
  readonly decisionVersion?: number;
  readonly holdGetHome?: boolean;
  readonly trackRunWithoutLiveTurn?: boolean;
  readonly completedRunOnEmpty?: boolean;
}

interface HarnessStats {
  readonly adapterIndex: number;
  readonly workspaceIndexCalls: number;
  readonly revocationEpoch: number;
  readonly getHomeCalls: number;
  readonly getRunCalls: number;
  readonly getDecisionSourceCalls: number;
  readonly createTurnCalls: number;
  readonly createConversationCalls: number;
  readonly createTurnOpIds: readonly string[];
  readonly createConversationOpIds: readonly string[];
  readonly createBotCalls: number;
  readonly createBotPreviewCalls: number;
  readonly createBookmarkCalls: number;
  readonly abortedPreviewCalls: number;
  readonly abortedTrialCalls: number;
  readonly markDecisionReadCalls: number;
  readonly retryRuntimeCalls: number;
  readonly heldHomeCount: number;
  readonly heldRunCount: number;
  readonly heldTurnCount: number;
  readonly heldConvCount: number;
  readonly heldGetConvCount: number;
}

interface HarnessFaultPatch {
  readonly failHome503?: boolean;
  readonly failHomeNetwork?: boolean;
  readonly failHomeHttp503NetworkCode?: boolean;
  readonly failDecisionSource503?: boolean;
  readonly failRun503?: boolean;
  readonly failRunNetwork?: boolean;
  readonly failRunHttp503NetworkCode?: boolean;
  readonly holdGetHome?: boolean;
  readonly holdNextGetHomeSnapshot?: boolean;
  readonly holdNextGetRun?: boolean;
  readonly holdCreateTurn?: boolean;
  readonly holdCreateConversation?: boolean;
  readonly holdNextGetConversation?: boolean;
  readonly holdBotPreview?: boolean;
  readonly holdBotTrial?: boolean;
  readonly failConversationNetwork?: boolean;
  readonly failReadThread?: boolean;
  readonly failBotModelNetwork?: boolean;
  readonly failWorkspaceIndex?: 'network' | 'forbidden-403' | 'not-found-404' | null;
  readonly retryTransitionMode?: 'none' | 'sync' | 'promise' | 'reconnecting-to-connected' | 'reconnecting-to-connected-async';
}

interface MacHarnessApi {
  render: (c: HarnessRenderConfig) => void;
  setRuntimeHealth: (h: 'connected' | 'reconnecting' | 'disconnected') => void;
  switchAdapter: (c: HarnessRenderConfig) => void;
  setFaults: (patch: HarnessFaultPatch, adapterIndex?: number) => void;
  updateDecisionVersion: (version: number, failDecisionSource503?: boolean) => void;
  resolveHeldHome: (mode?: 'ok' | 'snapshot' | '503' | 'network' | 'error', adapterIndex?: number) => number;
  resolveHeldRun: (mode?: 'ok-running' | 'ok-completed' | 'network' | '503', adapterIndex?: number) => number;
  resolveHeldTurn: (mode?: 'ok' | 'network' | 'throw-network' | 'throw-error', adapterIndex?: number) => number;
  resolveHeldConversation: (mode?: 'ok' | 'network' | 'throw-network' | 'throw-error', adapterIndex?: number) => number;
  resolveHeldGetConversation: (mode?: 'ok' | 'network', adapterIndex?: number) => number;
  getStats: (adapterIndex?: number) => HarnessStats;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

let server: http.Server | null = null;
let baseUrl = '';

test.beforeAll(async () => {
  execFileSync(process.execPath, [BUILD_SCRIPT], {
    env: { ...process.env, WB30_MAC_OUTPUT_DIR: OUTPUT_DIR },
    stdio: 'pipe',
  });

  server = http.createServer((req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
    const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
    const target = path.resolve(BUNDLE_DIR, rel);
    if (!target.startsWith(BUNDLE_DIR + path.sep) && target !== BUNDLE_DIR) {
      res.writeHead(403).end();
      return;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream' });
    fs.createReadStream(target).pipe(res);
  });

  await new Promise<void>((resolvePromise, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}/`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolvePromise) => server!.close(() => resolvePromise()));
    server = null;
  }
});

async function mountWorkbench(page: Page, config: HarnessRenderConfig): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.evaluate((cfg) => {
    const win = window as unknown as { __wb30MacHarness: { render: (c: HarnessRenderConfig) => void } };
    win.__wb30MacHarness.render(cfg);
  }, config);
  await expect(page.getByRole('heading', { name: '工作概览' })).toBeVisible();
}

async function readVisibleSurfaceText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText);
}

test('E-T1-01 (desktop real BYOS): H01/C03/B06/B08 pass inspectUiCopy with 0 部分接入, 0 可用位置, and 0 离线模拟', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });

  // H01 · Home Overview
  const h01Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(h01Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(h01Text).not.toContain('离线模拟');
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(0);

  // C03 · Chat Conversation
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  const c03Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(c03Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(c03Text).not.toContain('离线模拟');
  await expect(page.locator('[data-testid="workspace-execution-channel"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(0);

  // B06 · Bot Directory
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  const b06Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b06Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b06Text).not.toContain('离线模拟');
  expect(containsMandatoryByosNotice(b06Text)).toBe(false);

  // B08 · Bot Profile Overview (uses 适用项目 instead of 可用位置, honest knowledge/permissions, 0 部分接入)
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await expect(page.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('适用项目', { exact: true })).toBeVisible();
  const b08Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b08Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b08Text).not.toContain('可用位置');
  expect(b08Text).not.toContain('部分接入');
  expect(b08Text).not.toContain('离线模拟');

  // B11 · Model & Usage (no offline-stub limitation or conn-offline-stub leakage under real BYOS)
  await page.getByRole('tab', { name: '模型与用量' }).click();
  await expect(page.getByText('BYOS 内部自用通道')).toBeVisible();
  const b11Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b11Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b11Text).not.toContain('离线模拟');
  expect(b11Text).not.toContain('conn-offline-stub');
});

test('E-T1-01 (desktop offline-stub honesty): retains single compact 离线模拟 notice without false green', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'offline-stub',
    theme: 'light',
  });

  // H01 · single honest simulated badge
  const h01Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(h01Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toContainText('离线模拟');

  // C03 · single honest simulated badge (no duplicate top workspace-execution-channel)
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  const c03Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(c03Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  await expect(page.locator('[data-testid="workspace-execution-channel"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toContainText('离线模拟');

  // B11 · honest offline-stub notice without 部分接入 prefix
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await page.getByRole('tab', { name: '模型与用量' }).click();
  const b11Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b11Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b11Text).toContain('离线模拟');
  expect(b11Text).not.toContain('部分接入');
});

test('E-T1-02 (desktop Portal/fixed BYOS capsule): zero clipping in 1440x900 & 980x640, light & dark, Esc + click-outside', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mountWorkbench(page, {
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      theme,
    });

    await expect(page.locator('.wb30-notice')).toHaveCount(0);
    const capsule = page.getByTestId('byos-status-capsule');
    await expect(capsule).toBeVisible();
    await expect(capsule).toHaveAttribute('aria-expanded', 'false');

    await capsule.click();
    const popover = page.getByTestId('byos-status-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute('data-theme', theme);
    await expect(capsule).toHaveAttribute('aria-expanded', 'true');

    const noticeText = await popover.getByTestId('byos-boundary-notice-text').innerText();
    expect(noticeText.trim()).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(containsMandatoryByosNotice(noticeText)).toBe(true);

    // Must be portaled directly into document.body with position: fixed and zero clipping outside 64px rail
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 980, height: 640 },
    ]) {
      await page.setViewportSize(vp);
      const geom = await popover.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          inBody: el.parentElement === document.body,
          position: getComputedStyle(el).position,
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      });
      expect(geom.inBody).toBe(true);
      expect(geom.position).toBe('fixed');
      expect(geom.left).toBeGreaterThanOrEqual(64);
      expect(geom.right).toBeLessThanOrEqual(vp.width);
      expect(geom.top).toBeGreaterThanOrEqual(0);
      expect(geom.bottom).toBeLessThanOrEqual(vp.height);
      expect(geom.width).toBeGreaterThanOrEqual(200);
      expect(geom.height).toBeGreaterThanOrEqual(40);
    }

    // Esc closes popover and restores focus to capsule button
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await expect(capsule).toHaveAttribute('aria-expanded', 'false');
    await expect(capsule).toBeFocused();

    // Re-open and verify click-outside closes popover
    await capsule.click();
    await expect(popover).toBeVisible();
    await page.getByRole('heading', { name: '工作概览' }).click();
    await expect(popover).toHaveCount(0);

    // Verify hover while composer is focused closes on Escape WITHOUT stealing focus (#5111191758)
    const composerInput = page.getByRole('textbox', { name: '消息' });
    await composerInput.focus();
    await expect(composerInput).toBeFocused();
    await capsule.hover();
    await expect(popover).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await expect(composerInput).toBeFocused();

    // Move pointer away then re-hover to verify hover-open + hover-away close
    await page.getByRole('heading', { name: '工作概览' }).hover();
    await capsule.hover();
    await expect(popover).toBeVisible();
    await page.getByRole('heading', { name: '工作概览' }).hover();
    await expect(popover).toHaveCount(0);
  }
});

test('E-T1-01 (non-IP01 desktop + WB30 offline-stub): cold H01, historical C03, post-send H01, and B11 null channel stay honest (no false green)', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'offline-stub',
    simulateIp01Offline: false,
    modelExecutionChannelOverride: null,
    theme: 'light',
  });

  // Cold-open H01 must prefetch target bot model and honestly show single 离线模拟 banner
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toContainText('离线模拟');
  expect(inspectUiCopy(await readVisibleSurfaceText(page), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });

  // Cold-open historical C03 must prefetch latestRunId via getRun and show single 离线模拟 banner
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await expect(page.locator('[data-testid="workspace-execution-channel"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toContainText('离线模拟');

  // Send a turn in C03, then switch back to H01: must STILL honestly show 离线模拟
  const composerInput = page.getByRole('textbox', { name: '消息' });
  await composerInput.fill('请复核首批 6 家名单');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(composerInput).toHaveValue('');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作概览' })).toBeVisible();
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toContainText('离线模拟');

  // B11 with executionChannel: null + conn-offline-stub must NEVER borrow chat/workspace channel
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await page.getByRole('tab', { name: '模型与用量' }).click();
  const b11Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b11Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b11Text).toContain('离线模拟');
  expect(b11Text).not.toContain('BYOS 内部自用通道');
  expect(b11Text).not.toContain('部分接入');
});

test('E-T1-01 (desktop BYOK + G-P1-01 honest CreateBot draft + #5111191750 fallback overview)', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byok',
    omitBotOverview: true,
    theme: 'light',
  });

  // Real BYOK hides simulated banner on H01
  const h01Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(h01Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(h01Text).not.toContain('离线模拟');
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(0);

  // B06 -> CreateBotDialog honestly discloses local synthetic draft generation (G-P1-01)
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await page.getByRole('main').getByRole('button', { name: '新建 Bot' }).click();
  await expect(page.getByText('本地合成配置草稿（不消耗模型额度）')).toBeVisible();
  const dialogText = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(dialogText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  await page.keyboard.press('Escape');

  // B08 fallback overview (omitBotOverview: true) must NOT invent state.engineSelection.model as defaultModel (#5111191750)
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await expect(page.getByText('适用项目', { exact: true })).toBeVisible();
  await expect(page.getByText('未单独指定（随工作区默认）', { exact: true })).toBeVisible();
  const b08Text = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(b08Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b08Text).not.toContain('gemini-4-neon');
  expect(b08Text).not.toContain('可用位置');
  expect(b08Text).not.toContain('部分接入');

  // B11 under real BYOK shows 企业 BYOK 通道 with 0 离线模拟
  await page.getByRole('tab', { name: '模型与用量' }).click();
  await expect(page.getByText('企业 BYOK 通道')).toBeVisible();
  expect(await readVisibleSurfaceText(page)).not.toContain('离线模拟');
});

test('E-T1-01/02 (web chrome zero regression): keeps .wb30-notice, attachment notice, and 可用位置 unchanged', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    theme: 'light',
  });

  await expect(page.locator('.wb30-notice[data-testid="byos-boundary-notice-text"]')).toBeVisible();
  await expect(page.locator('.wb30-notice[data-testid="byos-boundary-notice-text"]')).toHaveText(
    INTERNAL_SELF_USE_NOTICE,
  );
  await expect(page.getByTestId('byos-status-capsule')).toHaveCount(0);
  await expect(page.getByText('部分接入 · 当前通道不支持传输附件。')).toBeVisible();

  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await expect(page.getByText('可用位置', { exact: true })).toBeVisible();
});

const LEAKED_INTERNAL_STRINGS = [
  'wb30-preview-owner',
  'operator_local',
  'wb30-buycn',
  'wb30-opcorbit',
  'proj_default',
  'Chief of Staff Coordinator',
  'Technical & Market Researcher',
  'Requirement Intake & Triage',
  'Implementation & Verification Engineer',
  'Release Gate & Audit Steward',
  'Coordinates multi-bot runs',
  'Performs read-only evidence synthesis',
] as const;

function expectNoInternalLeaks(surfaceText: string): void {
  for (const forbidden of LEAKED_INTERNAL_STRINGS) {
    expect(surfaceText, `Leaked internal/English template string: ${forbidden}`).not.toContain(forbidden);
  }
}

test('E-T3-01 (desktop raw DTO hygiene): H02/B06/B08/B09/B10/C03 scrub internal IDs & 5 built-in English templates while preserving custom English bot', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    fixturePreset: 'raw-ids-and-english-bots',
    theme: 'light',
  });

  // H01 + H02 decision drawer: wb30-preview-owner -> Zane, operator_local -> Zane, wb30-buycn -> BuyCN
  const h01Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(h01Text);
  expect(h01Text).toContain('BuyCN');
  expect(h01Text).toContain('Zane');

  await page.getByRole('button', { name: /查看并决定/ }).click();
  await expect(page.getByText('请整理首批试用客户推荐名单与核对依据。')).toBeVisible();
  const h02OriginalSection = page.locator('section', { hasText: '原始请求' });
  await expect(h02OriginalSection).toContainText('Zane');
  await expect(h02OriginalSection).not.toContainText('wb30-preview-owner');
  const h02Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(h02Text);
  expect(h02Text).toContain('Zane');
  expect(h02Text).toContain('BuyCN');
  await page.getByRole('button', { name: /关闭/ }).click();

  // B06 · Bot Directory (WB30 primary path): all 5 built-ins normalized to Chinese, custom bot_custom_99 preserved verbatim
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  const b06Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(b06Text);
  expect(inspectUiCopy(b06Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  for (const zh of [
    '幕僚长',
    '统筹进度、重要决定与跨 Bot 协同',
    '研究员',
    '核查资料、整理依据与方案对比',
    '需求专员',
    '整理需求反馈、拆解范围与分流任务',
    '工程师',
    '实现代码模块、隔离验证与交付测试',
    '发布专员',
    '核验发布门禁、审计回执与上线检查',
    'BuyCN',
    'Acme Custom Analyst',
    'Tracks weekly SaaS pricing',
  ]) {
    expect(b06Text).toContain(zh);
  }

  // B08 · Bot Profile Overview: spaces normalized (BuyCN / OpcOrbit / 默认项目) + custom space preserved (Acme Workspace)
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await expect(page.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  const b08Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(b08Text);
  expect(inspectUiCopy(b08Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(b08Text).toContain('研究员');
  expect(b08Text).toContain('核查资料、整理依据与方案对比');
  expect(b08Text).toContain('BuyCN');
  expect(b08Text).toContain('OpcOrbit');
  expect(b08Text).toContain('默认项目');
  expect(b08Text).toContain('Acme Workspace');

  // B09 · Role & B10 · Access stay free of raw projectId & English built-in templates
  await page.getByRole('tab', { name: '角色与指令' }).click();
  expectNoInternalLeaks(await readVisibleSurfaceText(page));
  await page.getByRole('tab', { name: '技能与权限' }).click();
  const b10Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(b10Text);
  expect(b10Text).toContain('BuyCN');

  // S1-02 · Projects page -> detail panel NeedsYouDecisionCard scrubs targetLabel (wb30-buycn -> BuyCN)
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目' }).click();
  await expect(page.getByTestId('workspace-project')).toBeVisible();
  await page.getByTestId('workspace-project').getByRole('button', { name: /批准首批试用名单/ }).click();
  const detailPanel = page.locator('.wb30-legacy-panel');
  await expect(detailPanel).toBeVisible();
  const detailText = await detailPanel.innerText();
  expectNoInternalLeaks(detailText);
  expect(detailText).toContain('BuyCN');
  expect(detailText).not.toContain('wb30-buycn');
  await detailPanel.getByRole('button', { name: '关闭' }).click();

  // B06 fallback path (when wb30DirectoryView is unavailable): eliminates `b.name + ' · ' + role(b.id)` English concat in desktop mode
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    fixturePreset: 'raw-ids-and-english-bots',
    omitDirectory: true,
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  const b06FallbackText = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(b06FallbackText);
  expect(b06FallbackText).toContain('幕僚长');
  expect(b06FallbackText).toContain('Acme Custom Analyst');
  expect(b06FallbackText).toContain('Tracks weekly SaaS pricing');
});

test('E-T3-01 (desktop C03 deduplication): 0 .wb30-turn-actions above composer & lossless footer actions on cited + plain non-ResultCard replies', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    fixturePreset: 'raw-ids-and-english-bots',
    theme: 'light',
  });

  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();

  const c03Text = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(c03Text);
  expect(inspectUiCopy(c03Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(c03Text).toContain('BuyCN');

  // 0 redundant .wb30-turn-actions above composer, and 0 duplicate top execution-channel banners
  await expect(page.locator('.wb30-turn-actions')).toHaveCount(0);
  await expect(page.locator('[data-testid="workspace-execution-channel"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="composer-execution-channel"]')).toHaveCount(0);

  const assistantArticles = page.locator('article[data-role="assistant"]');
  await expect(assistantArticles).toHaveCount(2);

  // 1) Cited assistant reply (msg-reply-1): all 4 actions clickable from message footer
  const citedReply = assistantArticles.nth(0);
  await citedReply.getByRole('button', { name: /1\s*处依据/ }).click();
  const drawer = page.locator('.wb30-drawer');
  await expect(drawer.getByRole('heading', { name: '本轮详情' })).toBeVisible();
  await expect(drawer.getByRole('tab', { name: '回答依据' })).toHaveAttribute('aria-selected', 'true');
  await expect(drawer).toContainText('试用报名表.xlsx');
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();
  await expect(drawer).toHaveCount(0);

  await citedReply.getByRole('button', { name: '执行记录' }).click();
  await expect(drawer.getByRole('heading', { name: '本轮详情' })).toBeVisible();
  await expect(drawer.getByRole('tab', { name: '执行记录' })).toHaveAttribute('aria-selected', 'true');
  await expect(drawer).toContainText('核对试用清单');
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();

  await citedReply.getByRole('button', { name: '拆分任务' }).click();
  await expect(drawer.getByRole('heading', { name: '拆分任务' })).toBeVisible();
  await drawer.getByRole('button', { name: '关闭拆分任务' }).click();

  await citedReply.getByRole('button', { name: '个人收藏', exact: true }).click();
  await expect(citedReply.getByRole('button', { name: '取消个人收藏', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // 2) Plain non-ResultCard reply (msg-reply-2, 0 citations, null runId): ALL 4 actions clickable from message footer
  const plainReply = assistantArticles.nth(1);
  await plainReply.getByRole('button', { name: /本轮详情/ }).click();
  await expect(drawer.getByRole('heading', { name: '本轮详情' })).toBeVisible();
  await expect(drawer.getByRole('tab', { name: '回答依据' })).toHaveAttribute('aria-selected', 'true');
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();

  await plainReply.getByRole('button', { name: '执行记录' }).click();
  await expect(drawer.getByRole('heading', { name: '本轮详情' })).toBeVisible();
  await expect(drawer.getByRole('tab', { name: '执行记录' })).toHaveAttribute('aria-selected', 'true');
  // S1-01 / G-P1-01: plain reply (runId: null) MUST stay honestly empty and never cross-bind msg-reply-1's run-trial-1
  const plainRunText = await drawer.innerText();
  expect(plainRunText).not.toContain('核对试用清单');
  expect(plainRunText).not.toContain('req-1');
  expect(plainRunText).not.toContain('rcpt-1');
  await drawer.getByRole('tab', { name: '模型与用量' }).click();
  const plainUsageText = await drawer.innerText();
  expect(plainUsageText).not.toContain('req-1');
  expect(plainUsageText).not.toContain('rcpt-1');
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();

  // Switching back to citedReply (runId: run-trial-1) still displays its own run steps accurately
  await citedReply.getByRole('button', { name: '执行记录' }).click();
  await expect(drawer.getByRole('tab', { name: '执行记录' })).toHaveAttribute('aria-selected', 'true');
  await expect(drawer).toContainText('核对试用清单');
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();

  await plainReply.getByRole('button', { name: '拆分任务' }).click();
  await expect(drawer.getByRole('heading', { name: '拆分任务' })).toBeVisible();
  await drawer.getByRole('button', { name: '关闭拆分任务' }).click();

  await plainReply.getByRole('button', { name: '个人收藏', exact: true }).click();
  await expect(plainReply.getByRole('button', { name: '取消个人收藏', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('E-T3-01 (web chrome zero regression on C03): keeps .wb30-turn-actions, top channel banner, and original message footer unchanged', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    fixturePreset: 'raw-ids-and-english-bots',
    theme: 'light',
  });

  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();

  await expect(page.locator('.wb30-turn-actions')).toHaveCount(1);
  await expect(page.locator('.wb30-turn-actions').getByRole('button', { name: '依据追溯' })).toBeVisible();
  await expect(page.locator('.wb30-turn-actions').getByRole('button', { name: '执行记录' })).toBeVisible();
  await expect(page.locator('.wb30-turn-actions').getByRole('button', { name: '拆分任务' })).toBeVisible();
  await expect(page.locator('.wb30-turn-actions').getByRole('button', { name: '保存个人成果书签' })).toBeVisible();
  await expect(page.locator('[data-testid="workspace-execution-channel"]')).toHaveCount(1);

  const citedReply = page.locator('article[data-role="assistant"]').nth(0);
  await expect(citedReply.getByRole('button', { name: /1\s*处依据/ })).toBeVisible();
  await expect(citedReply.getByRole('button', { name: '执行记录' })).toHaveCount(0);
  await expect(citedReply.getByRole('button', { name: '拆分任务' })).toHaveCount(0);

  // Bugbot #5111592066: Web BotDirectory fallback must not reattach raw English template names before Chinese responsibilities
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    fixturePreset: 'raw-ids-and-english-bots',
    omitDirectory: true,
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  const webFallbackDirText = await readVisibleSurfaceText(page);
  expectNoInternalLeaks(webFallbackDirText);
  expect(webFallbackDirText).not.toContain('Chief of Staff Coordinator · ');
  expect(webFallbackDirText).not.toContain('Technical & Market Researcher · ');
  expect(webFallbackDirText).toContain('幕僚长');
  expect(webFallbackDirText).toContain('研究员');
  expect(webFallbackDirText).toContain('Acme Custom Analyst');
  expect(webFallbackDirText).toContain('Tracks weekly SaaS pricing');
});

function parseRgb(cssColor: string): readonly [number, number, number] {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(cssColor);
  if (!m) throw new Error(`Unable to parse RGB color: ${cssColor}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function rgbContrastRatio(fgCss: string, bgCss: string): number {
  const lum = (rgb: readonly [number, number, number]) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const l1 = lum(parseRgb(fgCss));
  const l2 = lum(parseRgb(bgCss));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('E-T2-01 (desktop live status indicators & H01 side-by-side active tasks · light & dark)', async ({ page }) => {
  for (const theme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mountWorkbench(page, {
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'live-status-and-tasks',
      theme,
    });

    const agendaSection = page.getByTestId('home-agenda-section');
    const tasksSection = page.getByTestId('home-active-tasks');
    await expect(agendaSection).toBeVisible();
    await expect(tasksSection).toBeVisible();
    await expect(tasksSection.getByRole('heading', { name: '后台进行中任务' })).toBeVisible();
    await expect(tasksSection.getByRole('button', { name: /首批试用方案/ })).toBeVisible();
    await expect(tasksSection).toContainText('研究员 · OpcOrbit');
    await expect(tasksSection).toContainText('运行中');

    // Inspect H01 copy hygiene in both light and dark themes
    const h01Text = await readVisibleSurfaceText(page);
    expect(inspectUiCopy(h01Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    expect(h01Text).not.toContain('部分接入');

    // Physical side-by-side dual-column layout at 1440x900
    const agendaBox = (await agendaSection.boundingBox())!;
    const tasksBox = (await tasksSection.boundingBox())!;
    expect(Math.abs(agendaBox.y - tasksBox.y)).toBeLessThanOrEqual(4);
    expect(agendaBox.x + agendaBox.width).toBeLessThanOrEqual(tasksBox.x + 1);
    expect(Math.abs(agendaBox.width - tasksBox.width)).toBeLessThanOrEqual(4);

    // Computed contrast >= 4.5:1 for active task status badge
    const badgeColors = await tasksSection.locator('span', { hasText: '运行中' }).first().evaluate((el) => {
      const style = getComputedStyle(el);
      return { color: style.color, backgroundColor: style.backgroundColor };
    });
    expect(rgbContrastRatio(badgeColors.color, badgeColors.backgroundColor)).toBeGreaterThanOrEqual(4.5);

    // Narrow viewport (< 720px container width with sidebar expanded) stacks vertically without overflow
    await page.setViewportSize({ width: 980, height: 640 });
    const narrowAgendaBox = (await agendaSection.boundingBox())!;
    const narrowTasksBox = (await tasksSection.boundingBox())!;
    expect(narrowTasksBox.y).toBeGreaterThanOrEqual(narrowAgendaBox.y + narrowAgendaBox.height - 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    // Click active background task in H01 -> jumps directly to conversation A (C03)
    await tasksSection.getByRole('button', { name: /首批试用方案/ }).click();
    await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();

    // Left sidebar shows precise per-conversation indicators: A=running, B=needs_decision, sibling C=idle (NO botId broadcast!)
    const chatNav = page.getByRole('navigation', { name: '对话导航' });
    const rowA = chatNav.getByRole('button', { name: '首批试用方案', exact: true });
    const rowB = chatNav.getByRole('button', { name: '定价复核讨论', exact: true });
    const rowC = chatNav.getByRole('button', { name: '历史归档讨论', exact: true });

    const indA = rowA.locator('[data-run-indicator="running"]');
    const indB = rowB.locator('[data-run-indicator="needs_decision"]');
    const indC = rowC.locator('[data-run-indicator="idle"]');
    await expect(indA).toBeVisible();
    await expect(indA).toHaveAttribute('aria-label', '运行中');
    await expect(indB).toBeVisible();
    await expect(indB).toHaveAttribute('aria-label', '待决定');
    await expect(indC).toBeVisible();
    await expect(indC).toHaveAttribute('aria-label', '空闲');
    await expect(rowC.locator('[data-run-indicator="running"]')).toHaveCount(0);
    await expect(rowC.locator('[data-run-indicator="needs_decision"]')).toHaveCount(0);

    // Verify 8x8 dot geometry and computed contrast >= 4.5:1 against row/panel backgrounds
    for (const [indicator, mode] of [
      [indA, 'fill'],
      [indB, 'fill'],
      [indC, 'border'],
    ] as const) {
      const box = (await indicator.boundingBox())!;
      expect(Math.round(box.width)).toBe(8);
      expect(Math.round(box.height)).toBe(8);
      const colors = await indicator.evaluate((el, colorMode) => {
        const indStyle = getComputedStyle(el);
        const fg = colorMode === 'border' ? indStyle.borderTopColor : indStyle.backgroundColor;
        const row = el.closest('button');
        const panel = el.closest('aside');
        const rowBg = row ? getComputedStyle(row).backgroundColor : 'rgba(0, 0, 0, 0)';
        const panelBg = panel ? getComputedStyle(panel).backgroundColor : 'rgb(247, 248, 250)';
        const bg = rowBg && !rowBg.endsWith(', 0)') && rowBg !== 'transparent' ? rowBg : panelBg;
        return { fg, bg };
      }, mode);
      expect(rgbContrastRatio(colors.fg, colors.bg)).toBeGreaterThanOrEqual(4.5);
    }

    const c03Text = await readVisibleSurfaceText(page);
    expect(inspectUiCopy(c03Text, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  }
});

test('E-T2-01 (desktop honest empty tasks + web chrome zero regression)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'empty-tasks',
    theme: 'light',
  });

  const tasksSection = page.getByTestId('home-active-tasks');
  await expect(tasksSection).toBeVisible();
  await expect(tasksSection).toContainText('当前无后台运行中任务');
  const emptyText = await readVisibleSurfaceText(page);
  expect(inspectUiCopy(emptyText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expect(emptyText).not.toContain('部分接入');

  // Web chrome must NOT expose desktop dual-column active tasks or sidebar run indicators
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    runtimePreset: 'live-status-and-tasks',
    theme: 'light',
  });
  await expect(page.getByTestId('home-overview-pair')).toHaveCount(0);
  await expect(page.getByTestId('home-active-tasks')).toHaveCount(0);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.locator('[data-run-indicator]')).toHaveCount(0);
});

test('E-T2-01 (R1->R2 bot-only tasks · G-P1-01 / #5114286119 / #5114286134): never fabricates currentProject or opens blank 新建对话', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'bot-only-tasks',
    theme: 'light',
  });

  const tasksSection = page.getByTestId('home-active-tasks');
  await expect(tasksSection).toBeVisible();
  const cosTaskBtn = tasksSection.getByRole('button', { name: /幕僚长 正在执行/ });
  const researcherTaskBtn = tasksSection.getByRole('button', { name: /研究员 等待确认/ });
  await expect(cosTaskBtn).toBeVisible();
  await expect(researcherTaskBtn).toBeVisible();

  // #5114286134 / G-S2-05: bot-only tasks have unknown space -> must NOT fabricate OpcOrbit/BuyCN or trailing separator
  const cosText = await cosTaskBtn.innerText();
  const researcherText = await researcherTaskBtn.innerText();
  expect(cosText).not.toContain('OpcOrbit');
  expect(cosText).not.toContain('·');
  expect(researcherText).not.toContain('OpcOrbit');
  expect(researcherText).not.toContain('·');
  expect(inspectUiCopy(await readVisibleSurfaceText(page), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });

  // Clicking running bot-only task (no conversationId) -> navigates to Bot Profile (NEVER blank 新建对话)
  await cosTaskBtn.click();
  await expect(page.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: '新建对话' })).toHaveCount(0);

  // Return to H01 and click waiting_human bot-only task with verified decision source -> opens verified conversation (NEVER 新建对话)
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工作概览' })).toBeVisible();
  await tasksSection.getByRole('button', { name: /研究员 等待确认/ }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '新建对话' })).toHaveCount(0);

  // With unverified decision source, clicking waiting_human bot-only task opens H02 decision drawer (NEVER 新建对话)
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'bot-only-tasks',
    unverifiedDecisionSource: true,
    theme: 'light',
  });
  await page.getByTestId('home-active-tasks').getByRole('button', { name: /研究员 等待确认/ }).click();
  await expect(page.getByRole('heading', { name: '查看并决定' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '新建对话' })).toHaveCount(0);
});

test('E-T2-01 (R1->R2 failed run reload recovery & mid-flight cancellation · #5114286125 / #5114286137 / G-S2-03)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'delayed-run-recovery',
    theme: 'light',
  });

  // #5114286125: first getRun + getHome transient failure does NOT permanently stick in prefetchedRunsRef;
  // triggering native H01 Retry bumps revision and recovers run + decision source cleanly.
  const tasksSection = page.getByTestId('home-active-tasks');
  await expect(tasksSection).toBeVisible();
  await expect(page.getByRole('alert', { name: /加载失败，暂时无法读取待决定与收件箱/ })).toBeVisible();
  await page.getByRole('button', { name: '重试' }).first().click();

  await expect(tasksSection.getByRole('button', { name: /首批试用方案/ })).toBeVisible();
  await expect(tasksSection).toContainText('研究员 · OpcOrbit');
  await expect(tasksSection).toContainText('运行中');

  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  const chatNav = page.getByRole('navigation', { name: '对话导航' });
  await expect(chatNav.getByRole('button', { name: '首批试用方案', exact: true }).locator('[data-run-indicator="running"]')).toBeVisible();
  await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toBeVisible();
  await expect(chatNav.getByRole('button', { name: '历史归档讨论', exact: true }).locator('[data-run-indicator="idle"]')).toBeVisible();

  // #5114286137: mutating trackedRunIdsSig while getRun('run-trial-1') is mid-flight never discards & permanently skips run-trial-1
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'midflight-cancel-run',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).click();
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();
  // Despite trackedRunIdsSig changing mid-flight, run-trial-1 is re-fetched and lights up 首批试用方案 + H01 task
  await expect(chatNav.getByRole('button', { name: '首批试用方案', exact: true }).locator('[data-run-indicator="running"]')).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByTestId('home-active-tasks').getByRole('button', { name: /首批试用方案/ })).toBeVisible();
});

test('E-T4-01 (desktop Cmd+K quick-switcher, Cmd+Backslash collapse, IME/<dialog open>/BotProfile leave guards, Web zero regression)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    fixturePreset: 'raw-ids-and-english-bots',
    runtimePreset: 'live-status-and-tasks',
    theme: 'light',
  });

  const mainEl = page.locator('main.wb30-main');
  const navPanel = page.locator('aside[aria-labelledby]').first();
  const workbenchEl = page.locator('.wb30-workbench');
  const composerInput = page.getByRole('textbox', { name: '消息' });

  // Negative control 1: <dialog open> blocks both Meta+K and Meta+Backslash
  await page.evaluate(() => {
    const dlg = document.createElement('dialog');
    dlg.id = 'test-modal-guard';
    dlg.setAttribute('open', '');
    dlg.textContent = 'Modal guard';
    document.body.appendChild(dlg);
  });
  await page.keyboard.press('Meta+k');
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');
  await expect(navPanel).toBeVisible();
  await page.evaluate(() => document.getElementById('test-modal-guard')?.remove());

  // Negative control 2: IME composition (compositionstart & isComposing: true) blocks Meta+K and Meta+Backslash
  await composerInput.focus();
  await composerInput.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
  await page.keyboard.press('Meta+k');
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');
  await composerInput.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, isComposing: true, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, isComposing: true, bubbles: true }));
  });
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');

  // Cmd+\ collapses 240px secondary nav and grows main width by ~240px, then expands back
  const beforeMainWidth = (await mainEl.boundingBox())!.width;
  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).toHaveAttribute('data-nav-collapsed', 'true');
  await expect(navPanel).toBeHidden();
  const collapsedMainWidth = (await mainEl.boundingBox())!.width;
  expect(collapsedMainWidth - beforeMainWidth).toBeGreaterThanOrEqual(235);
  expect(collapsedMainWidth - beforeMainWidth).toBeLessThanOrEqual(245);

  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');
  await expect(navPanel).toBeVisible();
  expect(Math.abs((await mainEl.boundingBox())!.width - beforeMainWidth)).toBeLessThanOrEqual(2);

  // Cmd+K opens centered quick-switcher (role=dialog, aria-modal=true, display-hygiene clean, combobox aria-activedescendant) and Esc restores focus
  await composerInput.focus();
  await expect(composerInput).toBeFocused();
  await page.keyboard.press('Meta+k');
  const switcher = page.getByTestId('wb30-quick-switcher');
  await expect(switcher).toBeVisible();
  await expect(switcher).toHaveAttribute('role', 'dialog');
  await expect(switcher).toHaveAttribute('aria-modal', 'true');
  const switcherInput = switcher.getByRole('combobox', { name: '搜索会话、Bot 或视图' });
  await expect(switcherInput).toHaveAttribute('aria-controls', 'wb30-cmdk-listbox');
  await expect(switcherInput).toHaveAttribute('aria-activedescendant', 'wb30-cmdk-opt-0');
  const switcherText = await switcher.innerText();
  expect(inspectUiCopy(switcherText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  expectNoInternalLeaks(switcherText);

  // Codex R2 S2 / S2-01: starting from H01 (NOT item 0 首批试用方案), focusing close button and pressing Enter closes switcher without navigating to item 0
  const closeBtn = switcher.getByRole('button', { name: '关闭快速切换' });
  await closeBtn.focus();
  await expect(closeBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(switcher).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '工作概览' })).toBeVisible();
  await expect(composerInput).toBeFocused();

  // Cmd+K + ArrowDown updates aria-activedescendant -> Enter navigates to second conversation (定价复核讨论)
  await page.keyboard.press('Meta+k');
  await expect(switcher).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(switcherInput).toHaveAttribute('aria-activedescendant', 'wb30-cmdk-opt-1');
  await page.keyboard.press('Enter');
  await expect(switcher).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();

  // Close-button Enter guard from second thread (定价复核讨论) also stays put instead of jumping to item 0 (首批试用方案)
  await page.keyboard.press('Meta+k');
  await expect(switcher).toBeVisible();
  await switcher.getByRole('button', { name: '关闭快速切换' }).focus();
  await page.keyboard.press('Enter');
  await expect(switcher).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();

  // Esc closes switcher and restores focus cleanly
  await page.keyboard.press('Meta+k');
  await expect(switcher).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(switcher).toHaveCount(0);

  // Bugbot #5114677716: Cmd+K respects dirty BotProfile leave guard and never silently discards unsaved edits
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await page.getByRole('tab', { name: '角色与指令' }).click();
  const roleInstructions = page.getByRole('textbox', { name: '工作指令' });
  await roleInstructions.fill('未保存的指令草稿内容');

  await page.keyboard.press('Meta+k');
  await expect(switcher).toBeVisible();
  await switcherInput.fill('工作概览');
  await page.keyboard.press('Enter');
  await expect(switcher).toHaveCount(0);
  const leaveDialog = page.getByRole('dialog', { name: '放弃未保存的修改？' });
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.getByRole('button', { name: '继续编辑' }).click();
  await expect(leaveDialog).toHaveCount(0);
  await expect(roleInstructions).toHaveValue('未保存的指令草稿内容');

  await page.keyboard.press('Meta+k');
  await expect(switcher).toBeVisible();
  await switcherInput.fill('首批试用方案');
  await page.keyboard.press('Enter');
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.getByRole('button', { name: '放弃并离开' }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();

  // Web chrome zero regression: Meta+\ does not collapse nav, Meta+K opens legacy search panel
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    theme: 'light',
  });
  await page.keyboard.press('Meta+Backslash');
  await expect(page.locator('.wb30-workbench')).not.toHaveAttribute('data-nav-collapsed', 'true');
  await page.keyboard.press('Meta+k');
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await expect(page.locator('.wb30-legacy-panel')).toBeVisible();
});

test('E-T4-02 (980x640 dual-drawer overlay for H02 & C03 TurnDrawer): main >= 520px, zero overflow, Tab trap, modal Cmd+K/Cmd+\\ block, Esc & backdrop focus restore', async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 640 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    fixturePreset: 'raw-ids-and-english-bots',
    theme: 'light',
  });

  const workbenchEl = page.locator('.wb30-workbench');
  // 1) H02 Decision Drawer overlay in HomeWorkspace
  const openDecisionBtn = page.getByRole('button', { name: /查看并决定/ });
  await openDecisionBtn.click();
  const homeDialog = page.locator('aside[role="dialog"][aria-modal="true"]');
  await expect(homeDialog).toBeVisible();
  await expect(page.locator('[data-drawer-mode="overlay"]')).toHaveCount(1);
  await expect(page.getByTestId('home-drawer-backdrop')).toBeVisible();
  expect(inspectUiCopy(await readVisibleSurfaceText(page), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });

  // Main column MUST stay visible with width >= 520px (never display: none) and zero horizontal overflow
  const homeGeom = await page.evaluate(() => {
    const today = document.querySelector<HTMLElement>('[data-testid="workspace-today"]');
    const mainCol = today?.parentElement;
    const rect = mainCol?.getBoundingClientRect();
    return {
      display: mainCol ? getComputedStyle(mainCol).display : 'none',
      width: rect?.width ?? 0,
      mainOverflow: mainCol ? mainCol.scrollWidth <= mainCol.clientWidth + 1 : false,
      docOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    };
  });
  expect(homeGeom.display).not.toBe('none');
  expect(homeGeom.width).toBeGreaterThanOrEqual(520);
  expect(homeGeom.mainOverflow).toBe(true);
  expect(homeGeom.docOverflow).toBe(true);

  // Modal H02 overlay blocks Cmd+K and Cmd+\ penetration and preserves focus inside drawer
  await page.keyboard.press('Meta+k');
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');
  expect(await homeDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

  // Tab & Shift+Tab trap focus strictly inside H02 overlay dialog
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    expect(await homeDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Shift+Tab');
    expect(await homeDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }

  // Esc closes H02 drawer and restores exact focus to trigger button
  await page.keyboard.press('Escape');
  await expect(homeDialog).toHaveCount(0);
  await expect(openDecisionBtn).toBeFocused();

  // Backdrop click also closes and restores focus
  await openDecisionBtn.click();
  await expect(homeDialog).toBeVisible();
  await page.getByTestId('home-drawer-backdrop').click({ position: { x: 20, y: 120 } });
  await expect(homeDialog).toHaveCount(0);
  await expect(openDecisionBtn).toBeFocused();

  // 2) C03 TurnDrawer overlay at 980x640
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();

  const citedTrigger = page.locator('article[data-role="assistant"]').first().getByRole('button', { name: /1\s*处依据/ });
  await citedTrigger.click();

  const turnDialog = page.locator('.wb30-drawer aside[role="dialog"][aria-modal="true"]');
  await expect(turnDialog).toBeVisible();
  await expect(page.getByTestId('turn-drawer-backdrop')).toBeVisible();

  const chatGeom = await page.evaluate(() => {
    const chat = document.querySelector<HTMLElement>('[data-testid="workspace-chat"]');
    const rect = chat?.getBoundingClientRect();
    return {
      display: chat ? getComputedStyle(chat).display : 'none',
      width: rect?.width ?? 0,
      chatOverflow: chat ? chat.scrollWidth <= chat.clientWidth + 1 : false,
      docOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    };
  });
  expect(chatGeom.display).not.toBe('none');
  expect(chatGeom.width).toBeGreaterThanOrEqual(520);
  expect(chatGeom.chatOverflow).toBe(true);
  expect(chatGeom.docOverflow).toBe(true);

  // Modal TurnDrawer overlay blocks Cmd+K and Cmd+\ penetration and preserves focus inside drawer
  await page.keyboard.press('Meta+k');
  await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
  await page.keyboard.press('Meta+Backslash');
  await expect(workbenchEl).not.toHaveAttribute('data-nav-collapsed', 'true');
  expect(await turnDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

  // Tab & Shift+Tab trap focus strictly inside TurnDrawer overlay dialog
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    expect(await turnDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Shift+Tab');
    expect(await turnDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }

  // Esc closes TurnDrawer and restores exact focus to citedTrigger
  await page.keyboard.press('Escape');
  await expect(turnDialog).toHaveCount(0);
  await expect(citedTrigger).toBeFocused();

  // Backdrop click on TurnDrawer also closes and restores focus
  const runTrigger = page.locator('article[data-role="assistant"]').first().getByRole('button', { name: '执行记录' });
  await runTrigger.click();
  await expect(turnDialog).toBeVisible();
  await page.getByTestId('turn-drawer-backdrop').click({ position: { x: 20, y: 120 } });
  await expect(turnDialog).toHaveCount(0);
  await expect(runTrigger).toBeFocused();

  // Web chrome zero regression at 980x640: does not activate desktop overlay mode
  await mountWorkbench(page, {
    chromeVariant: 'web',
    executionChannel: 'offline-stub',
    theme: 'light',
  });
  await page.getByRole('button', { name: /查看并决定/ }).click();
  await expect(page.getByTestId('home-drawer-backdrop')).toHaveCount(0);
  await expect(page.locator('[data-drawer-mode="overlay"]')).toHaveCount(0);
});

test('E-T4-03-A (height: 100% under 40px status bar): zero bottom composer clipping & zero double scrollbars on H01 and C03', async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 640 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    withTopStatusBar: true,
    theme: 'light',
  });

  const assertZeroClip = async () => {
    const geom = await page.evaluate(() => {
      const wb = document.querySelector<HTMLElement>('.wb30-workbench');
      const textarea = document.querySelector<HTMLElement>('textarea[aria-label="消息"]');
      const sendBtn = document.querySelector<HTMLElement>('button[type="submit"][aria-label="发送"]');
      return {
        wbHeight: wb?.getBoundingClientRect().height ?? 0,
        wbBottom: wb?.getBoundingClientRect().bottom ?? 9999,
        textareaBottom: textarea?.getBoundingClientRect().bottom ?? 9999,
        sendBottom: sendBtn?.getBoundingClientRect().bottom ?? 9999,
        docScrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
      };
    });
    expect(geom.wbHeight).toBeLessThanOrEqual(600.5);
    expect(geom.wbBottom).toBeLessThanOrEqual(geom.viewportHeight + 0.5);
    expect(geom.textareaBottom).toBeLessThanOrEqual(geom.viewportHeight);
    expect(geom.sendBottom).toBeLessThanOrEqual(geom.viewportHeight);
    expect(geom.docScrollHeight).toBeLessThanOrEqual(geom.viewportHeight);
  };
  await assertZeroClip();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await assertZeroClip();
});

const shotDir = path.join(OUTPUT_DIR, 'shots');
const secondaryHeader = 'nav[aria-label="主导航"] + :is(aside, dialog)[aria-labelledby] > header';
const primaryHeader = '.wb30-primary header';
const interactive = 'button, a, input, select, textarea, summary, [role="button"], [aria-haspopup], [contenteditable="true"]';

async function measureOverlay(page: Page, secondaryHidden: boolean, actionCount: number) {
  const secondary = page.locator(secondaryHeader);
  const primary = page.locator(primaryHeader);
  await expect(page.locator('.wb30-workbench')).toHaveAttribute('data-overlay-titlebar', 'true');
  await expect(primary).toBeVisible();
  if (secondaryHidden) await expect(secondary).toBeHidden();
  else await expect(secondary).toBeVisible();
  for (const [header, count] of [[secondary, 1], [primary, actionCount]] as const) {
    await expect(header).toHaveAttribute('data-tauri-drag-region', 'deep');
    const controls = header.locator(interactive);
    await expect(controls).toHaveCount(count);
    for (const control of await controls.all()) await expect(control).toHaveAttribute('data-tauri-drag-region', 'false');
  }

  const geometry = await page.evaluate(({ interactive, secondaryHeader, primaryHeader }) => {
    const rail = document.querySelector('nav[aria-label="主导航"]')!;
    const [brand, firstNav] = rail.querySelectorAll('button');
    const main = document.querySelector('main.wb30-main')!;
    const title = document.querySelector(primaryHeader)!.firstElementChild!;
    const navTitle = document.querySelector(secondaryHeader)!.firstElementChild!;
    const candidates = document.querySelectorAll([
      interactive, 'h1, h2, h3, h4, h5, h6, [role="heading"]', 'header > *', 'header svg',
      'nav[aria-label="主导航"] span', '.wb30-decision-return-banner',
    ].join(', '));
    const collisions = [];
    let checked = 0;
    for (const node of candidates) {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(node).visibility === 'hidden') continue;
      checked++;
      const dx = Math.max(0, Math.min(84, rect.right) - Math.max(14, rect.left));
      const dy = Math.max(0, Math.min(38, rect.bottom) - Math.max(14, rect.top));
      if (dx * dy > 0) collisions.push({ tag: node.tagName, x: rect.x, y: rect.y, area: dx * dy });
    }
    return {
      railWidth: rail.getBoundingClientRect().width, brandTop: brand!.getBoundingClientRect().top,
      firstNavTop: firstNav!.getBoundingClientRect().top, mainLeft: main.getBoundingClientRect().left,
      titleLeft: title.getBoundingClientRect().left,
      navTitleLeft: navTitle.getClientRects().length ? navTitle.getBoundingClientRect().left : null,
      checked, collisions,
    };
  }, { interactive, secondaryHeader, primaryHeader });
  expect(geometry.railWidth).toBe(64);
  expect(geometry.brandTop).toBeGreaterThanOrEqual(44);
  expect(geometry.firstNavTop).toBeGreaterThanOrEqual(44);
  expect(geometry.mainLeft).toBe(secondaryHidden ? 64 : 304);
  expect(geometry.titleLeft).toBeGreaterThanOrEqual(96);
  if (secondaryHidden) expect(geometry.navTitleLeft).toBeNull();
  else expect(geometry.navTitleLeft).toBeGreaterThanOrEqual(96);
  expect(geometry.collisions).toEqual([]);
  return geometry;
}

for (const [width, height, theme] of [[1440, 900, 'light'], [1440, 900, 'dark'], [980, 640, 'light']] as const) {
  test(`E-T4-04 / E-SHOT-01 · desktop headers, traffic lights & captures ${width}×${height} ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await mountWorkbench(page, {
      chromeVariant: 'desktop', executionChannel: 'byos_internal_self_use', theme,
      fixturePreset: 'raw-ids-and-english-bots', runtimePreset: 'live-status-and-tasks',
    });
    const root = page.locator('.wb30-workbench');
    await expect(root).toHaveAttribute('data-theme', theme);
    const rail = page.getByRole('navigation', { name: '主导航' });
    const records: Record<string, Awaited<ReturnType<typeof measureOverlay>>> = {};
    const size = width === 980 ? '980x640' : '1440';
    fs.mkdirSync(shotDir, { recursive: true });

    async function capture(view: string, collapsed = false) {
      const text = await readVisibleSurfaceText(page);
      expectNoInternalLeaks(text);
      expect(inspectUiCopy(text, 'main_card').violations).toEqual([]);
      await page.mouse.move(width - 1, height - 1);
      await page.screenshot({
        path: path.join(shotDir, `${view}-${theme}-${size}${collapsed ? '-collapsed' : ''}.png`),
        animations: 'disabled', caret: 'hide',
      });
    }

    async function checkBoth(view: string, actions: number) {
      records[view] = await measureOverlay(page, false, actions);
      if (width === 1440 && view !== 'projects') await capture(view);
      await page.keyboard.press('Meta+Backslash');
      await expect(root).toHaveAttribute('data-nav-collapsed', 'true');
      records[view + '-collapsed'] = await measureOverlay(page, true, actions);
      if (width === 980 && (view === 'h01' || view === 'c03')) await capture(view, true);
      await page.keyboard.press('Meta+Backslash');
      await expect(page.locator(secondaryHeader)).toBeVisible();
    }

    await expect(page.getByTestId('home-active-tasks')).toContainText('运行中');
    await checkBoth('h01', 2);
    // Collapse before opening H02 because the narrow modal owns keyboard input.
    for (const collapsed of [false, true]) {
      if (collapsed) await page.keyboard.press('Meta+Backslash');
      await page.getByRole('button', { name: /查看并决定/ }).click();
      await expect(page.getByText('请整理首批试用客户推荐名单与核对依据。')).toBeVisible();
      records[collapsed ? 'h02-collapsed' : 'h02'] = await measureOverlay(page, collapsed, 2);
      if (!collapsed && (width === 980 || theme === 'dark')) await capture('h02');
      if (width === 1440) {
        await page.getByRole('button', { name: '展开右栏' }).click();
        const title = page.locator('[data-home-panel-title]');
        await expect(page.locator(primaryHeader)).toBeHidden();
        await expect(title.locator('..')).toHaveAttribute('data-tauri-drag-region', 'deep');
        expect((await title.boundingBox())!.x).toBeGreaterThanOrEqual(96);
        await expect(page.getByRole('button', { name: '还原右栏' })).toHaveAttribute('data-tauri-drag-region', 'false');
        await expect(page.getByRole('button', { name: '关闭右栏' })).toHaveAttribute('data-tauri-drag-region', 'false');
      }
      await page.getByRole('button', { name: '关闭右栏' }).click();
      if (collapsed) await page.keyboard.press('Meta+Backslash');
    }

    await rail.getByRole('button', { name: '对话' }).click();
    await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
    await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
    await expect(page.locator('article[data-role="assistant"]').first()).toBeVisible();
    await checkBoth('c03', 4);
    const searchTrigger = page.locator(primaryHeader).locator('button[aria-label="搜索对话"]');
    await searchTrigger.click();
    const searchHeader = page.locator('.wb30-legacy-panel .wb30-bar');
    await expect(searchHeader).toContainText('搜索对话和资料');
    await expect(searchHeader).toHaveAttribute('data-tauri-drag-region', 'deep');
    const close = searchHeader.getByRole('button', { name: '关闭' });
    await expect(close).toHaveAttribute('data-tauri-drag-region', 'false');
    await close.click();
    await expect(searchHeader).toHaveCount(0);
    // A panel's deferred focus restoration must not steal Enter from the next modal.
    await page.keyboard.press('Meta+k');
    const closeSwitcher = page.getByRole('button', { name: '关闭快速切换' });
    await closeSwitcher.focus();
    await searchTrigger.evaluate(el => (el as HTMLElement).focus());
    expect(await closeSwitcher.evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('wb30-quick-switcher')).toHaveCount(0);
    await page.getByRole('button', { name: '查看全部 Bot' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: '搜索名称或职责' })).toHaveAttribute('data-tauri-drag-region', 'false');
    await expect(page.locator('.wb30-primary').getByRole('button', { name: '新建 Bot', exact: true })).toHaveAttribute('data-tauri-drag-region', 'false');
    const book = page.locator('.wb30-primary [data-icon="book"]').first();
    await expect(book).toHaveCSS('color', theme === 'dark' ? 'rgb(191, 208, 255)' : 'rgb(55, 89, 191)');
    await expect(book).toHaveCSS('background-color', theme === 'dark' ? 'rgb(51, 68, 114)' : 'rgb(230, 238, 255)');
    await checkBoth('b06', 0);
    await page.getByRole('button', { name: '查看 研究员 概览' }).click();
    await expect(page.getByText('适用项目', { exact: true })).toBeVisible();
    await checkBoth('b08', 1);
    await page.locator(primaryHeader).getByRole('button', { name: '全部 Bot' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
    await rail.getByRole('button', { name: '项目', exact: true }).click();
    await expect(page.locator('.wb30-primary .wb30-bar > b')).toHaveText('项目');
    await checkBoth('projects', 3);

    fs.writeFileSync(path.join(shotDir, `geometry-${theme}-${size}.json`), JSON.stringify(records, null, 2));
  });
}

test('E-T4-04 · default Web omits drag regions and keeps the original rail and header spacing', async ({ page }) => {
  // Intentionally omit chromeVariant to exercise the workbench default.
  await page.goto(baseUrl);
  await page.evaluate(() => {
    const host = window as unknown as { __wb30MacHarness: { render(config: Pick<HarnessRenderConfig, 'executionChannel'>): void } };
    host.__wb30MacHarness.render({ executionChannel: 'byos_internal_self_use' });
  });
  await expect(page.locator('.wb30-workbench')).toHaveAttribute('data-chrome', 'web');
  const rail = page.getByRole('navigation', { name: '主导航' });
  await expect(rail).toHaveCSS('padding-top', '12px');
  await expect(page.locator(secondaryHeader)).toHaveCSS('padding-inline-start', '24px');
  const assertWeb = async () => {
    await expect(page.locator(primaryHeader)).toBeVisible();
    await expect(page.locator('[data-overlay-titlebar], [data-tauri-drag-region]')).toHaveCount(0);
  };
  await assertWeb();
  await rail.getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await assertWeb();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  await assertWeb();
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await expect(page.getByRole('tab', { name: '概览' })).toBeVisible();
  await assertWeb();
  await rail.getByRole('button', { name: '项目', exact: true }).click();
  await expect(page.locator('.wb30-primary .wb30-bar > b')).toHaveText('项目');
  await assertWeb();
});

test('E-T4-04 · collapsed TurnDrawer keeps right alignment and clears the traffic lights', async ({ page }) => {
  await mountWorkbench(page, {
    chromeVariant: 'desktop', executionChannel: 'byos_internal_self_use', fixturePreset: 'raw-ids-and-english-bots',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.keyboard.press('Meta+Backslash');
  const root = page.locator('.wb30-workbench');
  await expect(root).toHaveAttribute('data-nav-collapsed', 'true');
  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: /1\s*处依据/ }).click();
  const drawer = page.locator('.wb30-drawer aside');
  const title = drawer.getByRole('heading', { name: '本轮详情' });
  await expect(title).toBeVisible();
  for (const width of [1440, 1120, 980]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 640 });
    if (width <= 1120) await expect(drawer).toHaveAttribute('data-overlay', 'true');
    expect(await drawer.boundingBox()).toMatchObject({ x: width - 408, width: 408 });
    await expect(drawer.locator('header')).toHaveCSS('padding-inline-start', '22px');
  }

  for (const width of [480, 440]) {
    await page.setViewportSize({ width, height: 640 });
    expect((await title.boundingBox())!.x).toBe(96);
  }
  await root.evaluate((el) => el.style.setProperty('--wb30-traffic-light-left', '108px'));
  expect((await title.boundingBox())!.x).toBe(120);

  // Expand before shrinking: below 601px the expanded drawer is fixed at x=0.
  await page.setViewportSize({ width: 980, height: 640 });
  await drawer.getByRole('button', { name: '展开本轮详情' }).click();
  await expect(drawer).toHaveAttribute('data-expanded', 'true');
  for (const width of [660, 440]) {
    await page.setViewportSize({ width, height: 640 });
    expect((await title.boundingBox())!.x).toBe(120);
  }
});

test('E-T4-04 · 700×640 responsive navigation clears traffic lights without a manual collapse', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 640 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop', executionChannel: 'byos_internal_self_use', fixturePreset: 'raw-ids-and-english-bots',
  });
  const root = page.locator('.wb30-workbench');
  await expect(root).not.toHaveAttribute('data-nav-collapsed', 'true');
  await expect(page.getByRole('button', { name: '打开二级导航' })).toHaveAttribute('aria-expanded', 'false');
  await measureOverlay(page, true, 2);

  await page.getByRole('button', { name: /查看并决定/ }).click();
  await page.getByRole('button', { name: '定位到项目原话' }).click();
  const banner = page.getByRole('region', { name: '来自决定抽屉' });
  await expect(banner).toBeVisible();
  expect((await banner.boundingBox())!.x).toBe(96);

  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: /1\s*处依据/ }).click();
  const title = page.locator('.wb30-drawer aside > header h2');
  await expect(title).toBeVisible();
  await page.setViewportSize({ width: 440, height: 640 });
  await expect(root).not.toHaveAttribute('data-nav-collapsed', 'true');
  expect((await title.boundingBox())!.x).toBe(96);

  await page.setViewportSize({ width: 700, height: 640 });
  await page.getByRole('button', { name: '展开本轮详情' }).click();
  await page.setViewportSize({ width: 440, height: 640 });
  expect((await title.boundingBox())!.x).toBe(96);
});

async function getHarnessStats(page: Page, adapterIndex?: number): Promise<HarnessStats> {
  return page.evaluate((idx) => {
    const win = window as unknown as { __wb30MacHarness: MacHarnessApi };
    return win.__wb30MacHarness.getStats(idx);
  }, adapterIndex);
}

test('E-T4-03 (disconnect write-lock matrix): light/dark banner contrast >= 4.5:1, draft preserved, NETWORK_ERROR vs 403/404, S1-01/S1-02/S1-03 & polling pause', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) Light & dark runtime-health banner contrast >= 4.5:1, copy hygiene, draft preservation & send lock
  for (const theme of ['light', 'dark'] as const) {
    await mountWorkbench(page, {
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'live-status-and-tasks',
      theme,
    });
    const composer = page.getByRole('textbox', { name: '消息' });
    await composer.fill('重要断线保留草稿');
    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
    });
    const banner = page.getByTestId('runtime-health-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('data-runtime-health', 'disconnected');
    const bannerText = await banner.innerText();
    expect(bannerText).toContain('本地运行时连接已断开，写入操作已暂停，未发送草稿已保留。');
    expect(inspectUiCopy(bannerText, 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
    await expect(composer).toHaveValue('重要断线保留草稿');
    await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();

    // Computed contrast >= 4.5:1 for both banner text and retry button
    const colors = await banner.evaluate((el) => {
      const s = getComputedStyle(el);
      const btn = el.querySelector('button')!;
      const bs = getComputedStyle(btn);
      return {
        textFg: s.color,
        textBg: s.backgroundColor,
        btnFg: bs.color,
        btnBg: bs.backgroundColor,
      };
    });
    expect(rgbContrastRatio(colors.textFg, colors.textBg)).toBeGreaterThanOrEqual(4.5);
    expect(rgbContrastRatio(colors.btnFg, colors.btnBg)).toBeGreaterThanOrEqual(4.5);
    expect((await getHarnessStats(page)).createTurnCalls).toBe(0);
  }

  // 2) Disconnected pauses 4s run polling (0 polling calls over 4.25s while locked)
  const beforePollCalls = (await getHarnessStats(page)).getRunCalls;
  await page.waitForTimeout(4250);
  expect((await getHarnessStats(page)).getRunCalls).toBe(beforePollCalls);

  // 3) Bugbot #5114535025: getBotModel NETWORK_ERROR trips disconnect write-lock
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    failBotModelNetwork: true,
    theme: 'light',
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();

  // 4) Bugbot #5114677713: workspaceIndex 403/404 MUST NOT trip disconnect banner, whereas TypeError network error MUST trip it
  for (const kind of ['forbidden-403', 'not-found-404'] as const) {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.evaluate((k) => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.render({
        chromeVariant: 'desktop',
        executionChannel: 'byos_internal_self_use',
        failWorkspaceIndex: k,
        theme: 'light',
      });
    }, kind);
    await expect(page.getByRole('alert', { name: /工作区读取失败/ }).first()).toBeVisible();
    await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  }
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.render({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      failWorkspaceIndex: 'network',
      theme: 'light',
    });
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();

  // 5) Gemini S1-01 (detail NeedsYouDecisionCard hides 标为已读) & Gemini S1-02 (project star/follow/AgendaRows blocked, 0 localStorage writes, 0 NoteEditor on reconnect)
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  // Save a local follow-up first while connected
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目' }).click();
  await expect(page.getByTestId('workspace-project')).toBeVisible();
  await page.getByRole('button', { name: '跟进', exact: true }).click();
  await page.getByRole('button', { name: '添加跟进' }).click();
  const noteDialog = page.locator('dialog.note-editor');
  await expect(noteDialog).toBeVisible();
  await noteDialog.getByRole('textbox', { name: '下一步' }).fill('跟进已保存项');
  await noteDialog.getByRole('button', { name: '保存跟进' }).click();
  await expect(noteDialog).toHaveCount(0);
  await expect(page.getByText('跟进已保存项')).toBeVisible();

  // Instrument localStorage.setItem & snapshot storage, then disconnect
  const beforeStorage = await page.evaluate(() => {
    const win = window as unknown as { __setItemCalls: number };
    win.__setItemCalls = 0;
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function patchedSetItem(k: string, v: string) {
      win.__setItemCalls += 1;
      return orig.call(this, k, v);
    };
    return JSON.stringify(localStorage);
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '添加跟进' })).toBeDisabled();

  // Trigger AgendaRows toggle & edit callbacks via DOM click while disconnected
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('.agenda-check')?.click();
    document.querySelector<HTMLButtonElement>('.agenda-title')?.click();
  });

  // Switch to 近期工作 -> check star disabled & detail panel decision has 0 标为已读 + 安排跟进 disabled (S1-01 & S1-02)
  await page.getByRole('button', { name: '近期工作', exact: true }).click();
  await expect(page.getByTestId('workspace-project').getByRole('button', { name: '收藏' }).first()).toBeDisabled();
  await page.getByTestId('workspace-project').getByRole('button', { name: /批准首批试用名单/ }).click();
  const detailPanel = page.locator('.wb30-legacy-panel');
  await expect(detailPanel).toBeVisible();
  await expect(detailPanel.getByRole('button', { name: '安排跟进' })).toBeDisabled();
  await expect(detailPanel.getByRole('button', { name: '标为已读' })).toHaveCount(0);
  expect((await getHarnessStats(page)).markDecisionReadCalls).toBe(0);

  // Verify 0 localStorage.setItem calls and identical snapshot, and reconnecting opens 0 NoteEditor dialogs
  const storageCheck = await page.evaluate(() => {
    const win = window as unknown as { __setItemCalls: number };
    return { calls: win.__setItemCalls, snapshot: JSON.stringify(localStorage) };
  });
  expect(storageCheck.calls).toBe(0);
  expect(storageCheck.snapshot).toBe(beforeStorage);

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.locator('dialog.note-editor')).toHaveCount(0);

  // 6) Gemini S1-03 + Bugbot #5114677707: disconnected Home -> 对话 opens historical thread read-only (or Bot Directory when empty); connected/Web keeps 新建对话
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect((await getHarnessStats(page)).createConversationCalls).toBe(0);

  // Empty threads while disconnected falls back to 我的 Bot directory without creating a conversation
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    emptyThreads: true,
    theme: 'light',
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  expect((await getHarnessStats(page)).createConversationCalls).toBe(0);

  // Connected desktop & Web keep exact original 新建对话 behavior (#5114677707)
  for (const variant of ['desktop', 'web'] as const) {
    await mountWorkbench(page, {
      chromeVariant: variant,
      executionChannel: variant === 'desktop' ? 'byos_internal_self_use' : 'offline-stub',
      theme: 'light',
    });
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
    await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
  }
});

test('E-T4-03 (G-S1-01 stale getHome, Codex §3.1 host-flap seq guard, Bugbot #5114677718 queued host retry)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) G-S1-01: slow pre-disconnect passive getHome arriving after NETWORK_ERROR MUST NOT clear disconnect lock
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    holdGetHome: true,
    failBotModelNetwork: true,
    theme: 'light',
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBeGreaterThanOrEqual(1);
  // Release slow pre-disconnect getHome with ok -> passive getHome MUST NOT unlock!
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false, failBotModelNetwork: false });
    api.resolveHeldHome('ok');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect((await getHarnessStats(page)).createTurnCalls).toBe(0);

  // 2) Codex §3.1: host disconnected -> connected (hold round-1) -> disconnected -> connected (round-2 returns 503):
  // releasing round-1 ok MUST NOT unlock while round-2 fails!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await page.getByRole('textbox', { name: '消息' }).fill('验证连续断连门禁');

  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: true });
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();

  // First reconnect -> round 1 in-flight & held
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);

  // Second disconnect -> increments networkTripSeqRef, then second reconnect queues round 2 which will fail with 503
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setRuntimeHealth('disconnected');
  });
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false, failHome503: true });
    api.setRuntimeHealth('connected');
  });
  // Release round-1 ok -> stale seq + queued round-2 fails 503 -> MUST stay locked!
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome('ok');
  });
  await expect.poll(async () => (await getHarnessStats(page)).getHomeCalls).toBeGreaterThanOrEqual(3);
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect((await getHarnessStats(page)).createTurnCalls).toBe(0);

  // Recovering home & clicking 重试连接 now unlocks and allows send
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failHome503: false });
  });
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();

  // 3) Bugbot #5114677718: clicking 重试连接 while auto-readback (invokeHostRetry=false) is in-flight MUST preserve & invoke onRetryRuntime
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: true });
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  const retryBefore = (await getHarnessStats(page)).retryRuntimeCalls;
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  // Manual click while round-1 is held -> queues host retry
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  // Release round-1 & allow queued round-2 to proceed -> MUST call onRetryRuntime!
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false });
    api.resolveHeldHome('ok');
  });
  await expect.poll(async () => (await getHarnessStats(page)).retryRuntimeCalls).toBeGreaterThan(retryBefore);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
});

test('E-T4-03 (keep-mounted adapter switch isolation: NEW S1-01, NEW S1-02, Codex §3.3 stale run & wb30Evidence)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) NEW S1-01 (host disconnected -> keep-mounted switchAdapter with holdGetHome: true stays locked until new readback finishes)
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await page.getByRole('textbox', { name: '消息' }).fill('跨适配器未核验草稿');
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      customTitle: '新适配器会话',
      holdGetHome: true,
      theme: 'light',
    });
  });
  await expect(page.getByRole('heading', { name: '新适配器会话' })).toBeVisible();
  await expect.poll(async () => (await getHarnessStats(page, 1)).heldHomeCount).toBe(1);
  // Before resolveHeldHome(): banner STILL visible, send STILL disabled, createTurnCalls === 0!
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect((await getHarnessStats(page, 1)).createTurnCalls).toBe(0);

  // Release new adapter's getHome -> unlocks and sends cleanly
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false }, 1);
    api.resolveHeldHome('ok', 1);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 1)).createTurnCalls).toBe(1);

  // 1b) NEW S1-01 variant 2: A trips via NETWORK_ERROR while host stays connected -> switchAdapter to B with holdGetHome: true stays locked until B's readback succeeds
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    failBotModelNetwork: true,
    theme: 'light',
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      customTitle: '断网切换会话',
      holdGetHome: true,
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).heldHomeCount).toBe(1);
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect((await getHarnessStats(page, 1)).createTurnCalls).toBe(0);
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false }, 1);
    api.resolveHeldHome('ok', 1);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);

  // 2) NEW S1-02 (stale adapter A onRefreshRun NETWORK_ERROR MUST NOT lock healthy B; positive control on current B DOES lock)
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'live-status-and-tasks',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: '执行记录' }).click();
  const drawer = page.locator('.wb30-drawer');
  await expect(drawer.getByRole('button', { name: '停止本轮' })).toBeVisible();
  await drawer.getByRole('button', { name: '停止本轮' }).click();
  await expect(drawer.getByRole('button', { name: '重新读取本轮' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdNextGetRun: true }, 0);
  });
  await drawer.getByRole('button', { name: '重新读取本轮' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldRunCount).toBe(1);
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();

  // Keep-mounted switch to healthy adapter B
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'empty-tasks',
      completedRunOnEmpty: true,
      customTitle: '乙会话',
      theme: 'light',
    });
  });
  await expect(page.getByTestId('home-active-tasks')).toContainText('当前无后台运行中任务');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '乙会话', exact: true }).click();
  await expect(page.getByRole('heading', { name: '乙会话' })).toBeVisible();
  await page.getByRole('textbox', { name: '消息' }).fill('健康新工作区草稿');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();

  // Release stale adapter A's held onRefreshRun with NETWORK_ERROR -> B MUST stay unlocked!
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldRun('network', 0);
  });
  await page.waitForTimeout(150);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();

  // Positive control: current adapter's own onRefreshRun returning NETWORK_ERROR MUST lock writes
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'live-status-and-tasks',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.getByRole('textbox', { name: '消息' }).fill('正向对照草稿');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: '执行记录' }).click();
  await drawer.getByRole('button', { name: '停止本轮' }).click();
  await expect(drawer.getByRole('button', { name: '重新读取本轮' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failRunNetwork: true }, 0);
  });
  await drawer.getByRole('button', { name: '重新读取本轮' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('正向对照草稿');

  // 3) Codex §3.3: stale adapter A onRefreshRun returning ok-running MUST NOT pollute B's activeTasks, AND A's wb30Evidence MUST NOT leak to B
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'live-status-and-tasks',
    evidenceFactText: 'A专属测试依据文字-9876',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: /1\s*处依据/ }).click();
  await expect(drawer).toContainText('A专属测试依据文字-9876');
  await drawer.getByRole('tab', { name: '执行记录' }).click();
  await drawer.getByRole('button', { name: '停止本轮' }).click();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdNextGetRun: true }, 0);
  });
  await drawer.getByRole('button', { name: '重新读取本轮' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldRunCount).toBe(1);
  await drawer.getByRole('button', { name: '关闭本轮详情' }).click();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'empty-tasks',
      completedRunOnEmpty: true,
      omitEvidence: true,
      customTitle: '乙会话',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getRunCalls).toBe(1);
  await expect(page.getByTestId('home-active-tasks')).toContainText('当前无后台运行中任务');

  // Release stale adapter A's running response -> B stays empty with getRunCalls === 1!
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldRun('ok-running', 0);
  });
  await page.waitForTimeout(150);
  expect((await getHarnessStats(page, 1)).getRunCalls).toBe(1);
  await expect(page.getByTestId('home-active-tasks')).toContainText('当前无后台运行中任务');
  await expect(page.getByTestId('home-active-tasks')).not.toContainText('乙会话');

  // Open B's conversation -> 回答依据 MUST NOT leak A's exclusive evidence text
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '乙会话', exact: true }).click();
  await page.locator('article[data-role="assistant"]').first().getByRole('button', { name: /1\s*处依据|本轮详情/ }).click();
  await expect(drawer).not.toContainText('A专属测试依据文字-9876');
});

test('E-T4-03 (reactive activeTasksLoading/Error, Codex §3.2 versioned decision error & Bugbot #5114801229 Cmd+K Tab+Arrow)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) NEW-R2-01: 0ms microtask fast-failing getRun exits syncing state in <= 500ms, shows error & retry, and never loops
  const t0 = Date.now();
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    failRunFast: true,
    trackRunWithoutLiveTurn: true,
    theme: 'light',
  });
  const tasksSection = page.getByTestId('home-active-tasks');
  await expect(tasksSection).toContainText('后台任务状态同步失败，请重试。', { timeout: 500 });
  expect(Date.now() - t0).toBeLessThanOrEqual(5000);
  await expect(tasksSection).not.toContainText('正在同步后台任务状态…');
  await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();
  expect(inspectUiCopy(await tasksSection.innerText(), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });
  const fastFailRunCount = (await getHarnessStats(page)).getRunCalls;
  await page.waitForTimeout(400);
  expect((await getHarnessStats(page)).getRunCalls).toBe(fastFailRunCount);

  // 2) G-S1-02: dual-run partial failure (run-trial-1 running + run-dec-b fails 503) displays running task + compact partial error + Retry
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'live-status-and-tasks',
    dualRunPartialFail: true,
    failRunFast: true,
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '定价复核讨论', exact: true }).click();
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(tasksSection).toContainText('首批试用方案');
  await expect(tasksSection).toContainText('部分任务或状态同步失败，可重试刷新。');
  await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();
  expect(inspectUiCopy(await tasksSection.innerText(), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });

  // 3) G-S1-03: standalone getDecisionSource 503 failure shows retry & clicking Retry recovers needs_decision indicator
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'live-status-and-tasks',
    failDecisionSource503: true,
    theme: 'light',
  });
  await expect(tasksSection).toContainText('部分任务或状态同步失败，可重试刷新。');
  await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failDecisionSource503: false });
  });
  await tasksSection.getByRole('button', { name: '重试' }).click();
  await expect(tasksSection).not.toContainText('部分任务或状态同步失败，可重试刷新。');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  const chatNav = page.getByRole('navigation', { name: '对话导航' });
  await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toBeVisible();

  // 4) Codex §3.2: dec-1 v1 cached -> upgraded to v2 where v2 getDecisionSource returns 503 MUST NOT be masked by v1 cache
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.updateDecisionVersion(2, true);
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(tasksSection).toContainText('首批试用方案');
  await expect(tasksSection).toContainText('部分任务或状态同步失败，可重试刷新。');
  await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();
  // Recover v2 decision source & click Retry -> error disappears and needs_decision indicator returns
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failDecisionSource503: false });
  });
  await tasksSection.getByRole('button', { name: '重试' }).click();
  await expect(tasksSection).not.toContainText('部分任务或状态同步失败，可重试刷新。');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toBeVisible();

  // 5) Bugbot #5114801229: Cmd+K Tab onto result option button -> ArrowDown -> Enter stays 100% synced with highlighted option
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.keyboard.press('Meta+k');
  const switcher = page.getByTestId('wb30-quick-switcher');
  await expect(switcher).toBeVisible();
  const opt0 = switcher.locator('#wb30-cmdk-opt-0');
  await opt0.focus();
  await expect(opt0).toBeFocused();
  await expect(opt0).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(switcher.locator('#wb30-cmdk-opt-1')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(switcher).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();
});

test('E-T4-03 R2 (Codex S1-01 + Bugbot #5115020491: cross-epoch & thrown writes stay unconfirmed/confirmed with 0 duplicate operationId)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1A) Existing conversation createTurn held on A -> switch to healthy B -> release A with network error:
  // MUST keep unconfirmed + 检查对话记录 (never rejected/cancelled), 0 lock on B, 0 second operationId!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateTurn: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('不可重发续聊草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldTurnCount).toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldTurn('network', 0);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '检查对话记录' })).toBeVisible();
  await expect(page.getByText('操作已取消')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  await page.getByRole('textbox', { name: '消息' }).press('Enter');
  const turnStatsA = await getHarnessStats(page, 0);
  const turnStatsB = await getHarnessStats(page, 1);
  expect(turnStatsA.createTurnCalls + turnStatsB.createTurnCalls).toBe(1);
  expect(new Set([...turnStatsA.createTurnOpIds, ...turnStatsB.createTurnOpIds]).size).toBe(1);

  // 1B) New conversation createConversation held on A -> switch to healthy B -> release A with network error
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateConversation: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('不可重发新会话草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldConvCount).toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldConversation('network', 0);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '检查对话记录' })).toBeVisible();
  await expect(page.getByText('操作已取消')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  const convStatsA = await getHarnessStats(page, 0);
  const convStatsB = await getHarnessStats(page, 1);
  expect(convStatsA.createConversationCalls + convStatsB.createConversationCalls).toBe(1);
  expect(new Set([...convStatsA.createConversationOpIds, ...convStatsB.createConversationOpIds]).size).toBe(1);

  // 1C) Bugbot #5115020491: same-adapter thrown non-network Error & thrown TypeError BOTH stay unconfirmed (never rejected)
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateTurn: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('抛错待核对草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldTurnCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldTurn('throw-error', 0);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '检查对话记录' })).toBeVisible();
  await expect(page.getByText('操作已取消')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();

  // Thrown TypeError trips disconnect banner AND stays unconfirmed even after reconnect
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateTurn: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('断网抛错待核对草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldTurnCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldTurn('throw-network', 0);
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '检查对话记录' })).toBeVisible();
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '检查对话记录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();

  // 1D) Bugbot #5115228277 (createTurn & createConversation, unedited + edited cross-epoch confirmed):
  // 1D-1) createTurn ok:true with cross-epoch held getConversation readback, unedited -> clears committed draft, 0 resend!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdNextGetConversation: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('已受理仅回读跨代草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldGetConvCount).toBe(1);

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldGetConversation('ok', 0);
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByText('操作已取消')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('');
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  const committedA = await getHarnessStats(page, 0);
  const committedB = await getHarnessStats(page, 1);
  expect(committedA.createTurnCalls + committedB.createTurnCalls).toBe(1);
  expect(new Set([...committedA.createTurnOpIds, ...committedB.createTurnOpIds]).size).toBe(1);

  // 1D-2) createTurn cross-epoch ok:true when user EDITED draft in B -> MUST preserve B edit & allow send!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateTurn: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('A 原始续聊草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldTurnCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.getByRole('textbox', { name: '消息' }).fill('B 编辑后的新续聊');
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldTurn('ok', 0);
  });
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('B 编辑后的新续聊');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 1)).createTurnCalls).toBe(1);

  // 1D-3) createConversation cross-epoch ok:true, unedited -> clears committed draft so destination/revision change never resends!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateConversation: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('A 新会话待清空草稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldConvCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldConversation('ok', 0);
  });
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('');
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  const newConvA = await getHarnessStats(page, 0);
  const newConvB = await getHarnessStats(page, 1);
  expect(newConvA.createConversationCalls + newConvB.createConversationCalls).toBe(1);

  // 1D-4) createConversation cross-epoch ok:true, EDITED in B -> preserves B edit & allows send!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdCreateConversation: true }, 0);
  });
  await page.getByRole('textbox', { name: '消息' }).fill('A 新会话原稿');
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 0)).heldConvCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimeHealth: 'connected',
      theme: 'light',
    });
  });
  await expect.poll(async () => (await getHarnessStats(page, 1)).getHomeCalls).toBeGreaterThanOrEqual(1);
  await page.getByRole('textbox', { name: '消息' }).fill('B 新会话改写稿');
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldConversation('ok', 0);
  });
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('B 新会话改写稿');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  await page.getByRole('button', { name: '发送' }).click();
  await expect.poll(async () => (await getHarnessStats(page, 1)).createConversationCalls).toBe(1);
});

test('E-T4-03 R2 (Codex S1-02: frozen v1 getHome after setTaskCompletion & setDecisionDeferral never masks v2 decision error)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  for (const writePath of ['task-toggle', 'decision-defer'] as const) {
    await mountWorkbench(page, {
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'live-status-and-tasks',
      trackRunWithoutLiveTurn: true,
      theme: 'light',
    });
    const tasksSection = page.getByTestId('home-active-tasks');
    const chatNav = page.getByRole('navigation', { name: '对话导航' });
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
    await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toBeVisible();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();

    // Arm snapshot freeze for the post-write getHome, then trigger task completion or decision deferral
    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdNextGetHomeSnapshot: true });
    });
    if (writePath === 'task-toggle') {
      await page.getByRole('checkbox', { name: /确认首批 6 家试用客户清单/ }).click();
    } else {
      await page.getByRole('button', { name: '稍后处理' }).click();
    }
    await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);

    // Disconnect + upgrade dec-1 to v2 with source 503 -> reconnect -> v2 error & retry visible, indicator idle
    await page.evaluate(() => {
      const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
      api.setRuntimeHealth('disconnected');
    });
    await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
    await page.evaluate(() => {
      const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
      api.updateDecisionVersion(2, true);
      api.setRuntimeHealth('connected');
    });
    await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
    await expect(tasksSection).toContainText('部分任务或状态同步失败，可重试刷新。');
    await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();

    // Release the stale frozen v1 snapshot -> MUST NOT overwrite v2 home or hide the v2 error/retry or fake needs_decision!
    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome('snapshot');
    });
    await page.waitForTimeout(150);
    await expect(tasksSection).toContainText('部分任务或状态同步失败，可重试刷新。');
    await expect(tasksSection.getByRole('button', { name: '重试' })).toBeVisible();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
    await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toHaveCount(0);

    // Recover v2 source & click Retry -> error clears and needs_decision returns
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failDecisionSource503: false });
    });
    await tasksSection.getByRole('button', { name: '重试' }).click();
    await expect(tasksSection).not.toContainText('部分任务或状态同步失败，可重试刷新。');
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
    await expect(chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).locator('[data-run-indicator="needs_decision"]')).toBeVisible();
  }
});

test('E-T4-03 R2 (Codex S1-03 + Bugbot #5115020488: explicit AbortSignal cancel & HTTP 503 NETWORK_ERROR never lock workbench)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 3A) Cancel CreateBotDialog preview generation (signal.aborted -> status: 0 / NETWORK_ERROR) MUST NOT lock workbench
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdBotPreview: true });
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  await page.locator('main').getByRole('button', { name: '新建 Bot' }).click();
  const createDialog = page.getByRole('dialog', { name: '新建 Bot' });
  await createDialog.locator('textarea').fill('帮我核对每周竞品报价变化');
  await createDialog.getByRole('button', { name: '生成配置草稿' }).click();
  await createDialog.getByRole('button', { name: '取消' }).click();
  await expect.poll(async () => (await getHarnessStats(page)).abortedPreviewCalls).toBe(1);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);

  // 3B) Cancel BotProfile RolePanel trial (signal.aborted -> status: 0 / NETWORK_ERROR) MUST NOT lock workbench
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ holdBotTrial: true });
  });
  await page.getByRole('button', { name: '查看 研究员 概览' }).click();
  await page.getByRole('tab', { name: '角色与指令' }).click();
  await page.getByRole('textbox', { name: '试聊消息' }).fill('测试主动取消试聊');
  await page.getByRole('button', { name: '预览试聊确认' }).click();
  await page.getByRole('button', { name: '开始试聊' }).click();
  await page.getByRole('button', { name: '取消等待' }).click();
  await expect.poll(async () => (await getHarnessStats(page)).abortedTrialCalls).toBe(1);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);

  // 3C) Bugbot #5115020488: HTTP status 503 with code NETWORK_ERROR on getHome & getRun MUST NOT lock desktop writes
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.render({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      runtimePreset: 'live-status-and-tasks',
      trackRunWithoutLiveTurn: true,
      theme: 'light',
    });
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({
      failHomeHttp503NetworkCode: true,
      failRunHttp503NetworkCode: true,
    });
  });
  await expect(page.getByText('加载失败，暂时无法读取待决定与收件箱，请重试。')).toBeVisible();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息' })).not.toHaveAttribute('readonly', '');
});

test('E-T4-03 R2 (Owner e4866 contraction + NEW S1-01: disconnect closes native showModal dialogs so 503 retry is 100% clickable & keyboard-reachable while chat draft stays preserved)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 4A) Open NoteEditor -> disconnect -> connected + getHome 503:
  // 0 dialog:modal intercepts, elementFromPoint hits Retry BUTTON, real click unlocks, 0 writes while locked, chat draft preserved!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('textbox', { name: '消息' }).fill('跨断线503保留主草稿');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目' }).click();
  await page.getByRole('button', { name: '跟进', exact: true }).click();
  await page.getByRole('button', { name: '添加跟进' }).click();
  const noteDialog = page.locator('dialog.note-editor');
  await expect(noteDialog).toBeVisible();
  await noteDialog.getByRole('textbox', { name: '下一步' }).fill('跟进草稿-e4866');
  await noteDialog.locator('input[type="date"]').fill('2027-02-10');

  await page.evaluate(() => {
    const win = window as unknown as { __noteSetItemCalls: number };
    win.__noteSetItemCalls = 0;
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function patched(k: string, v: string) {
      win.__noteSetItemCalls += 1;
      return orig.call(this, k, v);
    };
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.locator('dialog:modal')).toHaveCount(0);

  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdNextGetHomeSnapshot: true });
    api.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome('503');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.locator('dialog:modal')).toHaveCount(0);

  const retryBtn = page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' });
  const hitTagA = await retryBtn.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.tagName;
  });
  expect(hitTagA).toBe('BUTTON');
  const retriesBeforeA = (await getHarnessStats(page)).retryRuntimeCalls;
  await retryBtn.click();
  await expect.poll(async () => (await getHarnessStats(page)).retryRuntimeCalls).toBe(retriesBeforeA + 1);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __noteSetItemCalls: number }).__noteSetItemCalls)).toBe(0);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('跨断线503保留主草稿');

  // 4B) Open CreateBotDialog -> disconnect -> connected + getHome 503:
  // 0 dialog:modal intercepts, elementFromPoint hits BUTTON, keyboard Tab+Enter activates Retry and unlocks with 0 bot writes!
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('textbox', { name: '消息' }).fill('新建Bot弹窗503保主草稿');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '查看全部 Bot' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '我的 Bot' })).toBeVisible();
  await page.locator('main').getByRole('button', { name: '新建 Bot' }).click();
  const createDialog = page.getByRole('dialog', { name: '新建 Bot' });
  await createDialog.locator('textarea').fill('新建Bot描述-e4866');

  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await expect(page.locator('main').getByRole('button', { name: '新建 Bot' })).toBeDisabled();

  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdNextGetHomeSnapshot: true });
    api.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome('503');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.locator('dialog:modal')).toHaveCount(0);

  const retryBtnB = page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' });
  const hitTagB = await retryBtnB.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.tagName;
  });
  expect(hitTagB).toBe('BUTTON');
  // Keyboard Tab navigation reaches 重试连接 and Enter triggers retry cleanly
  await page.locator('main').focus().catch(() => {});
  let reachedByTab = false;
  for (let i = 0; i < 30; i += 1) {
    await page.keyboard.press('Tab');
    if (await retryBtnB.evaluate((el) => document.activeElement === el)) {
      reachedByTab = true;
      break;
    }
  }
  expect(reachedByTab).toBe(true);
  const retriesBeforeB = (await getHarnessStats(page)).retryRuntimeCalls;
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await getHarnessStats(page)).retryRuntimeCalls).toBe(retriesBeforeB + 1);
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  expect((await getHarnessStats(page)).createBotCalls).toBe(0);
  expect((await getHarnessStats(page)).createBotPreviewCalls).toBe(0);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('新建Bot弹窗503保主草稿');
});

test('E-T4-03 R2 (Bugbot #5115228275: onRetryRuntime reconnecting->connected never self-cancels verification; real mid-flight disconnect stays locked)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // Mode 1: onRetryRuntime transitions disconnected -> reconnecting -> connected before resolving
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.getByRole('textbox', { name: '消息' }).fill('宿主重连过渡验证');
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ retryTransitionMode: 'reconnecting-to-connected' });
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  const homeAfterMode1 = (await getHarnessStats(page)).getHomeCalls;
  await page.waitForTimeout(250);
  expect((await getHarnessStats(page)).getHomeCalls).toBe(homeAfterMode1);

  // Mode 2: onRetryRuntime returns early while reconnecting -> connected commits mid-flight during held getHome
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ retryTransitionMode: 'reconnecting-to-connected-async', holdNextGetHomeSnapshot: true });
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  // Wait for async reconnecting -> connected to commit while round 1 is held, then release round 1
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome('snapshot');
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();

  // Negative control: real mid-flight disconnect that stays disconnected MUST NOT unlock
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ retryTransitionMode: 'none', holdGetHome: true });
    api.setRuntimeHealth('disconnected');
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdGetHome: false });
    api.setRuntimeHealth('disconnected');
    api.resolveHeldHome('ok');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
});

const indexTitleA = '甲方索引独有标题';
const indexTitleB = '乙方索引独有标题';

async function verifyThenFailPassiveRead(page: Page, failure: 'reports' | 'workspace', change?: 'actor' | 'project') {
  const late = Promise.withResolvers<import('@playwright/test').Route>();
  let indexes = 0, reports = 0;
  await page.route(/\/api\/plane1\/ip01\/(workspace|reports)$/, async (route) => {
    const isIndex = route.request().url().endsWith('/workspace');
    // Mount reads both, verification reads only the index, then reload reads both.
    const passive = isIndex ? ++indexes === 3 : ++reports === 2;
    if (passive && isIndex === (failure === 'workspace')) return route.abort('connectionclosed');
    if (passive && !change) return late.resolve(route);
    if (!isIndex) return route.fulfill({ json: { reports: [] } });
    const next = indexes > 1 && change;
    const projectId = next === 'project' ? 'projectB' : 'projectA';
    await route.fulfill({ json: {
      projectId, preferenceScope: JSON.stringify(['tenant', next === 'actor' ? 'actorB' : 'actorA', projectId]),
      threads: [{ conversationId: next ? 'threadB' : 'threadA', botId: 'bot_researcher',
        title: next ? indexTitleB : indexTitleA, updatedAt: new Date().toISOString() }],
      work: [],
    } });
  });
  await mountWorkbench(page, { chromeVariant: 'desktop', executionChannel: 'byos_internal_self_use', httpWorkspaceReads: true });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目' }).click();
  const project = page.getByTestId('workspace-project');
  await project.getByRole('button', { name: '项目对话记录' }).click();
  await expect(project.getByText(indexTitleA)).toBeVisible();
  await page.evaluate(() => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected'));
  const banner = page.getByTestId('runtime-health-banner');
  await expect(banner).toBeVisible();
  await page.evaluate(() => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected'));
  await expect.poll(() => [indexes, reports]).toEqual([3, 2]);
  await expect(banner).toHaveAttribute('data-runtime-health', 'disconnected');
  expect(await getHarnessStats(page)).toMatchObject({ adapterIndex: 0, revocationEpoch: 0, getHomeCalls: 2 });
  return { late };
}

async function expectClearedProject(page: Page) {
  await expect(page.getByText(indexTitleA)).toHaveCount(0);
  await expect(page.getByTestId('workspace-project')).toHaveCount(0);
  await expect(page.getByText('读取失败。')).toBeVisible();
  await expect(page.getByTestId('runtime-health-banner')).toHaveAttribute('data-runtime-health', 'disconnected');
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveJSProperty('readOnly', true);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
}

for (const failure of ['reports', 'workspace'] as const) {
  for (const status of [401, 403]) {
    test(`e4965 S1-A: ${failure} disconnects before concurrent HTTP ${status}`, async ({ page }) => {
      const { late } = await verifyThenFailPassiveRead(page, failure);
      const beforeRevocation = await page.getByText(indexTitleA).count();
      await (await late.promise).fulfill({ status, json: { code: 'ACCESS_REVOKED' } });
      await expect.poll(async () => (await getHarnessStats(page)).revocationEpoch).toBe(1);
      expect(beforeRevocation).toBe(0);
      await expectClearedProject(page);
    });
  }
}

for (const change of ['actor', 'project'] as const) {
  test(`e4965 S1-B: same adapter verifies a new ${change} before passive index disconnects`, async ({ page }) => {
    await verifyThenFailPassiveRead(page, 'workspace', change);
    await expectClearedProject(page);
    await expect(page.getByText(indexTitleB)).toHaveCount(0);
    await page.getByRole('button', { name: '重试连接' }).click();
    await expect(page.getByTestId('workspace-project').getByText(indexTitleB)).toBeVisible();
    await expect(page.getByText(indexTitleA)).toHaveCount(0);
    expect(await getHarnessStats(page)).toMatchObject({ adapterIndex: 0, revocationEpoch: 0 });
  });
}

async function startHeldRetry(page: Page, mode: HarnessFaultPatch['retryTransitionMode']) {
  await mountWorkbench(page, { chromeVariant: 'desktop', executionChannel: 'byos_internal_self_use' });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await page.getByRole('textbox', { name: '消息' }).fill('核验失败后再次手动重试');
  await page.evaluate((retryTransitionMode) => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ retryTransitionMode, holdGetHome: true });
    api.setRuntimeHealth('disconnected');
  }, mode);
  await page.getByRole('button', { name: '重试连接' }).click();
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  // Allow the delayed host transition (15 + 30 ms) and its connected effect to commit.
  await page.waitForTimeout(125);
  expect(await getHarnessStats(page)).toMatchObject({ getHomeCalls: 2, retryRuntimeCalls: 1 });
}

for (const mode of ['reconnecting-to-connected', 'reconnecting-to-connected-async'] as const) {
  for (const error of ['503', 'network', 'error'] as const) {
    test(`e4965 retry: ${mode} stops on ${error} and immediately accepts a second click`, async ({ page }) => {
      await startHeldRetry(page, mode);
      await page.evaluate((failure) => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.resolveHeldHome(failure), error);
      await page.waitForTimeout(150);
      expect(await getHarnessStats(page)).toMatchObject({ getHomeCalls: 2, retryRuntimeCalls: 1, heldHomeCount: 0 });
      await expect(page.getByTestId('runtime-health-banner')).toHaveAttribute('data-runtime-health', 'disconnected');
      await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
      await page.evaluate(() => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({
        holdGetHome: false, retryTransitionMode: 'none',
      }));
      await page.getByRole('button', { name: '重试连接' }).click();
      expect((await getHarnessStats(page)).retryRuntimeCalls).toBe(2);
      await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('核验失败后再次手动重试');
      await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    });
  }
}

for (const mode of ['sync', 'promise'] as const) {
  test(`e4965 retry: ${mode} host unlocks only after healthy readback`, async ({ page }) => {
    await startHeldRetry(page, mode);
    await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
    await page.evaluate(() => {
      const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
      api.setFaults({ holdGetHome: false });
      api.resolveHeldHome('ok');
    });
    await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
  });
}

for (const next of ['manual', 'disconnect-reconnect'] as const) {
  test(`e4965 retry: pending ${next} survives a failed earlier read`, async ({ page }) => {
    await startHeldRetry(page, 'reconnecting-to-connected');
    if (next === 'manual') {
      await page.getByRole('button', { name: '重试连接' }).click();
    } else {
      await page.evaluate(() => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected'));
      await expect(page.getByTestId('runtime-health-banner')).toHaveAttribute('data-runtime-health', 'disconnected');
      await page.evaluate(() => (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected'));
      await expect(page.getByTestId('runtime-health-banner')).toHaveAttribute('data-runtime-health', 'reconnecting');
    }
    await page.evaluate(() => {
      const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
      api.setFaults({ holdGetHome: false, retryTransitionMode: 'none' });
      api.resolveHeldHome('503');
    });
    await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();
    expect(await getHarnessStats(page)).toMatchObject({ retryRuntimeCalls: next === 'manual' ? 2 : 1, getHomeCalls: 4 });
  });
}

test('E-T4-03 R2 (e4965: passive workspaceIndex network failure clears index; draft recovers; 403 & adapter switch still clear)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1) Codex R2 §2 sequence: loaded workspace -> disconnect -> verify workspaceIndex 200 + getHome 200 -> reload passive workspaceIndex throws TypeError
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await page.getByRole('textbox', { name: '消息' }).fill('瞬时刷新断网保留工作区草稿');

  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ holdNextGetHomeSnapshot: true });
    api.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  const idxCallsBefore = (await getHarnessStats(page)).workspaceIndexCalls;
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ failWorkspaceIndex: 'network' });
    api.resolveHeldHome('snapshot');
  });
  // Fail closed on the passive read. The local draft becomes available again after a healthy read.
  await expect.poll(async () => (await getHarnessStats(page)).workspaceIndexCalls).toBeGreaterThan(idxCallsBefore);
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveJSProperty('readOnly', true);
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();

  // Clear network fault and click Retry -> recovers cleanly
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({ failWorkspaceIndex: null });
  });
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '首批试用方案' })).toBeVisible();
  await expect(page.getByText('建议选 4 家老客户和 2 家新客户参与首批试用')).toBeVisible();
  await expect(page.getByText('读取失败。')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('瞬时刷新断网保留工作区草稿');
  await expect(page.getByRole('button', { name: '发送' })).toBeEnabled();

  // 2) Security isolation negative control: 403 revocation on passive workspaceIndex MUST clear loaded workspace (no stale data!)
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '项目' }).click();
  await expect(page.getByTestId('workspace-project')).toBeVisible();
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ failWorkspaceIndex: 'forbidden-403', holdNextGetHomeSnapshot: false });
    api.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  // First let verify fail with 403 on workspaceIndex? No, simulate passive reload via healthy verify then 403 on reload:
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ failWorkspaceIndex: null, holdNextGetHomeSnapshot: true });
    api.setRuntimeHealth('connected');
  });
  await expect.poll(async () => (await getHarnessStats(page)).heldHomeCount).toBe(1);
  await page.evaluate(() => {
    const api = (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness;
    api.setFaults({ failWorkspaceIndex: 'forbidden-403' });
    api.resolveHeldHome('snapshot');
  });
  await expect(page.getByText('读取失败。')).toBeVisible();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);

  // 3) Security isolation negative control: switching adapter A -> B with network failure on B MUST NOT retain A's workspaceRead
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    customTitle: '旧工作区独有标题',
    theme: 'light',
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '旧工作区独有标题', exact: true }).click();
  await expect(page.getByRole('heading', { name: '旧工作区独有标题' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.switchAdapter({
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      failWorkspaceIndex: 'network',
      theme: 'light',
    });
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('heading', { name: '旧工作区独有标题' })).toHaveCount(0);
});

test('E-T4-03 R2 (Codex S1-05, S2-02, Grok G-S1-01, Bugbot #5115020487 & PR #59 collapsed banner inset)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5A) Codex S1-05: open suggestion overwrite confirmation -> disconnect -> Replace & Append MUST NOT mutate read-only draft
  for (const actionLabel of ['替换当前草稿', '追加到草稿末尾'] as const) {
    await mountWorkbench(page, {
      chromeVariant: 'desktop',
      executionChannel: 'byos_internal_self_use',
      theme: 'light',
    });
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
    await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
    const box = page.getByRole('textbox', { name: '消息' });
    await box.fill('不可丢失的原始草稿-123456789');
    await page.getByRole('button', { name: /核查一份资料/ }).click();
    await expect(page.getByTestId('suggestion-draft-guard')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
    });
    await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
    await page.getByTestId('suggestion-draft-guard').getByRole('button', { name: actionLabel }).click();
    await expect(box).toHaveValue('不可丢失的原始草稿-123456789');

    await page.evaluate(() => {
      (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
    });
    await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
    await expect(box).toHaveValue('不可丢失的原始草稿-123456789');
  }

  // 5B) Grok G-S1-01: disconnect disables theme toggle and keeps localStorage.setItem('orbit-theme') === 0
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.evaluate(() => {
    const win = window as unknown as { __themeSetCalls: number };
    win.__themeSetCalls = 0;
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function patched(k: string, v: string) {
      if (k === 'orbit-theme') win.__themeSetCalls += 1;
      return orig.call(this, k, v);
    };
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await page.getByRole('button', { name: '设置与主题' }).click();
  const themeBtn = page.getByRole('button', { name: /切换(深色|浅色)主题/ });
  await expect(themeBtn).toBeDisabled();
  await themeBtn.evaluate((el) => (el as HTMLButtonElement).click());
  expect(await page.evaluate(() => (window as unknown as { __themeSetCalls: number }).__themeSetCalls)).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('orbit-theme'))).toBe('light');

  // 5E) PR #59 collapsed-nav banner inset clears macOS traffic-light safe zone (>= 84px)
  await page.getByRole('button', { name: '关闭' }).click();
  await page.keyboard.press('Meta+\\');
  const bannerBox = await page.getByTestId('runtime-health-banner').boundingBox();
  expect(bannerBox).not.toBeNull();
  expect(bannerBox!.x).toBeGreaterThanOrEqual(84);
  await page.keyboard.press('Meta+\\');

  // 5C) Codex S2-02: bookmark button omitted when writeLocked
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('connected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByRole('button', { name: '个人收藏' })).toHaveCount(2);
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setRuntimeHealth('disconnected');
  });
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: '个人收藏' })).toHaveCount(0);
  expect((await getHarnessStats(page)).createBookmarkCalls).toBe(0);

  // 5D) Bugbot #5115020487: failed conversation during network disconnect automatically reloads on runtime recovery
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    theme: 'light',
  });
  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({
      failConversationNetwork: true,
      failReadThread: true,
    });
  });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await page.getByRole('button', { name: '首批试用方案', exact: true }).click();
  await expect(page.getByTestId('runtime-health-banner')).toBeVisible();
  await expect(page.getByText('无法读取此会话。请复核项目范围后重试。')).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as { __wb30MacHarness: MacHarnessApi }).__wb30MacHarness.setFaults({
      failConversationNetwork: false,
      failReadThread: false,
    });
  });
  await page.getByTestId('runtime-health-banner').getByRole('button', { name: '重试连接' }).click();
  await expect(page.getByTestId('runtime-health-banner')).toHaveCount(0);
  await expect(page.getByText('建议选 4 家老客户和 2 家新客户参与首批试用')).toBeVisible();
});
