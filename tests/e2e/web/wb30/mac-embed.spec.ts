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

test('E-T2-01 (R1->R2 delayed/failed run recovery & mid-flight cancellation · #5114286125 / #5114286130 / #5114286137 / G-S2-03)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mountWorkbench(page, {
    chromeVariant: 'desktop',
    executionChannel: 'byos_internal_self_use',
    runtimePreset: 'delayed-run-recovery',
    theme: 'light',
  });

  // #5114286130: while initial getRun is delayed in-flight, H01 shows syncing status instead of flashing empty copy
  const tasksSection = page.getByTestId('home-active-tasks');
  await expect(tasksSection).toContainText('正在同步后台任务状态…');
  await expect(tasksSection).not.toContainText('当前无后台运行中任务');
  expect(inspectUiCopy(await readVisibleSurfaceText(page), 'main_card')).toEqual({ ok: true, surface: 'main_card', violations: [] });

  // #5114286125: first getRun failure surfaces retryable error (never sticky-empty)
  await expect(tasksSection).toContainText('后台任务状态同步失败，请重试。');
  await expect(tasksSection).not.toContainText('当前无后台运行中任务');
  await tasksSection.getByRole('button', { name: '重试' }).click();

  // Retry bumps revision, recovers getRun & getDecisionSource -> H01 shows active task and sidebar lights up accurately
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
  await expect(page.getByTestId('home-active-tasks')).toContainText('正在同步后台任务状态…');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话' }).click();
  await chatNav.getByRole('button', { name: '定价复核讨论', exact: true }).click();
  await expect(page.getByRole('heading', { name: '定价复核讨论' })).toBeVisible();
  // Despite trackedRunIdsSig changing mid-flight, run-trial-1 is re-fetched and lights up 首批试用方案 + H01 task
  await expect(chatNav.getByRole('button', { name: '首批试用方案', exact: true }).locator('[data-run-indicator="running"]')).toBeVisible();
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByTestId('home-active-tasks').getByRole('button', { name: /首批试用方案/ })).toBeVisible();
});
