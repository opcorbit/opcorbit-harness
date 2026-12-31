import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const requireFromTest = createRequire(__filename);
const requireFromTsx = createRequire(requireFromTest.resolve('tsx/package.json'));
const esbuild: {
  build(options: Record<string, unknown>): Promise<{ outputFiles: readonly { path: string; text: string }[] }>;
} = requireFromTsx('esbuild');
let script: string;
let css: string;

test.beforeAll(async () => {
  const { outputFiles } = await esbuild.build({
    entryPoints: [join(__dirname, 'fixture.tsx')],
    outfile: 'fixture.js',
    bundle: true,
    write: false,
    loader: { '.svg': 'dataurl', '.module.css': 'local-css' },
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  script = outputFiles.find(file => file.path.endsWith('.js'))!.text;
  css = outputFiles.find(file => file.path.endsWith('.css'))!.text;
});

async function show(page: Page, scenario?: Window['homeScenario'], dark = false) {
  await page.route('**/*', route => route.abort());
  await page.setContent('<!DOCTYPE html><html lang="zh-CN"><body><div id="app"></div></body></html>');
  await page.evaluate(({ scenario, dark }) => {
    window.homeScenario = scenario;
    window.homeDark = dark;
  }, { scenario, dark });
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: script });
  await expect(page.getByRole('heading', { name: '早上好，Albert' })).toBeVisible();
}

const featured = (page: Page) => page.getByRole('region', { name: '首要决定' });
const drawer = (page: Page) => page.getByRole('complementary', { name: '查看并决定' });
const readEvidence = (page: Page) => page.evaluate(() => window.homeEvidence);

test('H01 · 单列概览、晨报返回、未读和待决分别筛选、输入保留', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await show(page);
  await expect(featured(page)).toHaveCount(1);
  const card = (await featured(page).boundingBox())!;
  expect(card.width).toBe(900);
  expect(card.x).toBe(422);
  expect(card.y).toBeCloseTo(201, -1);
  const composer = (await page.locator('.mock-composer').boundingBox())!;
  expect(composer.x).toBe(card.x);
  expect(composer.width).toBe(card.width);
  const composerFrame = page.locator('.mock-composer').locator('..');
  await expect(composerFrame).toHaveCSS('max-height', '38%');
  await expect(composerFrame).toHaveCSS('padding-top', '6px');
  await expect(composerFrame).toHaveCSS('padding-bottom', '20px');
  await page.screenshot({ path: info.outputPath('H01-1440x900.png') });

  const draft = page.getByRole('textbox', { name: '宿主草稿' });
  await draft.fill('保留这条未发送的草稿');
  const brief = page.getByRole('button', { name: '查看晨报' });
  await brief.click();
  await expect(page.getByRole('complementary', { name: '晨报' })).toContainText('原型 · 合成晨报');
  await page.getByRole('button', { name: '关闭右栏' }).click();
  await expect(brief).toBeFocused();
  await page.getByRole('button', { name: '2 件待决定' }).click();
  await expect(page.getByRole('tab', { name: '待决定', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: /周报有新留言/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /本周先邀请/ })).toBeVisible();
  await page.getByRole('tab', { name: '未读', exact: true }).click();
  await expect(page.getByRole('button', { name: /周报有新留言/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /本周先邀请/ })).toHaveCount(0);
  await page.getByRole('button', { name: '工作概览', exact: true }).last().click();
  await expect(draft).toHaveValue('保留这条未发送的草稿');
  await expect(page.getByText('幕僚长', { exact: true }).last()).toBeVisible();
  expect(await readEvidence(page)).toMatchObject({ confirmations: [], records: [], invites: 0 });
  expect(errors).toEqual([]);
});

test('H01 · 到期待办、完成撤销、日程与原事项回读', async ({ page }, info) => {
  await show(page);
  await page.getByRole('button', { name: '2 项待办今天到期' }).click();
  await expect(page.getByRole('tab', { name: '今天到期' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('复核次日汇总')).toHaveCount(0);
  await expect(page.getByText('试用准备会')).toHaveCount(0);
  await page.getByRole('checkbox', { name: '完成 · 核对供应商报价' }).check();
  await expect(page.getByRole('checkbox', { name: '撤销完成 · 核对供应商报价' })).toBeChecked();
  await page.getByRole('checkbox', { name: '撤销完成 · 核对供应商报价' }).uncheck();
  await page.getByRole('button', { name: /核对供应商报价/ }).click();
  await expect(page.getByRole('dialog', { name: '宿主原事项' })).toContainText('message-prices');
  await page.getByRole('button', { name: '返回首页视图' }).click();
  await page.getByRole('button', { name: '工作概览', exact: true }).last().click();
  await expect(page.getByRole('button', { name: '2 项待办今天到期' })).toBeVisible();
  await page.getByRole('button', { name: '查看日程' }).click();
  await expect(page.getByText('试用准备会')).toBeVisible();
  await expect(page.getByText('复核次日汇总')).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: '收藏' }).click();
  await expect(page.getByText('渠道调研报告')).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: '最近访问' }).click();
  await expect(page.getByText('整理客户反馈')).toBeVisible();
  const evidence = await readEvidence(page);
  expect(evidence).toMatchObject({
    tasks: [{ id: 'task-prices', done: true }, { id: 'task-prices', done: false }],
    opens: [{ id: 'message-prices', projectId: 'project-buy', conversationId: 'conversation-prices' }],
  });
  await info.attach('H01-synthetic-task-readback.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
});

test('H01 · 加载、失败、重试、无待决上移和待办写入失败', async ({ page }) => {
  await show(page, 'loading');
  await expect(page.getByText('待决定加载中')).toBeVisible();
  await expect(page.getByText('没有待决定', { exact: true })).toHaveCount(0);
  await show(page, 'failure');
  await expect(page.getByRole('alert').filter({ hasText: '收件箱加载失败' })).toBeVisible();
  await expect(page.getByText('今天没有到期待办')).toHaveCount(0);
  await page.getByRole('button', { name: '重试' }).first().click();
  await expect(featured(page)).toBeVisible();
  expect((await readEvidence(page)).retries).toEqual(['inbox']);
  const populatedY = (await page.getByRole('heading', { name: '今日安排' }).boundingBox())!.y;
  await show(page, 'empty');
  await expect(page.getByRole('button', { name: '没有待决定' })).toBeVisible();
  await expect(featured(page)).toHaveCount(0);
  expect((await page.getByRole('heading', { name: '今日安排' }).boundingBox())!.y).toBeLessThan(populatedY);
  await show(page, 'taskFailure');
  const task = page.getByRole('checkbox', { name: '完成 · 核对供应商报价' });
  await task.click();
  await expect(page.getByRole('alert')).toHaveText('无法更新待办，请重试。');
  await expect(task).not.toBeChecked();
  await expect(page.getByText('已完成任务')).toHaveCount(0);
});

test('H02 · 桌面保留主区、默认空选、原话和依据、取消及单次版本读回', async ({ page }, info) => {
  await show(page);
  const trigger = featured(page).getByRole('button', { name: '查看并决定' });
  await trigger.click();
  const panel = drawer(page);
  await expect(panel.getByRole('heading', { name: '查看并决定' })).toBeFocused();
  await expect(panel.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '确认决定' })).toBeDisabled();
  const bounds = (await panel.boundingBox())!;
  expect(bounds.x).toBe(1032);
  expect(bounds.width).toBe(408);
  await expect(featured(page)).toBeVisible();
  await page.screenshot({ path: info.outputPath('H02-1440x900-unselected.png') });

  await panel.getByRole('button', { name: '定位到项目原话' }).click();
  await expect(page.getByRole('dialog')).toContainText('message-original');
  await page.getByRole('button', { name: '返回首页视图' }).click();
  await panel.getByRole('button', { name: /试用报名表/ }).click();
  await expect(page.getByRole('dialog')).toContainText('evidence-signup');
  await page.getByRole('button', { name: '返回首页视图' }).click();
  const option = panel.getByRole('radio', { name: '首批安排 6 家' });
  await option.focus();
  await page.keyboard.press('Space');
  await expect(option).toBeChecked();
  await option.evaluate(element => element.blur());
  await page.screenshot({ path: info.outputPath('H02-1440x900.png') });

  const confirm = panel.getByRole('button', { name: '确认首批 6 家' });
  await confirm.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await panel.getByRole('button', { name: '取消确认' }).click();
  expect((await readEvidence(page)).records).toEqual([]);
  expect((await readEvidence(page)).confirmations).toHaveLength(1);
  await confirm.click();
  await panel.getByRole('button', { name: '仅记录试用名额' }).evaluate(button => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect(panel.getByText('已记录试用名额（合成读回）')).toBeVisible();
  await expect(page.getByRole('button', { name: '1 件待决定' })).toBeVisible();
  await panel.getByRole('button', { name: '关闭右栏' }).click();
  const inbox = page.getByRole('navigation').getByRole('button', { name: /收件箱/ });
  await inbox.click();
  await page.getByRole('button', { name: /本周先邀请.*已记录试用名额/ }).click();
  await expect(drawer(page).getByText('已记录试用名额（合成读回）')).toBeVisible();
  await drawer(page).getByRole('button', { name: '定位到项目原话' }).click();
  await expect(page.getByRole('dialog')).toContainText('项目决定版本 2');
  const evidence = await readEvidence(page);
  expect(evidence).toMatchObject({
    records: [{ id: 'decision-trial', revision: 2, optionId: 'six' }], invites: 0,
  });
  await info.attach('H02-synthetic-readback.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
});

test('H02 · 暂缓重开、待补证及过期重读清空旧选择', async ({ page }) => {
  await show(page);
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  await drawer(page).getByRole('button', { name: '稍后提醒' }).click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(featured(page)).toContainText('待补证');
  await featured(page).getByRole('button', { name: '查看缺少的依据' }).click();
  await expect(drawer(page).getByText('请补充本周支持排班。')).toBeVisible();
  await expect(drawer(page).getByRole('button', { name: /确认/ })).toHaveCount(0);
  await drawer(page).getByRole('button', { name: '关闭右栏' }).click();
  await featured(page).getByRole('button', { name: '已暂缓 1 件' }).click();
  await page.getByRole('button', { name: /本周先邀请/ }).click();
  await expect(drawer(page).getByText('已暂缓', { exact: true })).toBeVisible();
  await expect(drawer(page).getByRole('radio', { name: '首批安排 6 家' })).toBeDisabled();
  await drawer(page).getByRole('button', { name: '恢复待决定' }).click();
  await drawer(page).getByRole('radio', { name: '首批安排 6 家' }).check();
  await drawer(page).getByRole('button', { name: '定位到项目原话' }).click();
  await page.getByRole('button', { name: '模拟原决定版本刷新' }).click();
  await expect(drawer(page).getByRole('alert')).toContainText('过期');
  await expect(drawer(page).getByRole('radio')).toHaveCount(0);
  await drawer(page).getByRole('button', { name: '重读决定' }).click();
  await expect(drawer(page).getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: '确认决定' })).toBeDisabled();
  expect(await readEvidence(page)).toMatchObject({
    deferrals: [{ id: 'decision-trial', deferred: true }, { id: 'decision-trial', deferred: false }],
    retries: ['decision'], confirmations: [], records: [], invites: 0,
  });
});

test('H02 · 确认启动失败与部分接入提示', async ({ page }) => {
  await show(page, 'confirmFailure');
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  await drawer(page).getByRole('radio', { name: '首批安排 6 家' }).check();
  await drawer(page).getByRole('button', { name: '确认首批 6 家' }).click();
  await expect(drawer(page).getByRole('alert')).toContainText('无法进入确认');
  await expect(drawer(page).getByRole('button', { name: '确认首批 6 家' })).toBeEnabled();
  expect((await readEvidence(page)).records).toEqual([]);
  await show(page, 'prototype');
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  await drawer(page).getByRole('radio', { name: '首批安排 6 家' }).check();
  await expect(drawer(page).getByRole('button', { name: '确认首批 6 家' })).toBeDisabled();
  await expect(drawer(page).getByText(/部分接入/)).toBeVisible();
});

for (const width of [320, 390]) {
  test(`H01/H02 · ${width}px 暗色、无横向溢出、右栏关闭与草稿回读`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await show(page, 'normal', true);
    const draft = page.getByRole('textbox', { name: '宿主草稿' });
    await draft.fill('窄屏草稿');
    await page.screenshot({ path: info.outputPath(`H01-${width}-dark.png`) });
    const trigger = featured(page).getByRole('button', { name: '查看并决定' });
    await trigger.click();
    await expect(featured(page)).toBeHidden();
    await expect(drawer(page)).toHaveCSS('width', `${width}px`);
    await expect(drawer(page).getByRole('button', { name: '关闭右栏' })).toBeVisible();
    await drawer(page).getByRole('radio', { name: '首批安排 6 家' }).check();
    await expect(drawer(page).getByRole('button', { name: '确认首批 6 家' })).toBeEnabled();
    await page.screenshot({ path: info.outputPath(`H02-${width}-dark.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await drawer(page).getByRole('button', { name: '关闭右栏' }).click();
    await expect(trigger).toBeFocused();
    await expect(draft).toHaveValue('窄屏草稿');
  });
}

test('V-P1-04 · 宿主控件占满时桌面主区与抽屉顶栏严格 56px 平齐', async ({ page }, info) => {
  await show(page, 'crowdedHeader');
  const header = page.locator('header').filter({ hasText: '工作概览' });
  await expect(header).toHaveCSS('height', '56px');
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  const panelHeader = drawer(page).getByRole('heading', { name: '查看并决定', exact: true }).locator('..');
  const mainBox = (await header.boundingBox())!;
  const drawerBox = (await panelHeader.boundingBox())!;
  expect(mainBox.height).toBe(56);
  expect(drawerBox.height).toBe(56);
  expect(mainBox.y + mainBox.height).toBe(drawerBox.y + drawerBox.height);
  const first = (await header.getByRole('button', { name: '宿主控件 1', exact: true }).boundingBox())!;
  const last = (await header.getByRole('button', { name: '宿主控件 10' }).boundingBox())!;
  expect(first.y).toBe(last.y);
  await info.attach('V-P1-04-header-bounds.json', {
    body: JSON.stringify({ mainBox, drawerBox, first, last }, null, 2), contentType: 'application/json',
  });

  await drawer(page).getByRole('button', { name: '关闭右栏' }).click();
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(header.getByRole('heading', { name: '工作概览', exact: true })).toBeVisible();
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(72);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test('E-P1-03 · W 精确标题查询、受控页签及键盘选择', async ({ page }) => {
  await show(page);
  const heading = page.getByRole('heading', { name: '工作概览', exact: true });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveJSProperty('tagName', 'H2');
  await expect(page.getByRole('heading', { name: '早上好，Albert', level: 1 })).toBeVisible();
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  await expect(heading).toBeVisible();
  await drawer(page).getByRole('button', { name: '关闭右栏' }).click();

  await page.getByRole('button', { name: '2 件待决定' }).click();
  const inboxTabs = page.getByRole('tablist', { name: '筛选收件箱' });
  const pending = inboxTabs.getByRole('tab', { name: '待决定', exact: true, selected: true });
  await expect(page.getByRole('tabpanel', { name: '待决定' })).toBeVisible();
  await pending.press('ArrowLeft');
  await expect(inboxTabs.getByRole('tab', { name: '未读', exact: true, selected: true })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: '未读' })).toContainText('周报有新留言');
  await expect(page.getByRole('heading', { name: '收件箱', level: 2, exact: true })).toBeVisible();

  await page.getByRole('button', { name: '工作概览', exact: true }).last().click();
  await page.getByRole('button', { name: '2 项待办今天到期' }).click();
  const taskTabs = page.getByRole('tablist', { name: '筛选待办' });
  await taskTabs.getByRole('tab', { name: '今天到期', selected: true }).press('Home');
  await expect(taskTabs.getByRole('tab', { name: '全部', selected: true })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: '全部' })).toContainText('复核次日汇总');
  await expect(page.getByRole('heading', { name: '我的待办', level: 2, exact: true })).toBeVisible();
});

test('E-P2-03 · 首页与待办撤销、手动关闭和三秒消失', async ({ page }, info) => {
  await show(page);
  const complete = page.getByRole('checkbox', { name: '完成 · 核对供应商报价', exact: true });
  const completed = page.getByRole('checkbox', { name: '撤销完成 · 核对供应商报价', exact: true });
  const undone = page.getByRole('button', { name: '撤销', exact: true });
  const notice = page.getByRole('status').filter({ hasText: '已完成任务' });

  await complete.check();
  await expect(notice).toBeVisible();
  await page.screenshot({ path: info.outputPath('H01-v2-undo.png') });
  await undone.click();
  await expect(complete).not.toBeChecked();
  await expect(undone).toHaveCount(0);

  await page.getByRole('button', { name: '2 项待办今天到期' }).click();
  await complete.check();
  await expect(notice).toBeVisible();
  await page.getByRole('button', { name: '关闭完成提示' }).click();
  await expect(completed).toBeChecked();
  await expect(undone).toHaveCount(0);

  await completed.uncheck();
  await complete.check();
  await expect(notice).toBeVisible();
  await expect(notice).toBeHidden({ timeout: 4500 });
  await expect(completed).toBeChecked();
  expect((await readEvidence(page)).tasks).toEqual([
    { id: 'task-prices', done: true }, { id: 'task-prices', done: false },
    { id: 'task-prices', done: true }, { id: 'task-prices', done: false },
    { id: 'task-prices', done: true },
  ]);

  await page.getByRole('navigation').getByRole('button', { name: '日程', exact: true }).click();
  await completed.uncheck();
  await complete.check();
  await expect(completed).toBeChecked();
  await expect(undone).toHaveCount(0);
});

test('E-P2-03 · 1440×900 抽屉二段确认取消按钮完整可见', async ({ page }, info) => {
  await show(page, 'tallConfirmation');
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  const panel = drawer(page);
  await panel.getByRole('radio', { name: '首批安排 6 家' }).check();
  await panel.getByRole('button', { name: '确认首批 6 家' }).click();
  const slot = panel.getByRole('region', { name: '宿主确认演示' });
  const cancel = slot.getByRole('button', { name: '取消确认' });
  await expect(slot.locator('..')).toHaveCSS('padding-bottom', '24px');
  await expect(cancel).toBeInViewport({ ratio: 1 });
  const cancelBox = (await cancel.boundingBox())!;
  const bodyBox = (await slot.locator('..').boundingBox())!;
  expect(cancelBox.y + cancelBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height - 24);
  await page.screenshot({ path: info.outputPath('H02-v2-confirmation.png') });
  await cancel.click();
  await expect(slot).toHaveCount(0);
  expect((await readEvidence(page)).records).toEqual([]);
});

for (const { width, height, scale } of [
  { width: 320, height: 720, scale: 1 },
  { width: 390, height: 844, scale: 1 },
  { width: 720, height: 450, scale: 2 },
]) {
  const dimensions = `${width}x${height}@${scale}x`;
  test.describe(dimensions, () => {
    test.use({ viewport: { width, height }, deviceScaleFactor: scale });
    test('V2-P2-01 · 多行输入区初始完整露出两个按钮和 BYOS 告知', async ({ page }, info) => {
      await show(page, 'multilineComposer');
      const frame = page.locator('.mock-composer').locator('..');
      const geometry = await frame.evaluate(element => {
        const frameBox = element.getBoundingClientRect();
        const root = element.closest('[data-theme]')!;
        const rootBox = root.getBoundingClientRect();
        const visibleFrame = {
          top: frameBox.top + element.clientTop,
          bottom: Math.min(frameBox.bottom, frameBox.top + element.clientTop + element.clientHeight),
          left: frameBox.left + element.clientLeft, right: frameBox.left + element.clientLeft + element.clientWidth,
        };
        function inspect(selector: string) {
          const item = element.querySelector(selector)!;
          const { left, top, right, bottom } = item.getBoundingClientRect();
          const points = [
            [(left + right) / 2, top + 2], [(left + right) / 2, bottom - 2],
            [left + 2, (top + bottom) / 2], [right - 2, (top + bottom) / 2],
          ] as const;
          return { top, bottom, left, right, occluded: points.some(([x, y]) => !item.contains(document.elementFromPoint(x, y))) };
        }
        return {
          viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
          scrollTop: element.scrollTop,
          frame: visibleFrame, root: { top: rootBox.top, left: rootBox.left, bottom: rootBox.bottom, right: rootBox.right },
          overflowX: { page: document.documentElement.scrollWidth - innerWidth,
            root: root.scrollWidth - root.clientWidth, composer: element.scrollWidth - element.clientWidth },
          clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
          send: inspect('[aria-label="发送"]'), context: inspect('[aria-label="上下文"]'),
          byos: inspect('[data-testid="byos-boundary-notice-text"]'),
        };
      });
      await info.attach(`H01-composer-${dimensions}.json`, { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
      expect(geometry.viewport).toEqual({ width, height, scale });
      expect(geometry.scrollTop).toBe(0);
      expect(geometry.overflowX).toEqual({ page: 0, root: 0, composer: 0 });
      expect(geometry.frame.top).toBeGreaterThanOrEqual(geometry.root.top);
      expect(geometry.frame.bottom).toBeLessThanOrEqual(geometry.root.bottom);
      for (const item of [geometry.send, geometry.context, geometry.byos]) {
        expect(item.top).toBeGreaterThanOrEqual(geometry.frame.top);
        expect(item.bottom).toBeLessThanOrEqual(geometry.frame.bottom + 0.5);
        expect(item.left).toBeGreaterThanOrEqual(geometry.frame.left);
        expect(item.right).toBeLessThanOrEqual(geometry.frame.right);
        expect(item.occluded).toBe(false);
      }
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: '上下文', exact: true })).toBeInViewport({ ratio: 1 });
      await expect(frame).toHaveCSS('max-height', '52%');
      await expect(frame).toHaveCSS('padding-top', '4px');
      await expect(frame).toHaveCSS('padding-bottom', '8px');
      await expect(frame).toHaveCSS('overscroll-behavior', 'contain');
      await page.screenshot({ path: info.outputPath(`H01-composer-${dimensions}.png`), scale: 'css' });
    });
  });
}

test('V2-P2-01 · 桌面视口内的 480px 容器也使用紧凑输入区', async ({ page }) => {
  await show(page);
  await page.addStyleTag({ content: '.fixture { grid-template-columns: 64px 240px 480px; }' });
  const frame = page.locator('.mock-composer').locator('..');
  await expect(frame).toHaveCSS('max-height', '52%');
  await expect(frame).toHaveCSS('padding-bottom', '8px');
});

const trialRequest = '“20 家客户已经报名。每位同事这周能跟进 3 家，目前有 2 位同事。首批先排 6 家，可以吗？”';
const trialSummary = '已有 20 家客户报名。团队本周最多能跟进 6 家，剩余 14 家可安排在下周。';

for (const [scenario, text] of [['duplicateDescription', trialRequest], ['duplicateSummary', trialSummary]] as const) {
  test(`E2-P2-02③ · ${scenario} 同文在原始请求中只出现一次`, async ({ page }, info) => {
    await show(page, scenario);
    await featured(page).getByRole('button', { name: '查看并决定' }).click();
    const panel = drawer(page);
    await expect(panel.getByText(text, { exact: true })).toHaveCount(1);
    await expect(panel.locator('blockquote')).toHaveText(text);
    await expect(panel.getByRole('button', { name: '定位到项目原话' })).toBeVisible();
    if (scenario === 'duplicateDescription') await page.screenshot({ path: info.outputPath('H02-deduplicated.png') });
  });
}

test('E2-P2-02③ · 描述与原话不同时各保留一处', async ({ page }) => {
  await show(page);
  await featured(page).getByRole('button', { name: '查看并决定' }).click();
  const panel = drawer(page);
  await expect(panel.getByText('这次需要确定首批试用名额，方便团队准备名单。', { exact: true })).toBeVisible();
  await expect(panel.locator('blockquote')).toHaveText(trialRequest);
  await expect(panel.getByRole('heading', { name: '原始请求', level: 4, exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '定位到项目原话' })).toBeVisible();
});

for (const scenario of [
  'unverifiedOriginal',
  'missingSourceOriginal',
  'incompleteSourceOriginal',
  'staleVersionOriginal',
] as const) {
  test(`F2 · ${scenario} 无服务端核定原话时标题显示为「决定摘要」且隐藏原话跳转`, async ({ page }) => {
    await show(page, scenario);
    await featured(page).getByRole('button', { name: '查看并决定' }).click();
    const panel = drawer(page);
    await expect(panel.getByRole('heading', { name: '决定摘要', level: 4, exact: true })).toBeVisible();
    await expect(panel.getByRole('heading', { name: '原始请求', level: 4, exact: true })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: '定位到项目原话' })).toHaveCount(0);
  });
}
