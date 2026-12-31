// SPDX-License-Identifier: Apache-2.0

import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type {} from './fixture';

const output = process.env.WB30_TEST_OUTPUT;
if (!output) throw new Error('Missing WB30_TEST_OUTPUT');

const refs = {
  H01: 'home-overview-v1', H02: 'home-decision-v1', C01: '01-new', C02: '02-chat',
  C03: '03-source', C04: '04-running', C05: '05-plan', B06: '06-bots',
  B07: '07-create', B08: '08-overview', B09: '09-edit', B10: '10-access',
  B11: '11-model', B12: '12-knowledge', C13: '13-context',
} as const;

const rail = (page: Page) => page.getByRole('navigation', { name: '主导航' });
const tree = (page: Page, section: string) => page.getByRole('navigation', { name: section + '导航' });
const sidebar = (page: Page) => page.locator('#fixture').locator('nav').first().locator('..');
const clicks = (page: Page) => page.evaluate(() => window.navFixture.targets);

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) => route.abort());
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>NAV fixture</title></head><body style="margin:0"><div id="fixture"></div></body></html>');
  await page.addStyleTag({ path: resolve(output, 'fixture/fixture.css') });
  await page.addScriptTag({ path: resolve(output, 'fixture/fixture.js') });
});

for (const scene of Object.keys(refs) as Array<keyof typeof refs>) {
  test(scene + ' · ' + refs[scene] + ' · 导航尺寸、选中状态及对应回调', async ({ page }, info) => {
    await page.evaluate((id) => window.navFixture.render({ scene: id }), scene);
    const home = scene.startsWith('H');
    const firstChat = scene === 'C01';
    const listing = scene.startsWith('B');
    await expect(rail(page).getByRole('button', { name: home ? '首页' : '对话', exact: true }))
      .toHaveAttribute('aria-current', 'page');
    const panel = tree(page, home ? '首页' : '对话');
    const selected = home ? '工作概览' : firstChat ? '研究员' : listing ? '查看全部 Bot' : '首批试用方案';
    await expect(panel.getByRole('button', { name: selected, exact: true })).toHaveAttribute('aria-current', 'page');
    expect(await sidebar(page).boundingBox()).toEqual({ x: 0, y: 0, width: 304, height: 900 });
    expect((await rail(page).boundingBox())?.width).toBe(64);
    expect((await page.locator('aside').boundingBox())?.width).toBe(240);
    expect((await page.locator('aside header').boundingBox())?.height).toBe(56);

    if (info.project.name === 'chromium') {
      const folder = resolve(output, 'screenshots');
      await mkdir(folder, { recursive: true });
      await page.screenshot({
        path: resolve(folder, scene + '-' + refs[scene] + '.png'),
        clip: { x: 0, y: 0, width: 304, height: 900 },
      });
    }
    expect(await clicks(page)).toEqual([]);

    if (scene === 'B07') {
      await page.getByRole('button', { name: '取消新建' }).click();
      expect(await clicks(page)).toEqual([]);
      await panel.getByRole('button', { name: '新建 Bot', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '新建 Bot 原型' })).toBeVisible();
      expect(await clicks(page)).toEqual([{ kind: 'create-bot' }]);
    } else if (home) {
      await panel.getByRole('button', { name: '收件箱 未读 6' }).click();
      await expect(panel.getByRole('button', { name: '收件箱 未读 6' })).toHaveAttribute('aria-current', 'page');
      expect(await clicks(page)).toEqual([{ kind: 'home', page: 'inbox' }]);
      await expect(page.getByRole('textbox', { name: '宿主草稿' })).toHaveValue('独立草稿');
      if (scene === 'H02') await expect(page.getByRole('region', { name: '决定详情' })).toHaveCount(0);
    } else if (firstChat) {
      await panel.getByRole('button', { name: '研究员' }).click();
      expect(await clicks(page)).toEqual([{ kind: 'bot', botId: 'b-research' }]);
      await expect(panel.getByRole('button', { name: '研究员' })).toHaveAttribute('aria-current', 'page');
    } else if (listing) {
      await panel.getByRole('button', { name: '查看全部 Bot' }).click();
      expect(await clicks(page)).toEqual([{ kind: 'bots' }]);
      await expect(panel.getByRole('button', { name: '查看全部 Bot' })).toHaveAttribute('aria-current', 'page');
    } else {
      await panel.getByRole('button', { name: '首批试用方案', exact: true }).click();
      expect(await clicks(page)).toEqual([{ kind: 'conversation', scope: {
        botId: 'b-research', conversationId: 'c-trial', messageId: 'm-1', runId: 'r-1', revision: 3,
      } }]);
      await expect(panel.getByRole('button', { name: '首批试用方案', exact: true })).toHaveAttribute('aria-current', 'page');
    }
  });
}

test('桌面折叠、恢复焦点、两类对话、全局搜索及同名项目', async ({ page }) => {
  await page.evaluate(() => window.navFixture.render({ scene: 'C02' }));
  await page.getByRole('button', { name: '收起二级导航' }).focus();
  await page.keyboard.press('Enter');
  const reveal = page.getByRole('button', { name: '展开二级导航' });
  await expect(reveal).toBeFocused();
  await expect(page.locator('aside')).toBeHidden();
  expect((await sidebar(page).boundingBox())?.width).toBe(64);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '收起二级导航' })).toBeFocused();

  const panel = tree(page, '对话');
  const pinned = panel.getByRole('button', { name: '置顶对话', exact: true });
  const recent = panel.getByRole('button', { name: '最近对话', exact: true });
  await pinned.focus();
  await page.keyboard.press('Space');
  await expect(pinned).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: '每周工作复盘' })).toBeHidden();
  await expect(recent).toHaveAttribute('aria-expanded', 'true');
  await recent.click();
  await expect(panel.getByRole('button', { name: '首批试用方案', exact: true })).toBeHidden();
  await recent.click();
  const selected = panel.getByRole('button', { name: '首批试用方案', exact: true });
  await expect(selected).toHaveAttribute('aria-current', 'page');
  await selected.focus();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '首批试用方案的更多操作' })).toBeFocused();
  await page.keyboard.press('Enter');
  expect((await clicks(page)).at(-1)).toMatchObject({ kind: 'conversation-menu', scope: { revision: 3 } });

  await page.keyboard.press('Meta+k');
  await expect(tree(page, '搜索')).toBeVisible();
  expect(await page.evaluate(() => window.navFixture.shortcuts)).toBe(1);
  const star = tree(page, '搜索').getByRole('button', { name: '只看收藏' });
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  const kind = tree(page, '搜索').getByRole('button', { name: '对话' });
  await kind.click();
  await expect(kind).toHaveAttribute('aria-pressed', 'true');

  await rail(page).getByRole('button', { name: '项目' }).click();
  const projectButtons = tree(page, '项目').getByRole('button', { name: 'A 项目' });
  await expect(projectButtons).toHaveCount(2);
  await projectButtons.last().click();
  await expect(projectButtons.last()).toHaveAttribute('aria-current', 'page');
  await expect(projectButtons.first()).not.toHaveAttribute('aria-current', 'page');
  expect((await clicks(page)).at(-1)).toEqual({ kind: 'project', projectId: 'p-shared' });

  await rail(page).getByRole('button', { name: '全部功能' }).click();
  for (const [label, target] of [
    ['发现', { kind: 'apps', page: 'discover' }],
    ['我的', { kind: 'apps', page: 'mine' }],
    ['测试应用', { kind: 'app', appId: 'a-1' }],
    ['团队协作', { kind: 'app-category', categoryId: 'cat-1' }],
  ] as const) {
    await tree(page, '全部功能').getByRole('button', { name: label, exact: true }).click();
    expect((await clicks(page)).at(-1)).toEqual(target);
  }
  await rail(page).getByRole('button', { name: '设置' }).click();
  expect((await clicks(page)).at(-1)).toEqual({ kind: 'settings' });
  await rail(page).getByRole('button', { name: '账户 · Albert' }).click();
  expect((await clicks(page)).at(-1)).toEqual({ kind: 'account' });
});

for (const width of [320, 390]) {
  test(width + 'px · 抽屉、暗色、键盘、取消和路由返回', async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.navFixture.render({ scene: 'C02', theme: 'dark' }));
    const open = rail(page).getByRole('button', { name: '打开二级导航' });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '对话' });
    await expect(dialog).toBeVisible();
    const close = dialog.getByRole('button', { name: '关闭导航' });
    await expect(close).toBeFocused();
    expect(await dialog.boundingBox()).toEqual({ x: 64, y: 0, width: 240, height: 844 });
    await expect(dialog).toHaveCSS('background-color', 'rgb(35, 38, 46)');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    for (let index = 0; index < 28; index += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !document.querySelector('main')?.contains(document.activeElement))).toBe(true);
    }

    if (info.project.name === 'chromium') {
      await page.screenshot({ path: resolve(output, 'screenshots', 'mobile-' + width + '-dark.png') });
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
    expect(await clicks(page)).toEqual([]);

    await open.click();
    await page.mouse.click(24, 190);
    await expect(dialog).toBeHidden();
    expect(await clicks(page)).toEqual([]);

    await open.click();
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => window.navFixture.shortcuts)).toBe(1);
    const searchRail = rail(page).getByRole('button', { name: '搜索', exact: true });
    await searchRail.click();
    const searchDialog = page.getByRole('dialog', { name: '搜索' });
    await expect(searchDialog).toBeVisible();
    await searchDialog.getByRole('button', { name: '只看收藏' }).click();
    await expect(searchDialog.getByRole('button', { name: '只看收藏' })).toHaveAttribute('aria-pressed', 'true');
    await expect(searchDialog).toBeVisible();
    const blocked = searchDialog.getByRole('button', { name: /团队范围/ });
    await expect(blocked).toHaveAttribute('aria-disabled', 'true');
    await blocked.focus();
    const before = await clicks(page);
    await page.keyboard.press('Enter');
    expect(await clicks(page)).toEqual(before);
    await searchDialog.getByRole('button', { name: '关闭导航' }).click();
    await expect(searchRail).toBeFocused();

    await rail(page).getByRole('button', { name: '对话', exact: true }).click();
    await expect(dialog.getByRole('button', { name: '首批试用方案', exact: true })).toHaveAttribute('aria-current', 'page');
    await dialog.getByRole('button', { name: /^渠道调研报告(?: BuyCN)?$/ }).click();
    await expect(dialog).toBeHidden();
    expect((await clicks(page)).at(-1)).toMatchObject({
      kind: 'conversation', scope: { botId: 'b-research', conversationId: 'c-channel', projectId: 'p-buy' },
    });
    await expect(page.getByRole('textbox', { name: '宿主草稿' })).toHaveValue('独立草稿');

    await open.click();
    await expect(dialog.getByRole('button', { name: '最近对话', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '最近对话', exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator("aside")).toBeVisible();
    await expect(tree(page, '对话').getByRole('button', { name: '最近对话', exact: true }))
      .toHaveAttribute('aria-expanded', 'false');
    await page.setViewportSize({ width, height: 844 });
    await expect(dialog).toBeHidden();
  });
}

test('受控选中、读失败、加载与空数据以及只读反例', async ({ page }) => {
  await page.evaluate(() => window.navFixture.render({ faults: true }));
  const home = tree(page, '首页');
  await expect(home.getByText('未读数读取失败')).toBeVisible();
  await expect(home.getByText('正在读取今日到期数…')).toBeVisible();
  await expect(home.getByRole('button', { name: '收件箱', exact: true })).toBeVisible();
  await home.getByRole('button', { name: '重试读取未读数' }).click();
  expect(await page.evaluate(() => window.navFixture.retries)).toEqual(['inbox']);
  const quickRecord = home.getByRole('button', { name: /快速记录/ });
  await expect(quickRecord).toHaveAttribute('aria-disabled', 'true');
  await quickRecord.focus();
  await page.keyboard.press('Enter');
  expect(await clicks(page)).toEqual([]);

  await rail(page).getByRole('button', { name: '对话', exact: true }).click();
  const chat = tree(page, '对话');
  await expect(chat.getByText('无法读取我的 Bot')).toBeVisible();
  await expect(chat.getByText('暂无置顶对话')).toBeVisible();
  await expect(chat.getByText('正在读取最近对话…')).toBeVisible();
  await expect(chat.getByRole('button', { name: /新建 Bot/ })).toHaveAttribute('aria-disabled', 'true');

  await page.evaluate(() => window.navFixture.render({ ignore: true }));
  await home.getByRole('button', { name: /我的待办/ }).click();
  expect(await clicks(page)).toEqual([{ kind: 'home', page: 'tasks' }]);
  await expect(home.getByRole('button', { name: '工作概览' })).toHaveAttribute('aria-current', 'page');
  await expect(home.getByRole('button', { name: /我的待办/ })).not.toHaveAttribute('aria-current', 'page');
});

test('示例映射分离未读与到期并保留同名会话 ID', async ({ page }) => {
  const mapped = await page.evaluate(() => {
    const { mapHomeCounts, mapWorkspaceThreads } = window.navFixture;
    const counts = mapHomeCounts({ status: 'error' }, { status: 'ready', value: 0 });
    const failed = mapWorkspaceThreads({ status: 'error', message: '索引不可读' }, () => {
      throw new Error('失败数据不应分组');
    });
    const threads = mapWorkspaceThreads({
      status: 'ready', value: { projectId: 'p1', threads: [
        { conversationId: 'c1', botId: 'b1', title: '同名', updatedAt: '2026-12-29T00:00:00Z' },
        { conversationId: 'c2', botId: 'b2', title: '同名', updatedAt: '2026-12-30T00:00:00Z' },
      ] },
    }, (updatedAt) => ({ id: updatedAt.slice(0, 10), label: '简写日期' }));
    return { counts, failed, threads };
  });
  expect(mapped.counts).toEqual({
    inbox: { status: 'error' }, tasks: { status: 'ready', value: { value: 0, label: '今日到期' } },
  });
  expect(mapped.failed).toEqual({ status: 'error', message: '索引不可读' });
  expect(mapped.threads).toMatchObject({ status: 'ready', value: [
    { items: [{ id: 'c2', scope: { projectId: 'p1', conversationId: 'c2', botId: 'b2' } }] },
    { items: [{ id: 'c1', scope: { projectId: 'p1', conversationId: 'c1', botId: 'b1' } }] },
  ] });
});

for (const { theme, system, appearance } of [
  { theme: 'light', system: 'dark', appearance: 'light' },
  { theme: 'dark', system: 'light', appearance: 'dark' },
  { theme: 'system', system: 'light', appearance: 'light' },
  { theme: 'system', system: 'dark', appearance: 'dark' },
] as const) {
  test(`V2-P2-02① · 发布专员喇叭配色 · ${theme}/${system}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: system });
    await page.evaluate((mode) => window.navFixture.render({
      scene: 'B06', theme: mode, compareBotIcons: true,
    }), theme);

    const bots = tree(page, '对话').getByRole('region', { name: '我的 Bot' });
    const release = bots.getByRole('button', { name: '发布专员', exact: true });
    const intake = bots.getByRole('button', { name: '需求专员', exact: true });
    const pink = release.locator('[data-tone="megaphone"]');
    const green = intake.locator('[data-tone="panel"]');
    await expect(pink.locator('svg.lucide-megaphone')).toBeVisible();
    await expect(green.locator('svg.lucide-panel-top')).toBeVisible();

    const dark = appearance === 'dark';
    await expect(pink).toHaveCSS('color', dark ? 'rgb(237, 179, 203)' : 'rgb(175, 65, 107)');
    await expect(pink).toHaveCSS('background-color', dark ? 'rgb(66, 48, 61)' : 'rgb(249, 229, 238)');
    await expect(green).toHaveCSS('color', dark ? 'rgb(165, 230, 211)' : 'rgb(32, 121, 109)');
    await expect(green).toHaveCSS('background-color', dark ? 'rgb(35, 76, 69)' : 'rgb(225, 244, 237)');

    if (theme !== 'system') {
      const folder = resolve(output, 'screenshots');
      await mkdir(folder, { recursive: true });
      await bots.screenshot({ path: resolve(folder, `V2-P2-02-${info.project.name}-${theme}.png`) });
    }
  });
}
