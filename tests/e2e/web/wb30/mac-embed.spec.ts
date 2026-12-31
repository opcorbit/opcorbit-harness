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
  readonly executionChannel: 'byos_internal_self_use' | 'offline-stub';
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

    // Verify hover also opens the capsule popover and moving away closes it
    await capsule.hover();
    await expect(popover).toBeVisible();
    await page.getByRole('heading', { name: '工作概览' }).hover();
    await expect(popover).toHaveCount(0);
  }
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
