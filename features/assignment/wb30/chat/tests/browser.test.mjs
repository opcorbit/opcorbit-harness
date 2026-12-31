import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('tsx/package.json'))('esbuild');
const screenshots = process.env.CHAT_EVIDENCE_DIR;
const testOrigin = 'https://wb1230.test';
const unauthorized = [];
let browser;
let outputs;
const testRoot = fileURLToPath(new URL('.', import.meta.url));

before(async () => {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  ({ outputFiles: outputs } = await build({
    entryPoints: [join(testRoot, 'fixture.tsx')], outfile: 'fixture.js',
    jsx: 'automatic', bundle: true, write: false,
    loader: { '.module.css': 'local-css' },
    define: { 'process.env.NODE_ENV': '"production"' },
  }));
  browser = await chromium.launch({ executablePath: process.env.CHAT_CHROMIUM_BINARY });
  console.log("Chromium", browser.version());
});

after(async () => {
  await browser?.close();
  assert.deepEqual(unauthorized, [], 'All browser requests must be fulfilled offline');
});

async function open(t, query = '', options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', ...options,
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== testOrigin || !['/', '/fixture.js', '/fixture.css'].includes(url.pathname)) {
      unauthorized.push(url.href);
      await route.abort();
      return;
    }
    const asset = outputs.find((file) => file.path.endsWith(url.pathname));
    if (asset && url.pathname !== '/') {
      await route.fulfill({ body: asset.text, contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' });
      return;
    }
    await route.fulfill({
      contentType: 'text/html;charset=utf-8',
      body: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><title>WB1230 CHAT 合成验收</title></head><body><div id="fixture"></div><script defer src="/fixture.js"></script></body></html>',
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], 'No browser exception');
  });
  await page.goto(`${testOrigin}/${query}`);
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible();
  return page;
}

function box(page) { return page.getByRole('textbox', { name: '消息' }); }
function send(page) { return page.getByRole('button', { name: '发送', exact: true }); }
function sidebar(page) { return page.getByRole('complementary', { name: '合成详情' }); }
function tree(page) { return page.getByRole('complementary', { name: '合成会话树' }); }
function recorded(page, kind) {
  return page.evaluate((type) => window.chatFixture.events.filter((event) => event.kind === type).map((event) => event.data), kind);
}
function fromStorage(page, key) {
  return page.evaluate((name) => JSON.parse(localStorage.getItem(name) ?? '[]'), key);
}
async function finish(page, result) {
  await expect.poll(() => recorded(page, 'submit')).not.toHaveLength(0);
  await page.evaluate((outcome) => window.chatFixture.finish(outcome), result);
}
async function screenshot(page, name) {
  if (screenshots) await page.screenshot({ path: join(screenshots, name), animations: 'disabled' });
}

test('C01 desktop: empty layout, suggestions only fill, Bot/space drafts and files remain isolated', async (t) => {
  const page = await open(t);
  const welcome = page.getByRole('heading', { name: '想和研究员一起查清什么？', exact: true });
  await expect(welcome).toBeVisible();
  await expect(page.getByRole('heading', { name: '新建对话' })).toBeVisible();
  await expect(page.getByText('个人空间', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: '模型 自动 · 团队 API' })).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await expect(page.getByRole('article')).toHaveCount(0);
  const header = await page.getByRole('region', { name: '对话工作区' }).locator('header').boundingBox();
  const form = await page.getByRole('form', { name: '消息输入' }).boundingBox();
  assert.equal(header.x, 304);
  assert.equal(header.height, 56);
  assert.equal(form.width, 876);
  assert.equal(form.x, 434);
  console.log('C01 geometry', JSON.stringify({ header, form, welcome: await welcome.boundingBox() }));
  await screenshot(page, 'C01-desktop-light.png');

  await page.getByRole('button', { name: '核查一份资料' }).click();
  await expect(box(page)).toHaveValue('请核查这份资料，并说明需要补齐的依据。');
  await expect(box(page)).toBeFocused();
  await box(page).fill('研究员独立草稿');
  await page.locator('input[type=file]').setInputFiles({
    name: '合成资料.csv', mimeType: 'text/csv', buffer: Buffer.from('id,example\n1,true\n'),
  });
  await page.getByRole('button', { name: '编辑 合成资料.csv 的选区' }).click();
  await sidebar(page).getByRole('button', { name: '确认' }).click();
  await expect(page.getByText('合成资料.csv · 第 3–5 行')).toBeVisible();
  await page.getByRole('button', { name: '选择收件人' }).click();
  await sidebar(page).getByRole('button', { name: '工程师 Bot' }).click();
  await expect(box(page)).toHaveValue('');
  await expect(page.getByText('合成资料.csv · 第 3–5 行')).toHaveCount(0);
  await box(page).fill('工程师独立草稿');
  await tree(page).getByRole('button', { name: '研究员' }).click();
  await expect(box(page)).toHaveValue('研究员独立草稿');
  await expect(page.getByText('合成资料.csv · 第 3–5 行')).toBeVisible();
  await page.getByRole('button', { name: '空间 个人空间' }).click();
  await sidebar(page).getByRole('button', { name: '试用项目' }).click();
  await expect(box(page)).toHaveValue('');
  await expect(page.getByText('合成资料.csv · 第 3–5 行')).toHaveCount(0);
  await page.getByRole('button', { name: '空间 试用项目' }).click();
  await sidebar(page).getByRole('button', { name: '个人空间' }).click();
  await expect(box(page)).toHaveValue('研究员独立草稿');
  await expect(page.getByText('合成资料.csv · 第 3–5 行')).toBeVisible();
  assert.deepEqual(await recorded(page, 'submit'), []);
  assert.deepEqual(await fromStorage(page, 'fixture-messages'), []);
  await send(page).click();
  await finish(page, 'cancelled');
  await expect(page.getByText('已取消，草稿已保留。')).toBeVisible();
  const [request] = await recorded(page, 'submit');
  assert.deepEqual(request.attachments[0].selection, { label: '第 3–5 行', startLine: 3, endLine: 5 });
  await expect(box(page)).toHaveValue('研究员独立草稿');
  assert.deepEqual(await fromStorage(page, 'fixture-messages'), []);
});

test('C01 keyboard and navigation: IME, Shift+Enter, rapid repeat and original readback after leaving', async (t) => {
  const page = await open(t);
  await box(page).fill('中文草稿');
  await box(page).dispatchEvent('compositionstart', { data: '中文' });
  await box(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
  await box(page).dispatchEvent('compositionend', { data: '中文草稿' });
  await box(page).dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await box(page).dispatchEvent('keydown', { key: 'Enter', repeat: true });
  assert.deepEqual(await recorded(page, 'submit'), []);
  await box(page).press('End');
  await box(page).press('Shift+Enter');
  await box(page).press('End');
  await page.keyboard.insertText('续行');
  await expect(box(page)).toHaveValue('中文草稿\n续行');
  await box(page).evaluate((field) => {
    for (let index = 0; index < 3; index++) {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
  });
  await expect(page.getByRole('button', { name: '发送中' })).toBeDisabled();
  await expect(tree(page).getByRole('button', { name: /合成最近对话/ })).toHaveCount(0);
  assert.equal((await recorded(page, 'submit')).length, 1);
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.getByRole('form', { name: '消息输入' })).toHaveCount(1);
  await box(page).fill('首页自己的草稿');
  await page.getByRole('button', { name: '返回对话' }).click();
  await expect(box(page)).toHaveValue('中文草稿\n续行');
  await expect(page.getByRole('button', { name: '发送中' })).toBeDisabled();
  await box(page).fill('发送期间补的新草稿');
  await tree(page).getByRole('button', { name: '工程师' }).click();
  await box(page).fill('切换后的草稿');
  await finish(page, 'confirmed');
  await expect(tree(page).getByRole('button', { name: '合成最近对话 · 研究员' })).toBeVisible();
  await expect(box(page)).toHaveValue('切换后的草稿');
  await expect(page.getByText(/合成回复/)).toHaveCount(0);
  await tree(page).getByRole('button', { name: '研究员', exact: true }).click();
  await expect(box(page)).toHaveValue('发送期间补的新草稿');
  await tree(page).getByRole('button', { name: '合成最近对话 · 研究员' }).click();
  await expect(page.getByText('合成回复 · 中文草稿 续行', { exact: true })).toBeVisible();
  const saved = await fromStorage(page, 'fixture-messages');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].request.text, '中文草稿\n续行');
  assert.equal(saved[0].source.botId, 'research');
  assert.ok(saved[0].source.conversationId && saved[0].source.messageId);
  console.log('C01 synthetic readback', JSON.stringify(saved.map(({ source }) => source)));
});

test('C01 rejected and ambiguous sends retain drafts, mismatch blocks until checked, then retry', async (t) => {
  const page = await open(t);
  await box(page).fill('发送失败路径');
  await send(page).click();
  await finish(page, 'rejected');
  await expect(page.getByText('请求被拒绝，草稿已保留。')).toBeVisible();
  await expect(box(page)).toHaveValue('发送失败路径');
  await send(page).click();
  await finish(page, 'mismatch');
  await expect(page.getByText('发送结果待核实。原草稿已保留，请先检查原对话记录。')).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await box(page).press('Enter');
  assert.equal((await recorded(page, 'submit')).length, 2);
  assert.deepEqual(await fromStorage(page, 'fixture-messages'), []);
  await page.getByRole('button', { name: '检查对话记录' }).click();
  await expect(page.getByText('原对话中未找到这条消息，可以重试。')).toBeVisible();
  await send(page).click();
  await finish(page, 'confirmed');
  await expect(box(page)).toHaveValue('');
  assert.equal((await fromStorage(page, 'fixture-messages')).length, 1);
});

test('C02 desktop: message layout, attachment/citation/turn targets with original IDs, quote and continuation', async (t) => {
  const page = await open(t, '?scene=case');
  const assistants = page.getByRole('article', { name: '研究员' });
  const users = page.getByRole('article', { name: /用户消息/ });
  await expect(assistants).toHaveCount(2);
  await expect(users).toHaveCount(2);
  await expect(users.first()).toHaveAccessibleName('首轮用户消息');
  await expect(users.last()).toHaveAccessibleName('第 2 轮用户消息');
  await expect(assistants.first()).toHaveAccessibleName('研究员首轮回复');
  await expect(assistants.last()).toHaveAccessibleName('研究员第 2 轮回复');
  await expect(page.getByText('首批试用建议', { exact: true })).toBeVisible();
  const firstAssistant = await assistants.first().boundingBox();
  const firstUserText = await users.first().getByText(/根据这两份表/).boundingBox();
  const card = await page.getByText('首批试用建议', { exact: true }).boundingBox();
  assert.equal(firstAssistant.x, 434);
  assert.ok(firstUserText.x > firstAssistant.x);
  assert.ok(card.x > firstAssistant.x);
  console.log('C02 geometry', JSON.stringify({ firstAssistant, firstUserText, card }));
  await screenshot(page, 'C02-desktop-light.png');

  await users.first().getByRole('button', { name: '试用报名表.xlsx' }).click();
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  const cite = assistants.first().getByRole('button', { name: '依据 1 · 试用报名表' });
  await cite.click();
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  await expect(cite).toBeFocused();
  await assistants.first().getByRole('button', { name: '2 处依据' }).click();
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  await assistants.last().getByRole('button', { name: '本轮详情' }).click();
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  const [file, cited, sources, turn] = await recorded(page, 'detail');
  assert.deepEqual(
    [file, cited, sources, turn].map((target) => [target.kind, target.source.conversationId, target.source.messageId, target.source.turnId, target.source.runId]),
    [
      ['attachment', 'trial', 'm1', 't1', 'run-t1'], ['citation', 'trial', 'm2', 't1', 'run-t1'],
      ['sources', 'trial', 'm2', 't1', 'run-t1'], ['turn', 'trial', 'm4', 't2', 'run-t2'],
    ],
  );
  assert.deepEqual(cited.citation.selection, { label: '第 3–9 行', startLine: 3, endLine: 9 });
  assert.equal(cited.citation.attachmentId, 'signup');
  await assistants.first().getByRole('button', { name: '引用到输入框' }).click();
  await expect(page.getByRole('list', { name: '草稿引用和附件' })).toBeVisible();
  await expect(box(page)).toBeFocused();
  await expect(send(page)).toBeDisabled();
  assert.deepEqual(await recorded(page, 'submit'), []);
  await box(page).fill('继续追问这一条');
  await send(page).click();
  await finish(page, 'confirmed');
  await expect(page.getByText('合成回复 · 继续追问这一条')).toBeVisible();
  const [posted] = await fromStorage(page, 'fixture-messages');
  assert.equal(posted.request.quotes[0].source.messageId, 'm2');
  assert.equal(posted.source.conversationId, 'trial');
});

test('C02 personal bookmark and project results: preview, explicit visibility, cancellation, failure and readback after reload', async (t) => {
  const page = await open(t, '?scene=case');
  const cardMessage = page.getByRole('article', { name: '研究员' }).last();
  await cardMessage.getByRole('button', { name: '个人收藏', exact: true }).click();
  await expect(cardMessage.getByRole('button', { name: '取消个人收藏' })).toHaveAttribute('aria-pressed', 'true');
  assert.deepEqual(await fromStorage(page, 'fixture-bookmarks'), ['m4']);
  assert.deepEqual(await fromStorage(page, 'fixture-artifacts'), []);
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(sidebar(page).getByRole('heading', { name: '预览成果' })).toBeVisible();
  const [preview] = await recorded(page, 'detail');
  assert.equal(preview.result.source.messageId, 'm4');
  assert.equal(preview.result.revision, 'v1');
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  assert.deepEqual(await recorded(page, 'submit'), []);
  await page.getByRole('button', { name: '收为成果', exact: true }).click();
  const save = page.getByRole('form', { name: '收为项目成果' });
  const confirm = save.getByRole('button', { name: '确认收为成果' });
  await expect(confirm).toBeDisabled();
  await expect(save.getByRole('combobox', { name: '项目', exact: true })).toHaveValue('');
  await expect(save.getByRole('combobox', { name: '可见范围', exact: true })).toHaveValue('');
  await save.getByRole('button', { name: '取消' }).click();
  await expect(save).toHaveCount(0);
  assert.deepEqual(await recorded(page, 'save'), []);
  await page.getByRole('button', { name: '收为成果', exact: true }).click();
  await save.getByRole('combobox', { name: '项目', exact: true }).selectOption('proj-another');
  await expect(confirm).toBeDisabled();
  await save.getByRole('combobox', { name: '可见范围', exact: true }).selectOption('members');
  await confirm.click();
  await expect(save.getByRole('status')).toHaveText('合成宿主拒绝了此项目，请修改后重试。');
  assert.deepEqual(await fromStorage(page, 'fixture-artifacts'), []);
  await save.getByRole('combobox', { name: '项目', exact: true }).selectOption('proj-trial');
  await screenshot(page, 'C02-project-confirmation.png');
  await confirm.click();
  await expect(page.getByText('已收为成果 · 试用项目')).toBeVisible();
  const artifacts = await fromStorage(page, 'fixture-artifacts');
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].projectId, 'proj-trial');
  assert.equal(artifacts[0].visibilityId, 'members');
  assert.deepEqual(artifacts[0].result, {
    source: { botId: 'research', conversationId: 'trial', messageId: 'm4', turnId: 't2', runId: 'run-t2' },
    resultId: 'result-trial', revision: 'v1',
  });
  console.log('C02 synthetic result readback', JSON.stringify(artifacts));
  await page.reload();
  await expect(page.getByText('已收为成果 · 试用项目')).toBeVisible();
  await cardMessage.getByRole('button', { name: '取消个人收藏' }).click();
  await expect(cardMessage.getByRole('button', { name: '个人收藏', exact: true })).toHaveAttribute('aria-pressed', 'false');
  assert.deepEqual(await fromStorage(page, 'fixture-artifacts'), artifacts);
});

test('C02 branch and version preserve original IDs, ignore foreign messages and deduplicate', async (t) => {
  const page = await open(t, '?scene=case&versions');
  await expect(page.getByRole('article')).toHaveCount(4);
  await expect(page.getByText('异 Bot 消息禁止显示')).toHaveCount(0);
  const version = page.getByRole('combobox', { name: '成果版本 首批试用建议' });
  await version.selectOption('v2');
  await expect(page.getByText('草稿 v2 · 1 页')).toBeVisible();
  const [versionEvent] = await recorded(page, 'version');
  assert.equal(versionEvent.origin.source.messageId, 'm4');
  assert.equal(versionEvent.origin.revision, 'v1');
  assert.equal(versionEvent.version, 'v2');
  const article = page.getByRole('article', { name: '研究员' }).first();
  const summary = article.getByLabel('更多消息操作');
  await summary.focus();
  await summary.press('Enter');
  await article.getByRole('button', { name: '从这里创建分支' }).press('Escape');
  await expect(summary).toBeFocused();
  await expect(article.getByRole('button', { name: '从这里创建分支' })).toBeHidden();
  await summary.press('Enter');
  await article.getByRole('button', { name: '从这里创建分支' }).click();
  await sidebar(page).getByRole('button', { name: '确认' }).click();
  await page.getByRole('combobox', { name: '对话分支' }).selectOption('branch');
  await expect(page.getByText('由原消息创建的合成分支。')).toBeVisible();
  const [branch] = await recorded(page, 'branch');
  assert.equal(branch.conversationId, 'trial');
  assert.equal(branch.messageId, 'm2');
  const [switchBranch] = await recorded(page, 'switch-branch');
  assert.equal(switchBranch.branch.conversationId, 'branch-trial');
  await page.getByRole('combobox', { name: '对话分支' }).selectOption('main');
  await expect(page.getByText('草稿 v2 · 1 页')).toBeVisible();
  assert.deepEqual(await recorded(page, 'submit'), []);
});

test('C01/C02 unavailable attachments, readonly notice, and light/dark at 320/390 with no overflow', async (t) => {
  const limited = await open(t, '?limited');
  await expect(limited.getByRole('button', { name: '添加附件' })).toBeDisabled();
  await expect(limited.getByText('部分接入 · 当前通道不支持传输附件。')).toBeVisible();
  await box(limited).fill('仅发送文字');
  await limited.locator('input[type=file]').setInputFiles({ name: 'blocked.csv', mimeType: 'text/csv', buffer: Buffer.from('blocked') });
  await expect(limited.getByText('blocked.csv')).toHaveCount(0);
  await send(limited).click();
  await finish(limited, 'confirmed');
  const [request] = await recorded(limited, 'submit');
  assert.deepEqual(request.attachments, []);

  const readOnly = await open(t, '?scene=case&readonly&byos');
  await expect(readOnly.getByTestId('byos-boundary-notice-text')).toHaveText(/内部自用模式/);
  await expect(readOnly.getByText('复核人权限 · 只读')).toBeVisible();
  await expect(box(readOnly)).not.toBeEditable();
  await expect(readOnly.getByRole('button', { name: '收为成果' })).toHaveCount(0);
  await expect(send(readOnly)).toBeDisabled();
  assert.deepEqual(await recorded(readOnly, 'submit'), []);

  for (const width of [320, 390]) {
    const page = await open(t, width === 320 ? '' : '?scene=case&dark', {
      viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
      colorScheme: width === 320 ? 'light' : 'dark',
    });
    await expect(send(page)).toBeInViewport();
    const title = page.getByRole('heading', { level: 1 });
    assert.equal(await title.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
    await expect(page.getByText('个人空间', { exact: true }).first()).toBeVisible();
    const dimensions = await page.evaluate(() => {
      const workspace = document.querySelector('section[aria-label="对话工作区"]');
      const composer = document.querySelector('form[aria-label="消息输入"]');
      return [document.documentElement.scrollWidth, innerWidth, workspace.scrollWidth, composer.scrollWidth, composer.clientWidth,
        getComputedStyle(workspace).colorScheme];
    });
    assert.deepEqual(dimensions.slice(0, 3), [width, width, width]);
    assert.equal(dimensions[3], dimensions[4]);
    assert.equal(dimensions[5], width === 320 ? 'light' : 'dark');
    await screenshot(page, width === 320 ? 'C01-mobile-320-light.png' : 'C02-mobile-390-dark.png');
    if (width === 390) {
      const result = page.getByRole('button', { name: '预览', exact: true });
      await result.scrollIntoViewIfNeeded();
      await expect(result).toBeInViewport();
      await expect(send(page)).toBeInViewport();
      await screenshot(page, 'C02-mobile-390-dark-result.png');
    }
  }
});

test('C01/C02 scoped history: loading, failed, empty and stale results remain distinct', async (t) => {
  for (const [mode, status] of [
    ['loading', '正在读取对话…'],
    ['failed', '合成宿主无法读取原对话。'],
    ['empty', '此对话暂无消息。'],
    ['wrong', '当前对话不可读取。'],
  ]) {
    const page = await open(t, `?scene=case&threadState=${mode}`);
    await expect(page.getByRole('status')).toHaveText(status);
    await expect(page.getByRole('article')).toHaveCount(0);
    if (mode === 'failed' || mode === 'wrong') {
      await page.getByRole('button', { name: '重新读取' }).click();
      const [origin] = await recorded(page, 'retry-read');
      assert.equal(origin.conversationId, 'trial');
    }
    assert.deepEqual(await recorded(page, 'submit'), []);
  }
});

function contrastRatio(first, second) {
  function luminance(color) {
    const rgb = color.match(/[\d.]+/g).slice(0, 3).map((channel) => Number(channel) / 255);
    const [red, green, blue] = rgb.map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }
  const colors = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (colors[0] + 0.05) / (colors[1] + 0.05);
}

test('V-P1-01 host global p color cannot override light or dark message body contrast', async (t) => {
  for (const theme of ['light', 'dark']) {
    const dark = theme === 'dark';
    const page = await open(t, `?scene=case&branchApi=none${dark ? '&dark' : ''}`);
    await page.addStyleTag({ content: `:root { --sub: ${dark ? '#3b455e' : '#b9bfcd'}; } p { color: var(--sub); }` });
    const samples = await page.evaluate(() => {
      const probe = document.createElement('p');
      document.body.append(probe);
      const hostColor = getComputedStyle(probe).color;
      probe.remove();
      const paragraphs = [...document.querySelectorAll('article[data-role] p')].map((p) => {
        let surface = p;
        while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') {
          surface = surface.parentElement;
        }
        return {
          role: p.closest('article').dataset.role,
          foreground: getComputedStyle(p).color,
          parentColor: getComputedStyle(p.parentElement).color,
          background: getComputedStyle(surface).backgroundColor,
        };
      });
      return { hostColor, paragraphs };
    });
    assert.equal(samples.paragraphs.length, 7);
    for (const role of ['user', 'assistant']) {
      const paragraphs = samples.paragraphs.filter((paragraph) => paragraph.role === role);
      assert.ok(paragraphs.length > 0);
      const hostMinimum = Math.min(...paragraphs.map(({ background }) => contrastRatio(samples.hostColor, background)));
      const minimum = Math.min(...paragraphs.map(({ foreground, background }) => contrastRatio(foreground, background)));
      assert.ok(hostMinimum < 3, `${theme}/${role} negative control must fail contrast`);
      assert.ok(minimum >= 7, `${theme}/${role} contrast was ${minimum.toFixed(2)}:1`);
      for (const { foreground, parentColor } of paragraphs) assert.equal(foreground, parentColor);
      console.log(`V-P1-01 ${theme}/${role}: ${minimum.toFixed(2)}:1 (host p rule alone ${hostMinimum.toFixed(2)}:1)`);
    }
    if (dark) await screenshot(page, 'V-P1-01-dark-host-paragraph.png');
  }
});

test('E-P1-03 context button has the exact accessible name 上下文 and keeps its keyboard action', async (t) => {
  const page = await open(t, '?scene=case');
  const composer = page.getByRole('form', { name: '消息输入' });
  const context = composer.getByRole('button', { name: '上下文', exact: true });
  await expect(context).toHaveAccessibleName('上下文');
  await expect(context).toHaveAttribute('title', '本轮上下文');
  await expect(composer.getByRole('button', { name: '本轮上下文', exact: true })).toHaveCount(0);
  await context.focus();
  await context.press('Enter');
  await expect(sidebar(page).getByRole('heading', { name: '本轮上下文' })).toBeVisible();
  const [event] = await recorded(page, 'context');
  assert.equal(event.origin.conversationId, 'trial');
  await sidebar(page).getByRole('button', { name: '关闭详情' }).click();
  await expect(context).toBeFocused();
});

async function composerLayout(page) {
  return page.getByRole('form', { name: '消息输入' }).evaluate((form) => {
    const recipient = form.querySelector('button[aria-label^="收件人 "]');
    const label = recipient.querySelector('span:last-of-type');
    const add = form.querySelector('button[aria-label="添加附件"]');
    const send = form.querySelector('button[type="submit"]');
    const context = form.querySelector('button[title="本轮上下文"] span');
    const toolbar = add.parentElement.parentElement;
    const rowCenters = [add, recipient, send].map((button) => {
      const box = button.getBoundingClientRect();
      return Math.round(box.top + box.height / 2);
    });
    return {
      hostWidth: document.querySelector('main').getBoundingClientRect().width,
      composerWidth: form.getBoundingClientRect().width,
      formOverflows: form.scrollWidth > form.clientWidth,
      toolbarOverflows: toolbar.scrollWidth > toolbar.clientWidth,
      contextTruncated: context.scrollWidth > context.clientWidth,
      flexWrap: getComputedStyle(toolbar).flexWrap,
      recipient: {
        maxWidth: getComputedStyle(recipient).maxWidth, width: recipient.getBoundingClientRect().width,
        overflow: getComputedStyle(recipient).overflow, textOverflow: getComputedStyle(label).textOverflow,
        whiteSpace: getComputedStyle(recipient).whiteSpace, truncated: label.scrollWidth > label.clientWidth,
      },
      rowCenters,
    };
  });
}

test('V-P2-02 408px dock keeps the desktop toolbar on one row and narrow layouts wrap safely', async (t) => {
  const page = await open(t, '?scene=case&docked&longLabels');
  await page.getByRole('button', { name: '对话详情', exact: true }).click();
  assert.equal((await sidebar(page).boundingBox()).width, 408);
  const desktop = await composerLayout(page);
  assert.equal(desktop.hostWidth, 728);
  assert.equal(desktop.composerWidth, 688);
  assert.equal(desktop.flexWrap, 'nowrap');
  assert.equal(new Set(desktop.rowCenters).size, 1);
  assert.equal(desktop.formOverflows || desktop.toolbarOverflows, false);
  assert.equal(desktop.contextTruncated, false);
  assert.equal(desktop.recipient.maxWidth, '160px');
  assert.ok(desktop.recipient.width <= 160);
  assert.equal(desktop.recipient.truncated, true);
  assert.equal(desktop.recipient.overflow, 'hidden');
  assert.equal(desktop.recipient.textOverflow, 'ellipsis');
  assert.equal(desktop.recipient.whiteSpace, 'nowrap');
  console.log('V-P2-02 drawer geometry', JSON.stringify(desktop));
  await screenshot(page, 'V-P2-02-desktop-drawer-408.png');

  for (const width of [680, 679]) {
    await page.getByRole('main').evaluate((main, hostWidth) => {
      main.style.flex = `0 0 ${hostWidth}px`;
    }, width + 40);
    const boundary = await composerLayout(page);
    assert.equal(boundary.composerWidth, width);
    assert.equal(boundary.flexWrap, width === 680 ? 'nowrap' : 'wrap');
    assert.equal(boundary.formOverflows || boundary.toolbarOverflows, false);
  }

  for (const width of [320, 390]) {
    const narrowPage = await open(t, '?longLabels', { viewport: { width, height: 844 } });
    const narrow = await composerLayout(narrowPage);
    assert.equal(narrow.flexWrap, 'wrap');
    assert.ok(new Set(narrow.rowCenters).size > 1);
    assert.equal(narrow.formOverflows || narrow.toolbarOverflows, false);
    assert.equal(await narrowPage.evaluate(() => document.documentElement.scrollWidth), width);
    await expect(send(narrowPage)).toBeInViewport();
  }
});

test('DEF-003 optional assistant actions send exact message IDs and preserve source callbacks', async (t) => {
  const page = await open(t, '?scene=case&branchApi=id');
  const assistant = page.getByRole('article', { name: '研究员' }).first();
  await assistant.getByRole('button', { name: '追问依据', exact: true }).click();
  await expect(box(page)).toHaveValue('请解释 m2 的依据。');
  await assistant.getByRole('button', { name: '从此处分支', exact: true }).click();
  assert.deepEqual(await recorded(page, 'ask-evidence'), ['m2']);
  assert.deepEqual(await recorded(page, 'inline-branch'), ['m2']);
  assert.deepEqual(await recorded(page, 'submit'), []);
  await expect(page.getByRole('article', { name: /用户消息/ }).getByRole('button', { name: '追问依据' })).toHaveCount(0);
  await expect(page.getByRole('article', { name: /用户消息/ }).getByRole('button', { name: '从此处分支' })).toHaveCount(0);

  for (const query of ['?scene=case&branchApi=none', '?scene=case&readonly&branchApi=id']) {
    const noActions = await open(t, query);
    await expect(noActions.getByRole('button', { name: '追问依据', exact: true })).toHaveCount(0);
    await expect(noActions.getByRole('button', { name: '从此处分支', exact: true })).toHaveCount(0);
  }

  const legacy = await open(t, '?scene=case&branchApi=source');
  await legacy.getByRole('article', { name: '研究员' }).first().getByRole('button', { name: '从此处分支' }).click();
  assert.deepEqual(await recorded(legacy, 'source-branch'), [{
    botId: 'research', conversationId: 'trial', messageId: 'm2', turnId: 't1', runId: 'run-t1',
  }]);
});

test('V-P2-08 mixed Chinese and English Bot title respects both name boundaries', async (t) => {
  for (const [label, title] of [
    ['Analyst 研究员', '想和 Analyst 研究员一起查清什么？'],
    ['研究员 X2', '想和研究员 X2 一起查清什么？'],
    ['Bot-1', '想和 Bot-1 一起查清什么？'],
  ]) {
    const page = await open(t, `?botLabel=${encodeURIComponent(label)}`);
    const heading = page.getByRole('heading', { name: title, exact: true });
    await expect(heading).toBeVisible();
    assert.equal(await heading.textContent(), title);
    if (label === 'Analyst 研究员') await screenshot(page, 'V2-P2-03-mixed-title.png');
  }
});

test('V2-P2-03 C01 adds ASCII spacing for Researcher and removes it on switching to 研究员', async (t) => {
  const page = await open(t, '?botLabel=Researcher');
  const english = '想和 Researcher 一起查清什么？';
  const englishHeading = page.getByRole('heading', { name: english, exact: true });
  await expect(englishHeading).toBeVisible();
  assert.equal(await englishHeading.textContent(), english);
  await screenshot(page, 'V2-P2-03-english-title.png');

  await tree(page).getByRole('button', { name: '研究员', exact: true }).click();
  const chinese = '想和研究员一起查清什么？';
  const chineseHeading = page.getByRole('heading', { name: chinese, exact: true });
  await expect(chineseHeading).toBeVisible();
  assert.equal(await chineseHeading.textContent(), chinese);
  await screenshot(page, 'V2-P2-03-chinese-title.png');
});

test('V2-P2-02 C01 and C02 render publisher megaphones with the exact light and dark pink colors', async (t) => {
  for (const [theme, foreground, background] of [
    ['light', 'rgb(175, 65, 107)', 'rgb(249, 229, 238)'],
    ['dark', 'rgb(237, 179, 203)', 'rgb(66, 48, 61)'],
  ]) {
    for (const [scene, count] of [['new', 3], ['case', 4]]) {
      const page = await open(t, `?publisher&scene=${scene}${theme === 'dark' ? '&dark' : ''}`);
      const workspace = page.getByRole('region', { name: '对话工作区' });
      const badges = workspace.locator('[data-tone="pink"]');
      await expect(badges).toHaveCount(count);
      await expect(badges.locator('svg.lucide-megaphone')).toHaveCount(count);
      assert.deepEqual(await badges.evaluateAll((elements) => elements.map((element) => {
        const style = getComputedStyle(element);
        return [style.color, style.backgroundColor, element.getAttribute('aria-hidden')];
      })), Array.from({ length: count }, () => [foreground, background, 'true']));
      const acceptanceId = scene === 'new' ? 'C01' : 'C02';
      console.log(`V2-P2-02 ${acceptanceId}/${theme}: ${count} megaphones, ${foreground} on ${background}`);
      if ((scene === 'new' && theme === 'light') || (scene === 'case' && theme === 'dark')) {
        await screenshot(page, `V2-P2-02-${acceptanceId}-${theme}-publisher.png`);
      }
    }
  }
});

test('F1 browser closure: unconfirmed lock binds operationId, stays locked on pending/unknown, clears only matching revision on committed', async (t) => {
  const page = await open(t, '?scene=case&manualReconcile');
  await box(page).fill('既有线程待核消息 r1');
  await send(page).click();
  await finish(page, 'unconfirmed');
  await expect(send(page)).toBeDisabled();

  await page.getByRole('button', { name: '检查对话记录' }).click();
  const [reconcileEvent] = await recorded(page, 'reconcile');
  assert.ok(reconcileEvent.context?.operationId);
  const opId = reconcileEvent.context.operationId;

  // pending & unknown MUST keep composer locked
  await page.evaluate((operationId) => window.chatFixture.resolveUnconfirmed({ operationId, state: 'pending' }), opId);
  await expect(send(page)).toBeDisabled();
  await page.evaluate((operationId) => window.chatFixture.resolveUnconfirmed({ operationId, state: 'unknown' }), opId);
  await expect(send(page)).toBeDisabled();

  // committed with matching operationId clears matching old draft r1 and unlocks
  await page.evaluate((operationId) => window.chatFixture.resolveUnconfirmed({
    operationId, state: 'committed', resourceId: 'msg-committed-1', revision: 'rev-2',
  }), opId);
  await expect(box(page)).toHaveValue('');

  // Editing while locked: committed for old revision MUST NOT wipe newer text and unlocks new text for send
  await box(page).fill('第二条待核旧稿');
  await send(page).click();
  await finish(page, 'unconfirmed');
  await expect(send(page)).toBeDisabled();
  const submits = await recorded(page, 'submit');
  const secondOpId = submits[1].operationId;
  await box(page).fill('等待期间新写草稿');
  await expect(send(page)).toBeDisabled();
  await page.evaluate((operationId) => window.chatFixture.resolveUnconfirmed({
    operationId, state: 'committed', resourceId: 'msg-committed-2', revision: 'rev-3',
  }), secondOpId);
  await expect(box(page)).toHaveValue('等待期间新写草稿');
  await expect(send(page)).toBeEnabled();
});

test('F5 browser closure: clicking quick suggestion with non-empty draft offers non-destructive append or explicit replace and cancel keeps 100% intact', async (t) => {
  const page = await open(t);
  await box(page).fill('我辛苦写的未发送草稿');
  await tree(page).getByRole('button', { name: '工程师' }).click();
  await tree(page).getByRole('button', { name: '研究员' }).click();
  await expect(box(page)).toHaveValue('我辛苦写的未发送草稿');

  await page.getByRole('button', { name: '核查一份资料' }).click();
  const guard = page.getByTestId('suggestion-draft-guard');
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: '取消' }).click();
  await expect(guard).toHaveCount(0);
  await expect(box(page)).toHaveValue('我辛苦写的未发送草稿');
  assert.deepEqual(await recorded(page, 'submit'), []);

  // Append non-destructively
  await page.getByRole('button', { name: '核查一份资料' }).click();
  await page.getByTestId('suggestion-draft-guard').getByRole('button', { name: '追加到草稿末尾' }).click();
  await expect(box(page)).toHaveValue('我辛苦写的未发送草稿\n请核查这份资料，并说明需要补齐的依据。');
  assert.deepEqual(await recorded(page, 'submit'), []);

  // Explicit confirm replace
  await page.getByRole('button', { name: '对比两种方案' }).click();
  await page.getByTestId('suggestion-draft-guard').getByRole('button', { name: '替换当前草稿' }).click();
  await expect(box(page)).toHaveValue('请比较这两种方案的适用条件和主要风险。');
  assert.deepEqual(await recorded(page, 'submit'), []);
});

test('F6 browser closure: offline-stub honestly displays 离线模拟 separately from configured gemini-4-neon', async (t) => {
  const page = await open(t, '?offline');
  const workspaceChannel = page.getByTestId('workspace-execution-channel');
  const composerChannel = page.getByTestId('composer-execution-channel');
  await expect(workspaceChannel).toBeVisible();
  await expect(workspaceChannel).toHaveAttribute('data-actual-channel', 'offline-stub');
  await expect(workspaceChannel).toHaveAttribute('data-configured-model', 'gemini-4-neon');
  await expect(workspaceChannel).toContainText('离线模拟');
  await expect(workspaceChannel).toContainText('配置模型：gemini-4-neon');

  await expect(composerChannel).toBeVisible();
  await expect(composerChannel).toHaveAttribute('data-actual-channel', 'offline-stub');
  await expect(composerChannel).toContainText('离线模拟');
  await expect(composerChannel).toContainText('未调用真实模型');

  const modelButton = page.getByRole('button', { name: /配置模型 gemini-4-neon，实际通道：离线模拟/ });
  await expect(modelButton).toBeVisible();
  await expect(modelButton).toHaveText('离线模拟');
});
