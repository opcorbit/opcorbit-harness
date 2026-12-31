import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('tsx/package.json'))('esbuild');
const origin = 'http://localhost';
const results = process.env.WB30_RESULTS;
const description = '我想要一个纪要助手。请根据我提供的会议记录，分别整理决定、待办、负责人和日期。没有明确日期时标注“待确认”，不要代我发送会议纪要。';
let browser;
let files;

before(async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./fixture.tsx', import.meta.url))],
    bundle: true, jsx: 'automatic', format: 'iife', write: false, outdir: '.',
  });
  files = Object.fromEntries(bundle.outputFiles.map((file) => [file.path.split('/').pop(), file.text]));
  if (results) await mkdir(results, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
});

after(async () => { await browser?.close(); });

async function withPage(run, options = {}) {
  const { query = '', viewport = { width: 1440, height: 900 }, colorScheme = 'light', deviceScaleFactor } = options;
  const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.origin + url.pathname);
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'application/javascript', body: files['fixture.js'] });
    if (url.pathname === '/fixture.css') return route.fulfill({ contentType: 'text/css', body: files['fixture.css'] });
    if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    if (url.pathname !== '/') return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BOTS 验收夹具</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script></html>',
    });
  });
  try {
    await page.goto(origin + '/' + query);
    await expect(page.getByRole('heading', { name: '我的 Bot' })).toBeVisible();
    await run(page);
    assert.deepEqual(errors, []);
    assert.ok(requests.every((request) => [origin + '/', origin + '/fixture.js', origin + '/fixture.css', origin + '/favicon.ico'].includes(request)), requests.join(', '));
  } finally {
    await context.close();
  }
}

const button = (where, name) => where.getByRole('button', { name, exact: true });
const tab = (where, name) => where.getByRole('tab', { name, exact: true });
const dialog = (page) => page.getByRole('dialog');
const search = (page) => page.getByRole('searchbox');
const card = (page, name) => button(page, `查看 ${name} 概览`);
const directory = (page) => page.getByRole('region', { name: '全部 Bot', exact: true });
const audit = (page) => page.evaluate(() => window.testControl.audit);
const screenshot = (page, name) => results ? page.screenshot({ path: join(results, name) }) : undefined;
async function setControl(page, patch) {
  await page.evaluate((value) => Object.assign(window.testControl, value), patch);
}
async function assertGeometry(locator, expected, tolerance = 4) {
  const actual = await locator.boundingBox();
  assert.ok(actual);
  for (const [edge, value] of Object.entries(expected)) {
    assert.ok(Math.abs(actual[edge] - value) <= tolerance, `${edge}: expected ${value}, got ${actual[edge]}`);
  }
  return actual;
}

test('B06/B07 · 1440×900 浅色同样本几何、打开与键盘取消', () => withPage(async (page) => {
  assert.deepEqual(await audit(page), []);
  const header = await assertGeometry(page.getByText('全部 Bot', { exact: true }), { x: 332 });
  const cardBox = await assertGeometry(card(page, '幕僚长').locator('..'), { x: 372, y: 237, width: 321, height: 218 });
  await screenshot(page, 'B06-desktop.png');
  await button(page, '导航新建 Bot').click();
  await dialog(page).getByLabel('想让这个 Bot 帮你做什么？').fill(description);
  const dialogBox = await assertGeometry(dialog(page), { x: 406, width: 628 });
  assert.ok(Math.abs((dialogBox.y + dialogBox.height / 2) - 450) < 2);
  assert.ok(Math.abs(dialogBox.height - 422) <= 16, JSON.stringify(dialogBox));
  await screenshot(page, 'B07-desktop.png');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(button(page, '导航新建 Bot')).toBeFocused();
  assert.deepEqual(await audit(page), []);
  console.log(JSON.stringify({ evidence: 'geometry', B06: { header, cardBox }, B07: { dialogBox } }));
}));

test('E2-P2-02① · Bot 卡片与内部按钮可按精确无障碍名称分别定位', () => withPage(async (page) => {
  const article = page.getByRole('article', { name: '研究员', exact: true });
  await expect(article).toHaveCount(1);
  await expect(article).toBeVisible();
  await expect(article).toHaveAccessibleName('研究员');
  for (const name of ['查看 研究员 概览', '与 研究员 新建对话', '研究员 设置']) {
    const action = button(article, name);
    await expect(action).toBeVisible();
    await expect(action).toHaveAccessibleName(name);
  }
}));

test('B06 · 职责搜索、三条独立入口、筛选保留和模板零调用', () => withPage(async (page) => {
  await expect(page.getByText('授权外对象')).toHaveCount(0);
  await expect(tab(page, '已启用')).toBeVisible();
  await search(page).fill('比较证据');
  await expect(page.getByRole('article')).toHaveCount(1);
  await card(page, '研究员').click();
  await expect(page.getByRole('heading', { name: '概览 · research' })).toBeVisible();
  await button(page, '返回目录').click();
  await expect(search(page)).toHaveValue('比较证据');
  await button(page, '研究员 设置').click();
  await expect(page.getByRole('heading', { name: '编辑 · research' })).toBeVisible();
  await button(page, '返回目录').click();
  await button(page, '与 研究员 新建对话').click();
  await expect(page.getByRole('heading', { name: '空会话 · research' })).toBeVisible();
  await button(page, '返回目录').click();
  await tab(page, '已启用').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, '模板库')).toBeFocused();
  await expect(page.getByText('没有符合当前搜索的结果。')).toBeVisible();
  await search(page).fill('');
  await button(page, '从此模板创建').click();
  await button(dialog(page), '预览配置').click();
  await button(dialog(page), '取消').click();
  await tab(page, '已停用').click();
  await expect(card(page, '历史留档')).toBeVisible();
  const archivedCard = page.getByRole('article', { name: '历史留档', exact: true });
  await expect(button(archivedCard, '与 历史留档 新建对话')).toBeDisabled();
  await expect(archivedCard).toContainText('已停用留档');
  await page.getByLabel('历史留档的更多操作').click();
  await expect(button(page, '恢复')).toHaveCount(0);
  assert.deepEqual((await audit(page)).map(({ action, payload }) => [action, payload.botId]), [
    ['overview', 'research'], ['settings', 'research'], ['chat', 'research'],
  ]);
}));

test('B06 · 停用取消、停用和恢复回读、零继承复制', () => withPage(async (page) => {
  const more = (name) => page.getByLabel(`${name}的更多操作`);
  await more('研究员').click();
  await button(page, '停用').click();
  await button(dialog(page), '取消').click();
  assert.deepEqual(await audit(page), []);
  await more('研究员').click();
  await button(page, '停用').click();
  await button(dialog(page), '确认停用').click();
  await expect(page.getByRole('status')).toContainText('已停用');
  await tab(page, '已停用').click();
  await expect(card(page, '研究员')).toBeVisible();
  const pausedResearcher = page.getByRole('article', { name: '研究员', exact: true });
  await expect(button(pausedResearcher, '与 研究员 新建对话')).toBeDisabled();
  await expect(pausedResearcher).toContainText('该 Bot 已停用，需恢复启用后才能发起对话');
  await more('研究员').click();
  await button(page, '恢复').click();
  await button(dialog(page), '确认恢复').click();
  await expect(page.getByRole('status')).toContainText('已恢复');
  await tab(page, '已启用').click();
  await more('研究员').click();
  await button(page, '复制 Bot').click();
  await dialog(page).getByLabel('新 Bot 名称').fill('研\u200b究员');
  await expect(button(dialog(page), '复制为草稿')).toBeDisabled();
  await dialog(page).getByLabel('新 Bot 名称').fill('研究员副本');
  await button(dialog(page), '复制为草稿').click();
  await expect(card(page, '研究员副本')).toBeVisible();
  await expect(button(page, '与 研究员副本 新建对话')).toHaveCount(0);
  const events = await audit(page);
  assert.deepEqual(events.map(({ action }) => action), ['pause', 'readback', 'resume', 'readback', 'copy', 'readback']);
  assert.equal(events[1].payload.status, 'paused');
  assert.equal(events[2].payload.authorizationConfirmed, true);
  assert.equal(events[3].payload.status, 'active');
  const { operationId, ...copy } = events[4].payload;
  assert.ok(operationId);
  assert.deepEqual(copy, { botId: 'research', projectId: 'test-project', revision: 1, policyEpoch: 1,
    name: '研究员副本', targetProjectId: 'test-project', inheritance: 'structure_only' });
  assert.notEqual(events[5].payload.botId, 'research');
  await page.reload();
  await expect(card(page, '研究员副本')).toBeVisible();
  console.log(JSON.stringify({ evidence: 'lifecycle-readback', statuses: [events[1].payload.status, events[3].payload.status, events[5].payload.status] }));
}));

test('B06 · 加载、失败重试、无数据、授权不足各自独立', () => withPage(async (page) => {
  async function state(value) { await page.evaluate((value) => window.testControl.viewState(value), value); }
  await state('loading');
  await expect(page.getByRole('status')).toHaveText('正在加载…');
  await expect(tab(page, '已启用')).toHaveText('已启用');
  await state('error');
  await expect(page.getByRole('alert')).toHaveText('列表加载失败。');
  await button(page, '重试').click();
  await expect(card(page, '幕僚长')).toBeVisible();
  await state('empty');
  await expect(page.getByText('暂无 Bot，可以新建或从模板添加。')).toBeVisible();
  await state('forbidden');
  await expect(page.getByRole('alert')).toHaveText('授权不足，无法查看此列表。');
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(button(page, '新建 Bot')).toBeDisabled();
  assert.deepEqual(await audit(page), []);
}));

test('B06 · 只读权限可看概览且隐藏管理动作', () => withPage(async (page) => {
  await expect(page.getByText('当前为只读权限。')).toBeVisible();
  await expect(button(page, '新建 Bot')).toBeDisabled();
  await expect(page.getByLabel('研究员的更多操作')).toHaveCount(0);
  await expect(button(page, '研究员 设置')).toHaveCount(0);
  await expect(button(page, '与 研究员 新建对话')).toBeDisabled();
  await card(page, '研究员').click();
  await expect(page.getByRole('heading', { name: '概览 · research' })).toBeVisible();
}, { query: '?readonly' }));

async function enterBlank(page, name = '定制草稿') {
  await button(page, '新建 Bot').click();
  await tab(dialog(page), '空白创建').click();
  await dialog(page).getByLabel('Bot 名称').fill(name);
  await dialog(page).getByLabel('职责').fill('整理合成数据');
  await dialog(page).getByLabel('输出格式').fill('事项');
  await button(dialog(page), '预览配置').click();
}

test('B07 · 空白模式取消、重名、拒绝和失败后保留输入，重试只回读一次', () => withPage(async (page) => {
  await enterBlank(page, '幕僚长');
  await expect(dialog(page).getByRole('alert')).toContainText('同名');
  await expect(button(dialog(page), '保存草稿')).toBeDisabled();
  await button(dialog(page), '取消').click();
  assert.deepEqual(await audit(page), []);
  await enterBlank(page);
  for (const [failure, message] of [['forbidden', '授权不足'], ['duplicate_name', '同名'], ['failed', '保存草稿失败']]) {
    await setControl(page, { failNext: failure });
    await button(dialog(page), '保存草稿').click();
    await expect(dialog(page).getByRole('alert')).toContainText(message);
    await expect(dialog(page).getByLabel('Bot 名称')).toHaveValue('定制草稿');
    await expect(card(page, '定制草稿')).toHaveCount(0);
  }
  await setControl(page, { deferred: true });
  await button(dialog(page), '保存草稿').click();
  await expect(button(dialog(page), '正在核对保存结果…')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeVisible();
  await page.evaluate(() => window.testControl.release());
  await expect(page.getByRole('status')).toContainText('配置草稿已保存');
  await expect(card(page, '定制草稿')).toBeVisible();
  const events = await audit(page);
  assert.deepEqual(events.map(({ action }) => action), ['save', 'save', 'save', 'save', 'readback']);
  assert.equal(new Set(events.slice(0, 4).map(({ payload }) => payload.operationId)).size, 1);
  await page.reload();
  await expect(card(page, '定制草稿')).toBeVisible();
}));

test('B07 · 未确认的写入不显示成功，不自动重试', () => withPage(async (page) => {
  await enterBlank(page);
  await setControl(page, { failNext: 'bad_receipt' });
  await button(dialog(page), '保存草稿').click();
  await expect(dialog(page).getByRole('alert')).toContainText('操作结果未确认');
  await expect(button(dialog(page), '保存草稿')).toBeDisabled();
  await expect(page.getByRole('status')).toHaveCount(0);
  assert.deepEqual((await audit(page)).map(({ action }) => action), ['save']);
}));

test('B07 · 同模板预览取消，两次保存并回读独立 ID 和配置', () => withPage(async (page) => {
  async function preview() {
    await tab(page, '模板库').click();
    await button(page, '从此模板创建').click();
    await expect(dialog(page).getByLabel('选择模板')).toHaveValue('test-template');
    await button(dialog(page), '预览配置').click();
    await expect(dialog(page).getByLabel('指令')).toHaveValue('仅整理用户提供的资料。');
  }
  await preview();
  await button(dialog(page), '取消').click();
  assert.deepEqual(await audit(page), []);
  for (const suffix of ['甲', '乙']) {
    await preview();
    await dialog(page).getByLabel('Bot 名称').fill('纪要 ' + suffix);
    await dialog(page).getByLabel('指令').fill('指令 ' + suffix);
    await button(dialog(page), '保存草稿').click();
    await expect(card(page, '纪要 ' + suffix)).toBeVisible();
  }
  const events = await audit(page);
  const saves = events.filter(({ action }) => action === 'save').map(({ payload }) => payload);
  const ids = events.filter(({ action }) => action === 'readback').map(({ payload }) => payload.botId);
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(saves.map(({ source, templateId, templateRevision }) => [source, templateId, templateRevision]), [
    ['template', 'test-template', 4], ['template', 'test-template', 4],
  ]);
  await page.reload();
  const configs = await page.evaluate(() => window.testControl.configs);
  assert.deepEqual(ids.map((id) => configs[id].systemPrompt), ['指令 甲', '指令 乙']);
  console.log(JSON.stringify({ evidence: 'template-readback', twoIndependentIds: true, instructions: ids.map((id) => configs[id].systemPrompt) }));
}));

test('B07 · 计量前确认、取消生成丢弃迟到信号、预览取消、保存后回读', () => withPage(async (page) => {
  async function prepare() {
    await button(page, '新建 Bot').click();
    await dialog(page).getByLabel('想让这个 Bot 帮你做什么？').fill(description);
    await expect(button(dialog(page), '生成配置草稿')).toBeDisabled();
    await dialog(page).getByRole('checkbox').check();
    await button(dialog(page), '生成配置草稿').click();
  }
  await setControl(page, { generationDelay: true });
  await prepare();
  await button(dialog(page), '取消').click();
  await page.evaluate(() => window.testControl.releaseGeneration());
  await expect(dialog(page)).toHaveCount(0);
  await setControl(page, { generationDelay: false });
  await prepare();
  await expect(dialog(page)).toHaveAccessibleName('预览配置草稿');
  await button(dialog(page), '取消').click();
  assert.deepEqual((await audit(page)).map(({ action }) => action), ['generate', 'abort', 'generate']);
  await prepare();
  await expect(dialog(page)).toHaveAccessibleName('预览配置草稿');
  await dialog(page).getByLabel('Bot 名称').fill('描述创建草稿');
  await button(dialog(page), '保存草稿').click();
  await expect(card(page, '描述创建草稿')).toBeVisible();
  const events = await audit(page);
  assert.deepEqual(events.map(({ action }) => action), ['generate', 'abort', 'generate', 'generate', 'save', 'readback']);
  assert.equal(events[4].payload.draftId, 'fixture-draft');
  await page.reload();
  await expect(card(page, '描述创建草稿')).toBeVisible();
}, { query: '?meter' }));

for (const width of [320, 390]) {
  test(`B06/B07 · ${width}px 窄屏深色无横向溢出`, () => withPage(async (page) => {
    async function fits() {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    assert.equal(await page.locator('section[aria-label="全部 Bot"]').evaluate((node) => getComputedStyle(node).colorScheme), 'dark');
    await fits();
    await screenshot(page, `B06-${width}-dark.png`);
    await button(page, '新建 Bot').click();
    await dialog(page).getByLabel('想让这个 Bot 帮你做什么？').fill(description);
    await fits();
    const sizes = await dialog(page).evaluate((node) => ({ scroll: node.scrollWidth, width: node.clientWidth }));
    assert.ok(sizes.scroll <= sizes.width, JSON.stringify(sizes));
    await expect(button(dialog(page), '生成配置草稿')).toBeVisible();
    await screenshot(page, `B07-${width}-dark.png`);
    await page.keyboard.press('Escape');
    await expect(button(page, '新建 Bot')).toBeFocused();
  }, { viewport: { width, height: 844 }, colorScheme: 'dark' }));
}

test('E-P1-03 · 目录页签精确无障碍名与视觉计数分离', () => withPage(async (page) => {
  const enabled = page.getByRole('tab', { name: '已启用', exact: true });
  await expect(enabled).toBeVisible();
  await expect(enabled).toHaveAccessibleName('已启用');
  await expect(enabled.locator('[aria-hidden="true"]')).toHaveText('5');
  await expect(enabled.locator('[aria-hidden="true"]')).toBeVisible();
  await expect(tab(page, '模板库')).toHaveAccessibleName('模板库');
  await expect(tab(page, '已停用')).toHaveAccessibleName('已停用');
  await enabled.focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, '模板库')).toBeFocused();
  await expect(tab(page, '模板库')).toHaveAttribute('aria-selected', 'true');
}));

test('V-P2-04 · 暗色头像底色与图标对比，覆盖全部图标变体', () => withPage(async (page) => {
  const root = directory(page);
  function palette() {
    return root.locator('[data-icon]').evaluateAll((nodes) => Object.fromEntries(nodes.map((node) => {
      const { backgroundColor, color } = getComputedStyle(node);
      return [node.dataset.icon, [backgroundColor, color]];
    })));
  }
  function channels(color) {
    const values = color.match(/\d+/g);
    assert.equal(values?.length, 3, color);
    return values.map(Number);
  }
  function luminance(color) {
    const [r, g, b] = channels(color).map((channel) => {
      const unit = channel / 255;
      return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const light = await palette();
  assert.equal(light.book[0], 'rgb(229, 237, 253)');
  await root.evaluate((node) => node.setAttribute('data-theme', 'dark'));
  const dark = await palette();
  assert.deepEqual(Object.keys(dark), ['sparkles', 'book', 'panel', 'code', 'megaphone']);
  for (const [icon, [background, foreground]] of Object.entries(dark)) {
    const rgb = channels(background);
    assert.notEqual(background, light[icon][0]);
    assert.ok(Math.max(...rgb) <= 80 && Math.max(...rgb) - Math.min(...rgb) <= 40, `${icon}: ${background}`);
    assert.ok((luminance(foreground) + 0.05) / (luminance(background) + 0.05) >= 4.5, icon);
  }
  await tab(page, '已停用').click();
  assert.deepEqual(await palette(), { bot: dark.book });
  await page.emulateMedia({ colorScheme: 'dark' });
  await root.evaluate((node) => node.removeAttribute('data-theme'));
  assert.deepEqual(await palette(), { bot: dark.book });
  console.log(JSON.stringify({ evidence: 'dark-avatar', dark }));
}));

test('V-P2-08 · B07 描述框与配置指令框不提供缩放手柄', () => withPage(async (page) => {
  await button(page, '新建 Bot').click();
  const input = dialog(page).getByLabel('想让这个 Bot 帮你做什么？');
  await expect(input).toHaveCSS('resize', 'none');
  await input.fill(description);
  await button(dialog(page), '生成配置草稿').click();
  await expect(dialog(page).getByLabel('指令')).toHaveCSS('resize', 'none');
}));

test('DEF-007 · 空白配置在提交前显示本机预览原型标牌', () => withPage(async (page) => {
  await enterBlank(page);
  await expect(dialog(page).getByText('本机预览 · 原型', { exact: true })).toBeVisible();
  await expect(button(dialog(page), '保存草稿')).toBeEnabled();
  assert.deepEqual(await audit(page), []);
  await screenshot(page, 'B07-blank-preview.png');
  await button(dialog(page), '取消').click();
  assert.deepEqual(await audit(page), []);
}));

const byosLayouts = [
  { label: '320x720', viewport: { width: 320, height: 720 } },
  { label: '390x844', viewport: { width: 390, height: 844 } },
  { label: '200-percent', viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 },
];

for (const { label, viewport, deviceScaleFactor } of byosLayouts) {
  test(`V-P1-03 · ${label} 目录内部滚动且完整 BYOS 提示持续可见`, () => withPage(async (page) => {
    const root = directory(page);
    const notice = page.getByLabel('BYOS 提示', { exact: true });
    const shortcut = button(page, '从模板添加 浏览适合你工作的 Bot 模板');
    await expect(root).toHaveCSS('overflow-y', 'auto');
    await expect(root).toHaveCSS('overflow-x', 'hidden');
    await expect(root).toHaveCSS('box-sizing', 'border-box');
    await expect(root.getByRole('article')).toHaveCount(23);

    async function layout() {
      return root.evaluate((node) => {
        const footer = document.querySelector('.fixture-byos');
        const section = node.getBoundingClientRect();
        const bounds = footer.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
        return {
          width: document.documentElement.clientWidth,
          height: document.documentElement.clientHeight,
          dpr: devicePixelRatio,
          rootBottom: section.bottom, noticeTop: bounds.top, noticeBottom: bounds.bottom,
          noticeReceivesHit: footer.contains(hit),
          rootScrollTop: node.scrollTop, rootScrollRange: node.scrollHeight - node.clientHeight,
          rootOverflowX: node.scrollWidth - node.clientWidth,
          outerScrollRange: document.documentElement.scrollHeight - document.documentElement.clientHeight,
          outerScrollTop: window.scrollY,
        };
      });
    }

    function withinBounds(metrics) {
      assert.ok(metrics.rootBottom <= metrics.noticeTop + 1, JSON.stringify(metrics));
      assert.ok(metrics.noticeBottom <= metrics.height + 1, JSON.stringify(metrics));
      assert.equal(metrics.noticeReceivesHit, true);
      assert.equal(metrics.rootOverflowX, 0);
      assert.equal(metrics.outerScrollRange, 0);
      assert.equal(metrics.outerScrollTop, 0);
    }

    await expect(notice).toHaveText('内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）');
    const start = await layout();
    assert.equal(start.width, viewport.width);
    assert.equal(start.height, viewport.height);
    if (deviceScaleFactor) assert.equal(start.dpr, 2);
    assert.ok(start.rootScrollRange > 0);
    withinBounds(start);

    const rootBox = await root.boundingBox();
    await page.mouse.move(rootBox.x + rootBox.width / 2, rootBox.y + rootBox.height / 2);
    await page.mouse.wheel(0, 600);
    await expect.poll(async () => (await layout()).rootScrollTop).toBeGreaterThan(0);
    await root.evaluate((node) => { node.scrollTop = node.scrollHeight; });

    const end = await layout();
    withinBounds(end);
    assert.ok(Math.abs(end.rootScrollRange - end.rootScrollTop) <= 1, JSON.stringify(end));
    const last = await shortcut.boundingBox();
    assert.ok(last.y >= 0 && end.rootBottom - (last.y + last.height) >= 31);
    await screenshot(page, `B06-byos-${label}-scrolled.png`);
    console.log(JSON.stringify({ evidence: 'byos-scroll', label, start, end }));
  }, { query: '?byos', viewport, deviceScaleFactor }));
}

test('F4 · 活跃但离线/受阻不伪称已停用且禁发，unknown 单独标待核不计入已启用', () => withPage(async (page) => {
  const enabledTab = page.getByRole('tab', { name: '已启用', exact: true });
  // 5 startable active + 2 active (offline/blocked) = 7 active; unknown is NOT counted in 已启用!
  await expect(enabledTab.locator('[aria-hidden="true"]')).toHaveText('7');
  await expect(page.locator('[data-f4-summary="true"]')).toContainText('可发起 5 · 运行态暂不可用 2 · 状态待核 1');

  const offlineCard = page.getByRole('article', { name: '离线活跃 Bot', exact: true });
  await expect(offlineCard).toHaveAttribute('data-lifecycle', 'active');
  await expect(offlineCard).toHaveAttribute('data-runtime', 'offline');
  await expect(offlineCard).toHaveAttribute('data-can-start', 'false');
  await expect(offlineCard).toContainText('已启用 · 离线暂不可用');
  await expect(offlineCard).not.toContainText('已停用');
  await expect(button(offlineCard, '与 离线活跃 Bot 新建对话')).toBeDisabled();
  await expect(offlineCard.getByLabel('离线活跃 Bot的更多操作')).toBeVisible();

  const blockedCard = page.getByRole('article', { name: '受阻活跃 Bot', exact: true });
  await expect(blockedCard).toHaveAttribute('data-lifecycle', 'active');
  await expect(blockedCard).toHaveAttribute('data-runtime', 'blocked');
  await expect(blockedCard).toHaveAttribute('data-can-start', 'false');
  await expect(blockedCard).toContainText('已启用 · 运行受阻');
  await expect(button(blockedCard, '与 受阻活跃 Bot 新建对话')).toBeDisabled();

  const unknownCard = page.getByRole('article', { name: '待核状态 Bot', exact: true });
  await expect(unknownCard).toHaveAttribute('data-lifecycle', 'unknown');
  await expect(unknownCard).toHaveAttribute('data-can-start', 'false');
  await expect(unknownCard).toContainText('状态待核');
  await expect(unknownCard.getByLabel('待核状态 Bot的更多操作')).toHaveCount(0);
  await expect(button(unknownCard, '与 待核状态 Bot 新建对话')).toHaveCount(0);

  // Disabled tab ONLY contains paused/deactivated bots (historical archive), NEVER active+offline/blocked/unknown.
  await tab(page, '已停用').click();
  await expect(page.getByRole('article')).toHaveCount(1);
  await expect(card(page, '历史留档')).toBeVisible();
}, { query: '?f4' }));
