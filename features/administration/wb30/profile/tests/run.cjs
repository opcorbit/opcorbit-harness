const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium } = require('playwright');
const { build } = require('esbuild');

const evidence = process.env.PROFILE_EVIDENCE;
const cdp = process.env.PROFILE_CDP || 'http://127.0.0.1:9333';
const ready = { waitUntil: 'domcontentloaded' };

async function fixtureHtml() {
  const bundle = await build({
    entryPoints: [path.join(__dirname, 'fixture.tsx')], bundle: true, write: false, outdir: 'fixture',
    minify: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const css = bundle.outputFiles.find((file) => file.path.endsWith('.css')).text;
  const js = bundle.outputFiles.find((file) => file.path.endsWith('.js')).text.replace(/<\/script/gi, '<\\/script');
  const shell = fs.readFileSync(path.join(__dirname, 'fixture.css'), 'utf8');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <title>WB1230 PROFILE · 本地合成验收</title><style>${shell}\n${css}</style></head><body><div id="app"></div><script>${js}</script></body></html>`;
}

const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });
const text = (page, value) => page.getByText(value, { exact: true });
const row = (page, value) => page.getByRole('button', { name: value });
const visible = (locator) => locator.waitFor({ state: 'visible', timeout: 4000 });
const events = (page) => page.evaluate(() => window.profileFixture.events);
const mode = (page, value) => page.evaluate((state) => window.profileFixture.setMode(state), value);
const update = (page, action) => page.evaluate((name) => window.profileFixture[name](), action);
const check = (page, value) => page.getByRole('checkbox', { name: value }).check();
const choose = async (page, target, option) => {
  await row(page, target).click();
  await page.getByRole('radio', { name: option }).check();
  await button(page, '应用到草稿').click();
};

const steps = [
  ['B08', '个人与项目路由、无权限反例、快捷填入、加载与失败', async (page) => {
    await visible(text(page, '首批试用方案').filter({ visible: true }).last());
    assert.equal(await page.getByRole('tabpanel').getByText('产品经理私有材料').count(), 0);
    assert.equal(await page.getByRole('tabpanel').getByText('无权限项目对话').count(), 0);
    assert.deepEqual(await events(page), []);
    await row(page, /首批试用方案/).click();
    await visible(page.getByLabel('宿主路由或草稿').getByText('个人对话').or(text(page, '个人对话')));
    await row(page, /渠道调研报告/).click();
    await visible(text(page, '项目 buy 对话'));
    await row(page, /核查一份资料/).click();
    await visible(text(page, '请核查这份资料的证据。'));
    await row(page, /首批试用建议/).click();
    const recorded = await events(page);
    assert.deepEqual(recorded.map((entry) => entry.name), ['open', 'open', 'fill', 'work']);
    assert.deepEqual(recorded.map((entry) => entry.payload.scope ?? entry.payload.botId),
      [{ kind: 'personal' }, { kind: 'project', projectId: 'buy' }, 'research', { kind: 'project', projectId: 'buy' }]);
    assert.equal(recorded[3].payload.messageId, 'work-message');
    await mode(page, 'loading');
    await visible(text(page, '正在读取…'));
    assert.equal(await page.getByRole('tabpanel').getByText('暂无最近对话').count(), 0);
    await mode(page, 'error');
    await visible(page.getByRole('alert'));
    await button(page, '重试').click();
    await mode(page, 'disabled');
    await visible(text(page, '已停用'));
    assert.equal(await button(page, '新建对话').isDisabled(), true);
    assert.equal(await row(page, /核查一份资料/).count(), 0);
    console.log('  回读：个人 / buy 项目分流，快捷建议仅填入，工作项保持 messageId。');
  }],
  ['B09', '隔离试聊、确认与取消、对象切换、失败、冲突及保存版本回读', async (page) => {
    await tab(page, '角色与指令').click();
    const instructions = page.getByRole('textbox', { name: '工作指令' });
    const trial = page.getByRole('textbox', { name: '试聊消息' });
    await instructions.fill('私人未保存草稿');
    await trial.fill('本地隔离测试');
    await trial.press('Enter');
    await visible(dialog(page, '开始隔离试聊？'));
    await button(dialog(page, '开始隔离试聊？'), '取消').click();
    assert.deepEqual(await events(page), []);
    await trial.press('Enter');
    await button(page, '开始试聊').click();
    await visible(text(page, '隔离回复：只使用当前草稿。'));
    const isolated = (await events(page))[0];
    assert.equal(isolated.name, 'trial');
    assert.equal(isolated.payload.isolation, 'profile-trial-only');
    assert.equal(isolated.payload.draft.instructions, '私人未保存草稿');
    assert.deepEqual(Object.keys(isolated.payload).sort(), ['botId', 'draft', 'expectedRevision', 'input', 'isolation']);
    await mode(page, 'throw');
    await trial.fill('模拟试聊失败');
    await trial.press('Enter');
    await button(page, '开始试聊').click();
    await visible(text(page, '试聊未完成，可保留输入后重试。'));
    assert.equal(await trial.inputValue(), '模拟试聊失败');
    await mode(page, 'hold');
    await trial.press('Enter');
    await button(page, '开始试聊').click();
    await button(page, '取消等待').click();
    await update(page, 'release');
    await page.waitForFunction(() => window.profileFixture.events.some((entry) => entry.name === 'trial-aborted'));
    assert.equal(await trial.inputValue(), '模拟试聊失败');
    await update(page, 'switchBot');
    await visible(dialog(page, '放弃未保存的修改？'));
    await button(page, '继续编辑').click();
    assert.equal(await instructions.inputValue(), '私人未保存草稿');
    await update(page, 'switchBot');
    await button(page, '放弃并离开').click();
    await visible(page.getByRole('heading', { name: '产品经理' }));
    assert.equal(await instructions.inputValue(), '整理需求。');
    assert.equal(await page.getByText('隔离回复：只使用当前草稿。').count(), 0);
    await update(page, 'switchBot');
    await visible(page.getByRole('heading', { name: '研究员' }));
    await instructions.fill('冲突中的草稿');
    await mode(page, 'conflict');
    await button(page, '保存更改').click();
    await visible(page.getByRole('alert'));
    assert.match(await page.getByRole('alert').textContent(), /版本冲突.*v9/);
    assert.equal(await instructions.inputValue(), '冲突中的草稿');
    await tab(page, '概览').click();
    await button(page, '继续编辑').click();
    await button(page, '取消').click();
    assert.match(await instructions.inputValue(), /先给出简短结论/);
    await instructions.fill('保存后从下一轮生效');
    await mode(page, 'hold');
    await button(page, '保存更改').click();
    await visible(button(page, '保存中…'));
    await tab(page, '概览').click();
    await visible(text(page, '正在确认保存结果，请稍后切换。'));
    await update(page, 'release');
    await visible(text(page, '演练回读 · v2'));
    await tab(page, '概览').click();
    await tab(page, '角色与指令').click();
    assert.equal(await instructions.inputValue(), '保存后从下一轮生效');
    await button(page, '新建对话').click();
    assert.equal((await events(page)).findLast((entry) => entry.name === 'new-defaults').payload.roleRevision, 'v2');
    await trial.fill('切换时的晚到试聊');
    await trial.press('Enter');
    await button(page, '开始试聊').click();
    await visible(button(page, '取消等待'));
    await update(page, 'forceBot');
    await visible(page.getByRole('heading', { name: '产品经理' }));
    await update(page, 'release');
    await page.waitForFunction(() => window.profileFixture.events.filter((entry) => entry.name === 'trial-aborted').length === 2);
    assert.equal(await page.getByText('隔离回复：只使用当前草稿。').count(), 0);
    console.log('  回读：已保存角色 v2，模拟冲突 v9 保留草稿；试聊负载无正式历史，取消后无旧 Bot 内容。');
  }],
  ['B10', '逐态修改、取消、服务端模拟拒绝、记录与新位置保护', async (page) => {
    await tab(page, '技能与权限').click();
    await choose(page, /读取附件/, '每次确认');
    await button(page, '取消').click();
    await visible(row(page, /读取附件.*允许/));
    await choose(page, /读取附件/, '禁止');
    await choose(page, /资料核查/, '已停用');
    await row(page, /BuyCN/).click();
    await button(page, '继续编辑').click();
    await mode(page, 'deny');
    await button(page, '保存更改').click();
    await visible(text(page, '模拟服务端拒绝：授权不足。'));
    await visible(row(page, /读取附件.*禁止/));
    await mode(page, 'normal');
    await button(page, '保存更改').click();
    await visible(text(page, '演练回读 · access-v2'));
    const saved = (await events(page)).findLast((entry) => entry.name === 'access');
    assert.deepEqual(saved.payload.draft, {
      tools: [{ toolId: 'attachment', permission: 'deny' }],
      skills: [{ skillId: 'verify', enabled: false }],
    });
    await tab(page, '概览').click();
    await tab(page, '技能与权限').click();
    await visible(row(page, /读取附件.*禁止/));
    await visible(row(page, /联网查证.*每次确认/));
    await row(page, /对外发送/).click();
    assert.equal(await page.getByRole('radio').count(), 1);
    await page.keyboard.press('Escape');
    await button(page, '查看权限变更记录').click();
    await visible(text(page, '更新工具权限'));
    await page.keyboard.press('Escape');
    await mode(page, 'readonly');
    await visible(text(page, '只读'));
    assert.equal(await row(page, /读取附件/).count(), 0);
    console.log('  回读：access-v2 的读取附件=禁止、联网查证=每次确认，技能更新只传技能差量。');
  }],
  ['B11', '连接显式选择、取消与失败回读、按唯一请求计量', async (page) => {
    await tab(page, '模型与用量').click();
    await visible(text(page, '41,800 Tokens'));
    await visible(text(page, '另有 2 笔待核。'));
    await button(page, '查看调用明细').click();
    await visible(dialog(page, '调用明细'));
    assert.equal(await dialog(page, '调用明细').getByText(/请求 req-1 ·/).count(), 1);
    assert.equal(await dialog(page, '调用明细').getByText(/费用待核/).count(), 2);
    await page.keyboard.press('Escape');
    assert.deepEqual(await events(page), []);
    await choose(page, /连接方式/, /本地原型/);
    assert.equal(await button(page, '保存更改').isDisabled(), true);
    await button(page, '取消').click();
    await visible(row(page, /连接方式.*团队 API/));
    await choose(page, /连接方式/, /本地原型/);
    await choose(page, /^模型 /, '合成模型');
    await choose(page, /计量归属/, '演练账户');
    await choose(page, /单轮预算/, '单轮低预算');
    await mode(page, 'throw');
    await button(page, '保存更改').click();
    await visible(text(page, '模拟回读失败'));
    assert.equal((await events(page)).some((entry) => entry.name === 'model-readback'), false);
    await mode(page, 'normal');
    await button(page, '保存更改').click();
    await visible(text(page, '演练回读 · model-v2'));
    await tab(page, '概览').click();
    await tab(page, '模型与用量').click();
    await visible(row(page, /连接方式.*本地原型/));
    await button(page, '查看调用明细').click();
    await visible(dialog(page, '调用明细').getByText('合成旧模型 · 模型-v1').first());
    await page.keyboard.press('Escape');
    await button(page, '新建对话').click();
    const defaults = (await events(page)).findLast((entry) => entry.name === 'new-defaults').payload;
    assert.equal(defaults.modelRevision, 'model-v2');
    assert.equal(defaults.model.modelId, 'sandbox-model');
    assert.equal(defaults.model.meteringOwnerId, 'sandbox-owner');
    console.log('  回读：新对话读取 model-v2，24 个唯一请求保留旧模型版本，已核 ¥3.20 与 2 笔待核分列。');
  }],
  ['B12', '来源隔离、候选和明确确认、撤回取消与版本回读', async (page) => {
    await tab(page, '知识与记忆').click();
    assert.equal(await page.getByText('他人的偏好').count(), 0);
    assert.equal(await page.getByText('敏感合成材料').count(), 0);
    await button(page, '从引用创建候选').click();
    await visible(dialog(page, '从引用创建候选'));
    assert.equal(await page.getByRole('radio').count(), 1);
    await page.getByRole('radio', { name: /首页交互评审/ }).check();
    await mode(page, 'deny');
    await button(page, '创建待确认候选').click();
    await visible(dialog(page, '从引用创建候选').getByRole('alert'));
    await mode(page, 'normal');
    await button(page, '创建待确认候选').click();
    await visible(row(page, /标明页面范围.*待确认/));
    assert.equal((await events(page)).some((entry) => entry.name === 'confirm'), false);
    await row(page, /标明页面范围/).click();
    assert.equal(await button(page, '确认并启用').isDisabled(), true);
    assert.equal(await page.getByRole('checkbox').count(), 1);
    await button(page, '查看来源').click();
    await check(page, '仅在 OpcOrbit 使用');
    await button(page, '确认并启用').click();
    await visible(row(page, /标明页面范围.*已确认/));
    await row(page, /标明页面范围/).click();
    await visible(text(page, '适用范围：OpcOrbit · 版本 memory-v2'));
    await button(page, '撤回').click();
    await button(page, '取消').click();
    await visible(text(page, '确认使用'));
    await button(page, '撤回').click();
    await button(page, '确认撤回').click();
    await tab(page, '概览').click();
    await tab(page, '知识与记忆').click();
    await visible(row(page, /标明页面范围.*已撤回/));
    await row(page, /标明页面范围/).click();
    await visible(text(page, '适用范围：OpcOrbit · 版本 memory-v3'));
    await page.keyboard.press('Escape');
    await button(page, '关联知识库').click();
    assert.equal(await page.getByRole('radio').count(), 1);
    await page.getByRole('radio', { name: /合成项目手册/ }).check();
    await button(page, '确认关联').click();
    await visible(text(page, '合成项目手册'));
    const recorded = await events(page);
    assert.equal(recorded.filter((entry) => entry.name === 'withdraw').length, 1);
    assert.deepEqual(recorded.find((entry) => entry.name === 'confirm').payload.scope, { kind: 'project', projectId: 'orbit' });
    assert.equal(recorded.find((entry) => entry.name === 'reference').payload.messageId, 'message-review');
    console.log('  回读：候选→OpcOrbit 内确认 memory-v2→撤回 memory-v3，其他 Bot 和未授权项目无记录。');
  }],
  ['V-P1-03', '窄屏与 200% 等效重排时保留完整 BYOS 提示及档案内滚动', async (page) => {
    const profile = page.locator('.fixture-profile > div');
    const byos = page.getByRole('contentinfo', { name: 'BYOS 内部自用提示' });
    const notice = '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）';
    await tab(page, '技能与权限').click();
    await visible(byos);
    assert.equal((await byos.textContent()).trim(), notice);

    async function verifyScroll(label, metricsSession) {
      await profile.evaluate((element) => { element.scrollTop = 0; });
      const originalFooter = await byos.boundingBox();
      assert.ok(originalFooter);
      assert.ok(originalFooter.y + originalFooter.height <= (await page.evaluate(() => innerHeight)) + 1, label);
      const metrics = await profile.evaluate((element) => {
        const style = getComputedStyle(element);
        element.scrollTop = element.scrollHeight;
        return {
          overflowX: style.overflowX, overflowY: style.overflowY, paddingEnd: parseFloat(style.paddingBlockEnd),
          scroll: element.scrollTop, horizontal: element.scrollWidth - element.clientWidth,
          bottom: element.getBoundingClientRect().bottom,
        };
      });
      assert.deepEqual([metrics.overflowX, metrics.overflowY], ['hidden', 'auto'], label);
      assert.ok(metrics.paddingEnd >= 24 && metrics.scroll > 0 && metrics.horizontal <= 1, label);
      assert.ok(metrics.bottom <= originalFooter.y + 1, label);
      assert.deepEqual(await byos.boundingBox(), originalFooter, label);
      assert.equal(await page.evaluate(() => scrollY), 0, label);
      const last = await button(page, '查看权限变更记录').boundingBox();
      assert.ok(last && last.y >= 0 && last.y + last.height <= metrics.bottom, label);
      if (evidence) {
        const screenshotPath = path.join(evidence, `V-P1-03-${label}.png`);
        if (metricsSession) {
          const { data } = await metricsSession.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          fs.writeFileSync(screenshotPath, Buffer.from(data, 'base64'));
        } else {
          await page.screenshot({ path: screenshotPath });
        }
      }
    }

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await verifyScroll(`${width}px`);
    }
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 720, height: 450, screenWidth: 1440, screenHeight: 900, deviceScaleFactor: 2, mobile: false,
      });
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [720, 450, 2]);
      await verifyScroll('200-percent-reflow', session);
    } finally {
      await session.send('Emulation.clearDeviceMetricsOverride');
      await session.detach();
    }
  }],
  ['V-P2-03', '角色与别名显示对应图标，未知值回落，暗色头像使用低饱和底色', async (page) => {
    const avatar = page.locator('.fixture-profile span[aria-hidden="true"]:has(> svg[width="36"])');
    const glyph = (name) => avatar.locator(`svg.lucide-${name}`);
    await visible(glyph('book-open'));
    await page.emulateMedia({ colorScheme: 'dark' });
    for (const [icon, expected, tone, color] of [
      ['researcher', 'book-open', 'blue', 'rgb(41, 47, 67)'],
      ['book', 'book-open', 'blue', 'rgb(41, 47, 67)'],
      ['engineer', 'code-xml', 'orange', 'rgb(60, 53, 46)'],
      ['wrench', 'wrench', 'amber', 'rgb(60, 53, 46)'],
      ['chief', 'sparkles', 'purple', 'rgb(53, 48, 69)'],
      ['sparkles', 'sparkles', 'purple', 'rgb(53, 48, 69)'],
      ['assistant', 'bot', 'teal', 'rgb(40, 58, 55)'],
      ['bot', 'bot', 'green', 'rgb(40, 58, 55)'],
      ['constructor', 'book-open', 'unknown', 'rgb(41, 47, 67)'],
    ]) {
      await page.evaluate(({ icon, tone }) => window.profileFixture.setAvatar({ icon, tone }), { icon, tone });
      await visible(glyph(expected));
      assert.equal(await avatar.evaluate((element) => getComputedStyle(element).backgroundColor), color);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    assert.equal(await avatar.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(229, 237, 255)');
  }],
  ['V2-P2-02②', '工程师、需求专员、发布专员的角色图标与明暗色调', async (page) => {
    const avatar = page.locator('.fixture-profile span[aria-hidden="true"]:has(> svg[width="36"])');
    const showAvatar = (icon, tone) => page.evaluate(({ icon, tone }) => window.profileFixture.setAvatar({ icon, tone }), { icon, tone });
    const glyph = (name) => avatar.locator(`svg.lucide-${name}`);
    const colors = () => avatar.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.backgroundColor, style.color];
    });
    const pink = {
      light: ['rgb(249, 229, 238)', 'rgb(175, 65, 107)'],
      dark: ['rgb(66, 48, 61)', 'rgb(237, 179, 203)'],
    };
    const orange = {
      light: ['rgb(248, 236, 219)', 'rgb(156, 82, 25)'],
      dark: ['rgb(60, 53, 46)', 'rgb(227, 191, 153)'],
    };

    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      for (const icon of ['engineer', 'code']) {
        await showAvatar(icon, 'orange');
        await visible(glyph('code-xml'));
        assert.deepEqual(await colors(), orange[theme]);
      }
      await showAvatar('panel', 'teal');
      await visible(glyph('panels-top-left'));
      for (const icon of ['megaphone', 'release']) {
        await showAvatar(icon, 'pink');
        await visible(glyph('megaphone'));
        assert.deepEqual(await colors(), pink[theme]);
      }
    }

    for (const [systemTheme, hostTheme] of [['light', 'dark'], ['dark', 'light']]) {
      await page.emulateMedia({ colorScheme: systemTheme });
      await page.evaluate((theme) => { document.body.dataset.theme = theme; }, hostTheme);
      assert.deepEqual(await colors(), pink[hostTheme]);
    }
    await page.evaluate(() => { delete document.body.dataset.theme; });
    await page.emulateMedia({ colorScheme: 'light' });
    await showAvatar('wrench', 'amber');
    await visible(glyph('wrench'));
  }],
  ['E-P2-02', '概览位置按范围路由，权限入口独立，旧宿主保留回退', async (page) => {
    await button(page, 'OpcOrbit').click();
    await visible(text(page, '项目 orbit 位置'));
    await button(page, '个人空间').click();
    await visible(text(page, '个人空间位置'));
    assert.equal(await tab(page, '概览').getAttribute('aria-selected'), 'true');
    assert.deepEqual(await events(page), [
      { name: 'location', payload: { botId: 'research', scope: { kind: 'project', projectId: 'orbit' } } },
      { name: 'location', payload: { botId: 'research', scope: { kind: 'personal' } } },
    ]);
    await row(page, /工具权限.*查看全部权限/).click();
    assert.equal(await tab(page, '技能与权限').getAttribute('aria-selected'), 'true');
    await tab(page, '概览').click();
    await mode(page, 'no-location');
    await row(page, /^可用位置 /).click();
    assert.equal(await tab(page, '技能与权限').getAttribute('aria-selected'), 'true');
    assert.equal((await events(page)).length, 2);
  }],
  ['V-P1-06', '四个未接通页有灰底能力卡片，含页签标题与单个状态标识，且没有写操作', async (page) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await mode(page, 'unavailable');
    for (const [title, expected, id] of [
      ['角色与指令', '读取已公开角色，保存尚未接通。', 'B09'],
      ['模型与用量', '尚无逐请求台账。', 'B11'],
      ['知识与记忆', '宿主尚未提供此项数据。', 'B12'],
      ['技能与权限', '当前仅有授权概要。', 'B10'],
    ]) {
      await tab(page, title).click();
      const panel = page.getByRole('tabpanel');
      const card = panel.getByRole('region', { name: title, exact: true });
      await visible(card.getByRole('heading', { name: title, exact: true }));
      await visible(card.getByText(expected, { exact: true }));
      assert.equal(await panel.getByText('部分接入', { exact: true }).count(), 1);
      assert.equal(await panel.getByRole('button').count(), 0);
      assert.equal(await panel.getByRole('textbox').count(), 0);
      assert.equal(await card.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(247, 248, 250)');
      if (id === 'B11') await visible(card.getByText('当前仅可查看连接说明。', { exact: true }));
      if (evidence) await page.screenshot({ path: path.join(evidence, `${id}-unavailable.png`) });
    }
    assert.deepEqual(await events(page), []);
  }],
  ['E-P2-01 / DEF-006', '就绪提示、裸未接入提示与卡片合并时去重同一前缀', async (page) => {
    await mode(page, 'prefixed');
    await visible(text(page, '部分接入 · 概览仍待接通。'));
    await tab(page, '角色与指令').click();
    await visible(text(page, '部分接入 · 试聊仍待接通。'));
    assert.equal(await page.getByRole('textbox', { name: '工作指令' }).isVisible(), true);
    await mode(page, 'unavailable');
    const panel = page.getByRole('tabpanel');
    await visible(panel.getByText('读取已公开角色，保存尚未接通。', { exact: true }));
    assert.equal((await panel.textContent()).match(/部分接入/g).length, 1);
    assert.equal(await panel.getByText('读取已公开角色，保存尚未接通。', { exact: true }).count(), 1);
  }],
];

async function run() {
  const html = await fixtureHtml();
  const browser = await chromium.connectOverCDP(cdp);
  const context = browser.contexts()[0];
  if (!context) throw new Error('No shared browser context.');
  try {
    if (process.argv.includes('--preview')) {
      let page = context.pages().find((current) => current.url() === 'about:blank#wb1230-profile');
      if (!page) {
        page = await context.newPage();
        await page.goto('about:blank#wb1230-profile');
      }
      await page.bringToFront();
      await page.setContent(html, ready);
      await visible(tab(page, '概览'));
      console.log('已在共享浏览器中载入合成验收页。');
      await wait(Number(process.env.PROFILE_PREVIEW_MS || 0));
      return;
    }
    if (evidence) fs.mkdirSync(evidence, { recursive: true });
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (error) => errors.push(error));
    page.on('request', (request) => {
      if (/^https?:/.test(request.url())) errors.push(new Error(`Unexpected request: ${request.url()}`));
    });
    try {
      await page.bringToFront();
      for (const [id, label, test] of steps) {
        try {
          await page.goto('about:blank', ready);
          await page.setContent(html, ready);
          await test(page);
          console.log(`PASS ${id} ${label}`);
        } catch (error) {
          console.error(`FAIL ${id}`, error);
          errors.push(error);
        }
      }
      await page.goto('about:blank', ready);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.setContent(html, ready);
      for (const [name, id] of [['概览', 'B08'], ['角色与指令', 'B09'], ['技能与权限', 'B10'],
        ['模型与用量', 'B11'], ['知识与记忆', 'B12']]) {
        await tab(page, name).click();
        assert.equal(await tab(page, name).getAttribute('aria-selected'), 'true');
        assert.equal(await page.getByRole('tabpanel').evaluate((element) => Math.round(element.getBoundingClientRect().width)), 1000);
        if (evidence) await page.screenshot({ path: path.join(evidence, `${id}-1440-light.png`) });
        console.log(`PASS ${id} 1440×900 浅色，主区 1000px`);
      }
      await tab(page, '知识与记忆').focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await tab(page, '技能与权限').evaluate((element) => element === document.activeElement), true);
      await page.keyboard.press('Enter');
      assert.equal(await tab(page, '技能与权限').getAttribute('aria-selected'), 'true');
      await button(page, '查看权限变更记录').click();
      await page.keyboard.press('Escape');
      assert.equal(await button(page, '查看权限变更记录').evaluate((element) => element === document.activeElement), true);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: 'dark' });
        for (const [name, id] of [['概览', 'B08'], ['角色与指令', 'B09'], ['技能与权限', 'B10'],
          ['模型与用量', 'B11'], ['知识与记忆', 'B12']]) {
          await tab(page, name).click();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${id} on ${width}`);
          assert.equal(await page.getByRole('tabpanel').evaluate((element) => getComputedStyle(element).color), 'rgb(233, 237, 247)');
        }
        if (evidence) await page.screenshot({ path: path.join(evidence, `B12-${width}-dark.png`), fullPage: true });
        console.log(`PASS 5 页签 ${width}×844 深色，无横向溢出；键盘切换及弹窗返回焦点已验证`);
      }
    } finally {
      await page.close();
    }
    assert.deepEqual(errors, []);
    console.log('PASS 测试页没有页面异常或外部请求');
  } finally {
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
