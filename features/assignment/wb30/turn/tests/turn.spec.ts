import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { attachmentRows, context, plan, run, turn } from './data';
import {
  mapCockpitRunRef,
  mapCockpitTurnRef,
  matchesExplicitTurnTarget,
  resolveLinkedTurnTarget,
} from '..';

const bundlePath = process.env.TURN_TEST_BUNDLE;
if (!bundlePath) throw new Error('Set TURN_TEST_BUNDLE before running browser verification.');
const script = readFileSync(join(bundlePath, 'fixture.js'), 'utf8');
const css = readFileSync(join(bundlePath, 'fixture.css'), 'utf8');

async function view(page: Page, button: string) {
  await page.getByRole('button', { name: button, exact: true }).click();
}

const state = (page: Page) => page.evaluate(() => window.fixtureState());

async function captureAudit(page: Page, testInfo: TestInfo, id: string) {
  const path = testInfo.outputPath(`${id}-audit.json`);
  writeFileSync(path, JSON.stringify(await state(page), null, 2) + '\n');
  await testInfo.attach(`${id} 合成宿主回读`, { path, contentType: 'application/json' });
}

const traffic = new WeakMap<Page, { fetches: string[]; pageErrors: string[] }>();

test.beforeEach(async ({ page, context: browserContext }) => {
  const fetches: string[] = [];
  const pageErrors: string[] = [];
  traffic.set(page, { fetches, pageErrors });
  await browserContext.route('**/*', async (route) => {
    fetches.push(route.request().url());
    await route.abort();
  });
  page.on('pageerror', (error) => { pageErrors.push(error.message); });
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: `
    body { margin: 0; font: 14px system-ui, sans-serif; color: #222632 }
    #root { display: flex; height: 100dvh; }
    main { flex: 1; min-width: 0; background: #f7f8fa; padding: 20px; }
    main > div, main > label { margin: 12px 0; display: block; }
    ${css}
  ` });
  await page.addScriptTag({ content: script });
});

test.afterEach(({ page }) => {
  expect(traffic.get(page), 'browser traffic and runtime errors').toEqual({ fetches: [], pageErrors: [] });
});

test('C03 定位精确选区，引用只留草稿，键盘页签与 Esc 回焦', async ({ page }, testInfo) => {
  await view(page, '原消息的 2 处依据');
  const evidenceTab = page.getByRole('tab', { name: '回答依据' });
  await expect(evidenceTab).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: /定位依据 1/ }).click();
  await expect(page.getByLabel('附件预览定位')).toHaveText('sheet-registration 2–21');
  await expect(page.getByRole('heading', { name: '本轮详情' })).toBeVisible();
  await view(page, '追问依据');
  await expect(page.getByLabel('本地引用草稿')).toHaveValue(turn.messageId);
  const snapshot = await state(page);
  const { label: _label, ...target } = attachmentRows;
  expect(snapshot.locations).toEqual([{ turn, evidenceId: 'evidence-registration', target }]);
  expect(snapshot.quotes).toEqual([{ turn, evidenceIds: ['evidence-registration', 'evidence-shifts'] }]);
  expect(snapshot.sends).toEqual([]);
  await evidenceTab.focus();
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: '模型与用量' })).toBeFocused();
  await expect(page.getByText('当前范围暂无匹配的记录。')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(evidenceTab).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '原消息的 2 处依据' })).toBeFocused();
  expect((await state(page)).closes).toBe(1);
  await captureAudit(page, testInfo, 'C03');
});

test('C03 缺文件不透出旧事实，异轮、加载及失败分别呈现', async ({ page }) => {
  await page.getByLabel('验收情况').selectOption('missing');
  await view(page, '原消息的 2 处依据');
  await expect(page.getByText('文件缺失 · 找不到附件')).toBeVisible();
  await expect(page.getByText('本次共有', { exact: false })).toHaveCount(0);
  await expect(page.getByText('研究员的建议', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /定位依据 1/ })).toHaveCount(0);
  await view(page, '追问依据');
  expect((await state(page)).quotes[0]?.evidenceIds).toEqual(['evidence-shifts']);
  await page.getByLabel('验收情况').selectOption('other-turn');
  await expect(page.getByRole('tabpanel', { name: '回答依据' }).getByText('当前范围暂无匹配的记录。')).toBeVisible();
  await expect(page.getByText('支持排班.xlsx', { exact: true })).toHaveCount(0);
  await page.getByLabel('验收情况').selectOption('loading');
  await expect(page.getByText('正在读取…')).toBeVisible();
  await page.getByLabel('验收情况').selectOption('error');
  await expect(page.getByRole('alert')).toHaveText('合成来源读取失败');
});

test('C04 停止两击只提交一次，受理/异轮回执不冒充已停止，同一运行重开可读', async ({ page }, testInfo) => {
  await view(page, '查看进度');
  await expect(page.getByText('进行中 · 12 秒')).toBeVisible();
  const stop = page.getByRole('button', { name: '停止本轮' });
  await stop.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(page.getByRole('button', { name: '停止中' })).toBeDisabled();
  await view(page, '模拟停止受理');
  expect((await state(page)).stops.map(({ runId }) => runId)).toEqual([run.run.runId]);
  await page.getByRole('tab', { name: '模型与用量' }).click();
  await expect(page.getByText('停止中 · 12 秒')).toBeVisible();
  await expect(page.getByText('等待计量回执')).toBeVisible();
  await view(page, '模拟异轮回执');
  await expect(page.getByText('停止中 · 12 秒')).toBeVisible();
  await expect(page.getByText(/已停止/)).toHaveCount(0);
  await view(page, '模拟收到本轮回执');
  await expect(page.getByText('已停止 · 12 秒')).toBeVisible();
  await expect(page.getByText('synthetic-ledger-01')).toBeVisible();
  await expect(page.getByText('费用待核')).toBeVisible();
  await expect(page.getByText('0', { exact: true })).toBeVisible();
  await view(page, '关闭本轮详情');
  await view(page, '查看进度');
  await expect(page.getByText(/停止回执 · synthetic-stop-01/)).toBeVisible();
  expect((await state(page)).stops).toHaveLength(1);
  await captureAudit(page, testInfo, 'C04');
});

test('C04 等待补充、停止拒绝、重读和异轮过滤', async ({ page }) => {
  await view(page, '查看进度');
  await view(page, '模拟等待补充');
  await expect(page.getByText('等待补充 · 12 秒')).toBeVisible();
  await view(page, '返回输入框补充');
  await view(page, '停止本轮');
  await view(page, '模拟停止拒绝');
  await expect(page.getByRole('alert')).toHaveText('合成拒绝');
  await expect(page.getByRole('button', { name: '停止本轮' })).toBeEnabled();
  await page.getByLabel('模拟运行读取').selectOption('other-run');
  await expect(page.getByText('当前范围暂无匹配的记录。')).toBeVisible();
  await page.getByLabel('模拟运行读取').selectOption('error');
  await expect(page.getByRole('alert')).toContainText('合成运行读取失败');
  await view(page, '重新读取本轮');
  await expect(page.getByText('等待补充 · 12 秒')).toBeVisible();
  const audit = await state(page);
  expect(audit.stops).toHaveLength(1);
  expect(audit.reads.map(({ runId }) => runId)).toEqual([run.run.runId]);
  expect(audit.inputs.map(({ runId }) => runId)).toEqual([run.run.runId]);
});

test('C05 勾二改责和日期，逐项回执只重试失败项，第三项留草稿', async ({ page }, testInfo) => {
  await view(page, '打开拆单');
  await expect(page.getByRole('checkbox', { name: '撰写客户邀请邮件' })).not.toBeChecked();
  await view(page, '编辑核实客户可参加的日期');
  await page.getByRole('combobox', { name: '负责人', exact: true }).selectOption('assignee-research');
  await page.getByLabel('截止日期').fill('2027-01-02');
  await page.getByLabel('任务范围').fill('只检查工作日');
  await view(page, '完成编辑');
  await expect(page.getByRole('button', { name: '编辑核实客户可参加的日期' })).toBeFocused();
  await page.getByText('建议稿中的分组结论', { exact: true }).click();
  await expect(page.getByText('4 家老客户和 2 家新客户。')).toBeVisible();
  await view(page, '创建 2 项任务');
  await expect(page.getByText('创建失败 · 合成冲突')).toBeVisible();
  await view(page, '重试 1 项');
  await expect(page.getByText('已创建 · synthetic-work-task-list')).toBeVisible();
  const audit = await state(page);
  expect(audit.created).toEqual(['synthetic-work-task-dates', 'synthetic-work-task-list']);
  expect(audit.batches.map(({ tasks }) => tasks.map(({ id }) => id))).toEqual([['task-dates', 'task-list'], ['task-list']]);
  expect(audit.batches[0]).toMatchObject({
    turn: { messageId: plan.turn.messageId }, projectId: 'project-01', carryIds: ['carry-summary'],
    tasks: [{ ownerId: 'assignee-research', dueDate: '2027-01-02', scope: '只检查工作日' }, { id: 'task-list' }],
  });
  expect(audit.batches[1]?.tasks[0]?.idempotencyKey).toBe(audit.batches[0]?.tasks[1]?.idempotencyKey);
  expect(audit.batches[0]?.turn).not.toHaveProperty('runId');
  expect(audit.drafts.map(({ tasks }) => tasks.map(({ id }) => id))).toEqual([['task-mail']]);
  expect(audit.quotes).toEqual([]);
  expect(audit.sends).toEqual([]);
  await captureAudit(page, testInfo, 'C05');
});

test('C05 取消零提交，结果待核按原键重放，原型只显示模拟工作项', async ({ page }) => {
  await page.getByLabel('模拟拆单回执').selectOption('missing-receipt');
  await view(page, '打开拆单');
  await page.getByRole('checkbox', { name: '准备首批候选名单' }).uncheck();
  await view(page, '取消');
  expect((await state(page)).batches).toEqual([]);
  expect((await state(page)).drafts).toEqual([]);
  await page.getByLabel('验收情况').selectOption('prototype');
  await view(page, '打开拆单');
  await expect(page.getByText('原型', { exact: true })).toBeVisible();
  await view(page, '模拟创建 2 项任务');
  await expect(page.getByText('结果待核 · 尚未收到有效回执')).toHaveCount(2);
  await view(page, '重试 2 项');
  await expect(page.getByText('模拟工作项 · synthetic-work-task-dates')).toBeVisible();
  const audit = await state(page);
  expect(audit.batches[0]?.tasks).toEqual(audit.batches[1]?.tasks);
  expect(audit.created).toHaveLength(2);
});

test('C13 取消保留原范围，应用仅向合成的下一轮提供所选消息和文件选区', async ({ page }, testInfo) => {
  await view(page, '打开上下文');
  await page.getByRole('checkbox', { name: '当前对话' }).uncheck();
  await view(page, '取消');
  expect((await state(page)).applications).toEqual([]);
  await view(page, '打开上下文');
  await expect(page.getByRole('checkbox', { name: '当前对话' })).toBeChecked();
  await view(page, '调整当前对话');
  await page.getByRole('checkbox', { name: '建议草稿' }).uncheck();
  await view(page, '完成调整');
  await view(page, '调整试用报名表.xlsx');
  await page.getByLabel('文件选区').selectOption('registration-rows-4-5');
  await view(page, '完成调整');
  await page.getByRole('checkbox', { name: '支持排班.xlsx' }).uncheck();
  await page.getByRole('checkbox', { name: '调研方法库' }).check();
  await page.getByRole('checkbox', { name: '调研方法库' }).uncheck();
  await view(page, '应用到下一轮');
  let audit = await state(page);
  expect(audit.sends).toEqual([]);
  expect(audit.staged).toEqual({
    conversation: { projectId: null, botId: turn.botId, conversationId: turn.conversationId },
    revision: context.revision, selections: [
      { kind: 'conversation', messageIds: ['message-answer'] },
      { kind: 'attachment', target: {
        attachmentId: 'attachment-registration', messageId: 'message-upload', revision: 1, sheetId: 'sheet-registration',
        selectionId: 'registration-rows-4-5', range: { kind: 'rows', from: 4, to: 5 },
      } },
    ],
  });
  await view(page, '模拟发送下一轮');
  audit = await state(page);
  expect(audit.sends).toEqual(audit.applications);
  await captureAudit(page, testInfo, 'C13');
});

test('C13 无附件传输时显示范围限制，选区不进入应用请求', async ({ page }) => {
  await page.getByLabel('验收情况').selectOption('no-attachments');
  await view(page, '打开上下文');
  await expect(page.getByText(/附件内容与文件选区未接入/)).toBeVisible();
  for (const name of ['试用报名表.xlsx', '支持排班.xlsx']) {
    const item = page.getByRole('checkbox', { name });
    await expect(item).toBeDisabled();
    await expect(item).not.toBeChecked();
  }
  await view(page, '应用到下一轮');
  expect((await state(page)).applications[0]?.selections.map(({ kind }) => kind)).toEqual(['conversation']);
});

for (const [label, opener] of [
  ['C03-03-source', '原消息的 2 处依据'], ['C04-04-running', '查看进度'],
  ['C05-05-plan', '打开拆单'], ['C13-13-context', '打开上下文'],
] as const) {
  test(`${label} 1440×900 浅色视觉证据`, async ({ page }, testInfo) => {
    await view(page, opener);
    const drawer = page.getByRole('complementary');
    await expect(drawer).toBeVisible();
    await expect.poll(() => drawer.boundingBox()).toEqual({ x: 1032, y: 0, width: 408, height: 900 });
    await drawer.getByRole('button', { name: /^展开/ }).click();
    await expect.poll(() => drawer.boundingBox()).toEqual({ x: 800, y: 0, width: 640, height: 900 });
    await drawer.getByRole('button', { name: '退出展开' }).click();
    await page.getByRole('heading', { name: 'TURN 合成验收' }).click();
    await page.mouse.move(900, 14);
    const path = testInfo.outputPath(`${label}.png`);
    await drawer.screenshot({ path, animations: 'disabled' });
    await testInfo.attach(label, { path, contentType: 'image/png' });
  });
}

test('320 和 390 窄屏占满、暗色、键盘焦点环回及关闭归还', async ({ page }, testInfo) => {
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  for (const [width, height] of [[320, 740], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await view(page, '打开上下文');
    const drawer = page.getByRole('dialog');
    await expect(drawer).toHaveCSS('background-color', 'rgb(23, 26, 34)');
    await expect.poll(() => drawer.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    await expect(page.getByRole('button', { name: '关闭本轮上下文' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button', { name: '应用到下一轮' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: '关闭本轮上下文' })).toBeFocused();
    await drawer.screenshot({ path: testInfo.outputPath(`C13-dark-${width}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '打开上下文' })).toBeFocused();
  }
});

test('示例映射用消息版本及 runId，拒绝跨 Bot / 跨会话事件', () => {
  const ref = mapCockpitTurnRef({
    botId: 'bot', projectId: 'project', conversationId: 'conversation', messageId: 'message',
  }, 3);
  expect(mapCockpitRunRef(ref, { botId: 'bot', sessionId: 'conversation', runId: 'run-id' }))
    .toEqual({ ...ref, runId: 'run-id' });
  expect(mapCockpitRunRef(ref, { botId: 'different', sessionId: 'conversation', runId: 'run-id' })).toBeNull();
  expect(mapCockpitRunRef(ref, { botId: 'bot', sessionId: 'different', runId: 'run-id' })).toBeNull();
});

test('F3 显式目标未命中或关联键不匹配时清空所有相关操作且绝不回落到末条消息', async ({ page }) => {
  // Unit verification: resolveLinkedTurnTarget separates sourceLinkKey vs targetMessageId and returns null on miss
  const messages = [
    { messageId: 'msg-reply-1', revision: 1, sourceLinkKey: 'link:msg-reply-1:msg-user-1' },
    { messageId: 'msg-reply-2', revision: 2, sourceLinkKey: 'link:msg-reply-2:msg-user-2' },
  ];
  const conv = { projectId: null, botId: 'bot-research', conversationId: 'conv-f3' };
  expect(resolveLinkedTurnTarget(conv, messages, {
    targetMessageId: 'msg-reply-1', sourceLinkKey: 'link:msg-reply-1:msg-user-1',
  })).toEqual({
    turn: { ...conv, messageId: 'msg-reply-1', revision: 1 },
    sourceLinkKey: 'link:msg-reply-1:msg-user-1',
  });
  expect(resolveLinkedTurnTarget(conv, messages, { targetMessageId: 'msg-missing-99' })).toBeNull();
  expect(resolveLinkedTurnTarget(conv, messages, {
    targetMessageId: 'msg-reply-1', sourceLinkKey: 'link:msg-reply-2:msg-user-2',
  })).toBeNull();
  expect(matchesExplicitTurnTarget(turn, turn, {
    expectedSourceLinkKey: 'link:reply-2:user-2', actualSourceLinkKey: 'link:reply-1:user-1',
  })).toBe(false);

  // UI verification: missing explicit target clears all actions across source, plan, and context
  await page.getByLabel('验收情况').selectOption('missing-target');
  await view(page, '原消息的 2 处依据');
  await expect(page.getByText('未定位到目标消息，已清空相关操作。')).toBeVisible();
  await expect(page.getByRole('button', { name: '追问依据' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /定位依据/ })).toHaveCount(0);
  await view(page, '关闭本轮详情');

  await view(page, '打开拆单');
  await expect(page.getByText('未定位到目标消息，已清空相关操作。')).toBeVisible();
  await expect(page.getByRole('button', { name: /创建/ })).toHaveCount(0);
  await view(page, '关闭拆分任务');

  await view(page, '打开上下文');
  await expect(page.getByText('未定位到目标对话，已清空相关操作。')).toBeVisible();
  await expect(page.getByRole('button', { name: '应用到下一轮' })).toHaveCount(0);
  await view(page, '关闭本轮上下文');

  // UI verification: mismatched sourceLinkKey clears actions without falling back to another turn
  await page.getByLabel('验收情况').selectOption('link-mismatch');
  await view(page, '原消息的 2 处依据');
  await expect(page.getByRole('tabpanel', { name: '回答依据' }).getByText('当前范围暂无匹配的记录。')).toBeVisible();
  await expect(page.getByRole('button', { name: '追问依据' })).toHaveCount(0);
  await view(page, '关闭本轮详情');

  await view(page, '打开拆单');
  await expect(page.getByText('当前范围暂无匹配的记录。')).toBeVisible();
  await expect(page.getByRole('button', { name: /创建/ })).toHaveCount(0);
  await view(page, '关闭拆分任务');
});

test('C13 noTransfer 纯文本模式禁用附件并仅带纯文本消息，保持零附件读取', async ({ page }) => {
  await page.getByLabel('验收情况').selectOption('no-transfer');
  await view(page, '打开上下文');
  await expect(page.getByText('纯文本模式', { exact: true })).toBeVisible();
  for (const name of ['试用报名表.xlsx', '支持排班.xlsx']) {
    const item = page.getByRole('checkbox', { name });
    await expect(item).toBeDisabled();
    await expect(item).not.toBeChecked();
  }
  await view(page, '应用到下一轮');
  const audit = await state(page);
  expect(audit.applications).toHaveLength(1);
  expect(audit.applications[0]?.noTransfer).toBe(true);
  expect(audit.applications[0]?.selections).toEqual([
    { kind: 'conversation', messageIds: ['message-answer', 'message-suggestion'] },
  ]);
});

test('V2-P2-03 C13 按 Bot 名称两端字符独立添加半角空格', async ({ page }, testInfo) => {
  await page.getByLabel('验收情况').selectOption('mixed-bot-name');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await view(page, '打开上下文');
  const drawer = page.getByRole('complementary');
  const subtitle = drawer.locator('p').filter({ hasText: '可以使用哪些内容。' });
  expect(await subtitle.textContent()).toBe('确认 Technical & Market Researcher 可以使用哪些内容。');
  const path = testInfo.outputPath('V2-P2-03-C13-mixed-dark.png');
  await drawer.screenshot({ path, animations: 'disabled' });
  await testInfo.attach('C13 暗色中英文混排', { path, contentType: 'image/png' });

  for (const [variant, expected] of [
    ['normal', '确认研究员可以使用哪些内容。'],
    ['english-bot-name', '确认 Researcher 可以使用哪些内容。'],
    ['leading-ascii-bot-name', '确认 4号研究员可以使用哪些内容。'],
    ['trailing-ascii-bot-name', '确认研究员4 可以使用哪些内容。'],
  ] as const) {
    await page.getByLabel('验收情况').selectOption(variant);
    expect(await subtitle.textContent()).toBe(expected);
  }
});

test('E2-P2-02 C13 默认排除会话、草稿和未选中文件，自定义文案原样展示', async ({ page }) => {
  await view(page, '打开上下文');
  const section = page.locator('section').filter({ has: page.getByRole('heading', { name: '不包含的内容' }) });
  const copy = section.locator('p');
  expect(await copy.textContent()).toBe('其他 Bot 的会话、未发送的草稿与未选中的文件。');
  expect(await copy.textContent()).toMatch(/其他 Bot.*未发送的草稿.*未选中/);

  await page.getByLabel('验收情况').selectOption('custom-excluded-label');
  expect(await copy.textContent()).toBe('自定义范围：仅使用本项目附件。');
});

test('暗色 C03、C04、C05、C13 的所有段落防御宿主裸 p 颜色', async ({ page }) => {
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.addStyleTag({ content: `
    p { color: rgb(1, 2, 3); }
    [data-theme="dark"] p { color: rgb(4, 5, 6); }
  ` });
  await expect(page.getByLabel('附件预览定位')).toHaveCSS('color', 'rgb(4, 5, 6)');
  const modes = [
    { opener: '原消息的 2 处依据', title: '本轮详情', variants: ['normal', 'missing', 'error', 'loading', 'internal'] },
    { opener: '查看进度', title: '本轮详情', variants: ['normal', 'internal'] },
    { opener: '打开拆单', title: '拆分任务', variants: ['normal', 'prototype', 'internal'] },
    { opener: '打开上下文', title: '本轮上下文', variants: ['normal', 'no-attachments', 'mixed-bot-name', 'internal'] },
  ];
  for (const { opener, title, variants } of modes) {
    for (const variant of variants) {
      await page.getByLabel('验收情况').selectOption(variant);
      await view(page, opener);
      const drawer = page.getByRole('complementary', { name: title });
      const paragraphs = await drawer.locator('p').evaluateAll((elements) => elements.map((element) => ({
        text: element.textContent,
        actual: getComputedStyle(element).color,
        inherited: element.parentElement && getComputedStyle(element.parentElement).color,
      })));
      expect(paragraphs.length, `${opener} · ${variant}`).toBeGreaterThan(0);
      expect(paragraphs.filter(({ actual, inherited }) => actual !== inherited), `${opener} · ${variant}`).toEqual([]);
      await view(page, `关闭${title}`);
    }
  }
});
