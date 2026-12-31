import { expect, test, type Locator } from '@playwright/test';
import { Blocked, loadTargets, runScenario, Scenario, validateEnvironment } from './acceptance';

const trial = '首批试用方案';
const proposal = '首批试用建议';
const researcher = '研究员';
const firstUser = /根据这两份表.*首批怎么选/;
const firstReply = /建议选\s*4\s*家老客户和\s*2\s*家新客户/;
const attachments = ['试用报名表.xlsx', '支持排班.xlsx'] as const;
const tabs = ['概览', '角色与指令', '模型与用量', '知识与记忆', '技能与权限'];
const report = '渠道调研报告';

type Variant = (s: Scenario) => Promise<void>;
function accept(id: string, title: string, reference: string, variants: Record<string, Variant>): void {
  if (process.env.WB30_SUITE !== '1') return;
  test.describe(id, () => {
    test.beforeEach(async ({}, info) => {
      try {
        await loadTargets(validateEnvironment());
      } catch (error) {
        info.annotations.push({ type: 'blocked', description: String(error) });
        await info.attach(`${id}-status`, {
          contentType: 'application/json',
          body: JSON.stringify({ id, reference, status: 'blocked', visual: 'unverified', interaction: 'unverified',
            business: 'unverified', reason: String(error), variants: Object.keys(variants) }, null, 2),
        });
        throw error;
      }
    });

    test(title, async ({ browser }, info) => {
      const targets = await loadTargets(validateEnvironment());
      const failures: string[] = [];
      for (const [variant, run] of Object.entries(variants)) {
        const name = `${id}-${variant}`;
        await test.step(name, async () => {
          try {
            await runScenario(browser, info, targets[name], name, reference, run);
          } catch (error) {
            if (error instanceof Blocked) info.annotations.push({ type: 'blocked', description: `${name} ${error.message}` });
            failures.push(`${name} · ${error instanceof Error ? error.message : String(error)}`);
          }
        });
      }
      expect(failures, `${id} 子场景执行结果`).toEqual([]);
    });
  });
}

function editor(s: Scenario): Locator {
  return s.composer.getByRole('textbox');
}

async function labels(s: Scenario, names: readonly (string | RegExp)[], scope = s.main): Promise<void> {
  for (const name of names) await expect(s.text(name, scope)).toBeVisible();
}

async function tab(s: Scenario, name: string, scope = s.main): Promise<void> {
  s.log('打开页签', name);
  const target = s.role('tab', name, scope);
  await target.click();
  await expect(target).toHaveAttribute('aria-selected', 'true');
}

async function showHome(s: Scenario): Promise<void> {
  await expect(s.role('heading', '工作概览')).toBeVisible();
  await expect(s.composer).toHaveCount(1);
}

async function chats(s: Scenario): Promise<void> {
  await s.click('对话', s.rail);
}

async function openTrial(s: Scenario): Promise<void> {
  await chats(s);
  await s.click(trial, s.tree);
  await expect(s.role('heading', trial, s.main)).toBeVisible();
}

async function openBots(s: Scenario): Promise<void> {
  await chats(s);
  await s.click('查看全部 Bot', s.tree);
  await expect(s.role('heading', '我的 Bot', s.main)).toBeVisible();
}

async function profile(s: Scenario, name = '概览', bot = researcher): Promise<void> {
  await openBots(s);
  await s.click(bot, s.area(bot));
  await expect(s.role('heading', bot, s.main)).toBeVisible();
  await tab(s, name);
}

async function newChat(s: Scenario): Promise<void> {
  await chats(s);
  await s.click('新建对话', s.tree);
  await s.click(researcher, s.tree);
  await expect(s.role('heading', '新建对话', s.main)).toBeVisible();
}

async function source(s: Scenario): Promise<Locator> {
  await openTrial(s);
  await s.click(/2\s*处依据/, s.area('研究员首轮回复'));
  const panel = s.panel('本轮详情');
  await tab(s, '回答依据', panel);
  return panel;
}

async function send(s: Scenario, prompt: string): Promise<void> {
  await s.fill(editor(s), prompt);
  await s.click('发送', s.composer);
  await expect(s.text(prompt)).toBeVisible();
}

async function counter(s: Scenario, name: string): Promise<number> {
  const observed = (await s.snapshot('计数基线', name))[name];
  expect(Number.isSafeInteger(observed), name).toBe(true);
  return observed as number;
}

accept('H01', '首页工作概览', 'home-overview-v1.png', {
  main: async s => {
    await showHome(s);
    for (const name of ['工作概览', '收件箱', '我的待办', '日程', '收藏', '最近访问', '快速记录']) {
      await expect(s.control(name, s.tree)).toBeVisible();
    }
    await labels(s, [/早上好/, '今日安排', '继续工作', '本周先邀请 6 家客户试用吗？']);
    await expect(s.role('img', /问候|晨景|日出/, s.main)).toBeVisible();
    await s.capture('overview');
    await s.verify('未读、未决、今日到期独立计数', { pendingDecisions: 2, unreadCount: 6, todayDue: 2 });
    await s.fill(editor(s), 'WB30 首页保留草稿');
    await s.click(/2\s*件待决定/, s.main);
    await expect(s.role('heading', '收件箱', s.main)).toBeVisible();
    await expect(s.role('tab', '待我决定', s.main)).toHaveAttribute('aria-selected', 'true');
    await s.click('工作概览', s.tree);
    await s.click(/2\s*项待办今天到期/, s.main);
    await expect(s.role('heading', '我的待办', s.main)).toBeVisible();
    await expect(s.role('tab', '今天到期', s.main)).toHaveAttribute('aria-selected', 'true');
    await s.click('工作概览', s.tree);
    await s.click('查看晨报', s.main);
    const briefing = s.panel('晨报');
    await expect(briefing).toContainText('今日安排');
    await s.capture('briefing', briefing);
    await s.click('关闭', briefing);
    await expect(editor(s)).toHaveValue('WB30 首页保留草稿');
    await expect(s.control(/幕僚长/, s.composer)).toBeVisible();
    await s.key(editor(s), 'ControlOrMeta+k');
    const palette = s.panel(/全局搜索|全局命令/);
    await expect(palette).toBeVisible();
    await s.key(palette.getByRole('textbox').or(palette.getByRole('searchbox')), 'Escape');
    await expect(editor(s)).toBeFocused();
    await expect(editor(s)).toHaveValue('WB30 首页保留草稿');
    await s.check(s.role('checkbox', '核对供应商报价', s.main), true);
    await s.verify('勾选更新原始工作项', { supplierTaskId: 'wb30-supplier-check', supplierComplete: true });
    await s.click('撤销');
    await s.verify('撤销更新同一工作项', { supplierTaskId: 'wb30-supplier-check', supplierComplete: false });
    await s.click('核对供应商报价', s.main);
    await expect(s.panel(/任务详情|核对供应商报价/)).toContainText('待完成');
    await s.stable('导航、晨报和勾选不调用模型', { modelRequests: 0 });
  },
  empty: async s => {
    await showHome(s);
    await expect(s.control('查看并决定', s.main)).toHaveCount(0);
    const schedule = s.text('今日安排');
    await expect(schedule).toBeVisible();
    expect((await schedule.boundingBox())!.y, '没有待决时今日安排上移').toBeLessThan(300);
    await s.capture('no-pending');
    await s.verify('未读项存在且无未决', { pendingDecisions: 0, unreadCount: 6 });
  },
  error: async s => {
    await showHome(s);
    await expect(s.role('alert', /加载失败|暂时无法读取/)).toBeVisible();
    await expect(s.text(/0\s*件待决定/)).toHaveCount(0);
    await s.capture('load-failed');
    await s.click('重试', s.main);
    await expect(s.control('查看并决定', s.main)).toBeVisible();
    await s.verify('重试恢复实际计数', { pendingDecisions: 2, unreadCount: 6, todayDue: 2 });
  },
});

async function decision(s: Scenario): Promise<Locator> {
  await showHome(s);
  await s.click('查看并决定', s.main);
  return s.panel('查看并决定');
}

accept('H02', '查看并决定', 'home-decision-v1.png', {
  main: async s => {
    let panel = await decision(s);
    await labels(s, ['原始请求', '相关依据', '你的决定', /邀请须另行确认发送/], panel);
    for (const choice of ['首批安排 6 家', '调整名额', '暂不开展试用']) {
      await expect(s.role('radio', choice, panel)).not.toBeChecked();
    }
    await expect(s.control(/确认/, panel)).toBeDisabled();
    await s.click('定位到项目原话', panel);
    await expect(s.main).toContainText(/20\s*家客户已经报名/);
    await s.click(/返回.*决定/);
    panel = s.panel('查看并决定');
    await expect(s.role('radio', '首批安排 6 家', panel)).not.toBeChecked();
    await s.verify('打开原话只读', { decisionId: 'wb30-trial-decision', decisionState: 'pending', decisionsRecorded: 0 });
    await s.click('稍后提醒', panel);
    await s.verify('延后不产生答复', { decisionState: 'deferred', decisionsRecorded: 0, sentInvites: 0 });
    await s.click('收件箱', s.tree);
    await s.click(/本周先邀请 6 家客户试用吗/, s.main);
    await s.check(s.role('radio', '首批安排 6 家', panel), true);
    await s.capture('option-selected', panel);
    s.log('快速双击确认');
    await s.control('确认首批 6 家', panel).dblclick();
    await s.verify('确认只产生一份记录且不发邀请', {
      decisionId: 'wb30-trial-decision', decisionState: 'confirmed', decisionsRecorded: 1, quota: 6, sentInvites: 0,
    });
    await s.stable('快速双击后的决策仍只有一份', { decisionsRecorded: 1, sentInvites: 0 });
    await s.reload();
    await s.click('工作概览', s.tree);
    await s.click(/首批.*6\s*家/, s.main);
    const home = await s.snapshot('首页读回版本', 'homeDecisionVersion');
    expect(home.homeDecisionVersion).toBeTruthy();
    await s.click(/定位到项目原话|查看项目决定/);
    await s.verify('项目与首页是同一版本', { projectDecisionVersion: home.homeDecisionVersion, sentInvites: 0 });
  },
  expired: async s => {
    const panel = await decision(s);
    await s.check(s.role('radio', '首批安排 6 家', panel), true);
    await s.click('确认首批 6 家', panel);
    await expect(s.role('alert', /版本过期|已更新|已变化/)).toBeVisible();
    await s.capture('stale', panel);
    await s.verify('过期提交无影响', { decisionsRecorded: 0, sentInvites: 0 });
    await s.click(/重读|重新读取|重新查看/, panel);
    await expect(s.role('radio', '首批安排 6 家', panel)).not.toBeChecked();
    await s.verify('已读回更新后的请求', { decisionRevision: 'wb30-decision-v2', decisionsRecorded: 0 });
  },
});

accept('C01', '新建对话与独立草稿', '01-new.png', {
  main: async s => {
    await newChat(s);
    const prompts = ['核查一份资料', '对比两种方案', '拟一份调研提纲'];
    for (const name of prompts) await expect(s.control(name, s.main)).toBeVisible();
    await expect(s.role('log', /消息|对话/, s.main).getByRole('article')).toHaveCount(0);
    for (const label of [/研究员/, /个人空间/, /自动.*团队 API/]) await expect(s.control(label, s.composer)).toBeVisible();
    await s.capture('blank');
    const before = await s.snapshot('空白会话基线', 'modelRequests', 'conversationCount', 'recentConversationIds');
    await s.click('核查一份资料', s.main);
    await expect(editor(s)).toHaveValue(/核查一份资料/);
    await s.fill(editor(s), 'WB30 研究员草稿');
    const chooser = s.page.waitForEvent('filechooser');
    await s.click(/添加附件|上传附件/, s.composer);
    await (await chooser).setFiles({ name: 'wb30-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('WB30 synthetic draft') });
    await expect(s.text('wb30-draft.txt', s.composer)).toBeVisible();
    await s.click('产品经理', s.tree);
    await expect(editor(s)).toHaveValue('');
    await expect(s.text('wb30-draft.txt', s.composer)).toHaveCount(0);
    await expect(s.role('log', /消息|对话/, s.main).getByRole('article')).toHaveCount(0);
    await s.fill(editor(s), 'WB30 产品经理草稿');
    await s.click(researcher, s.tree);
    await expect(editor(s)).toHaveValue('WB30 研究员草稿');
    await expect(s.text('wb30-draft.txt', s.composer)).toBeVisible();
    await s.stable('建议、切换、空会话不自动读取或发送', { ...before, attachmentReads: 0 });
    await s.click('发送', s.composer);
    await expect(s.text('WB30 研究员草稿')).toBeVisible();
    await expect(s.area('最近对话', s.tree)).toContainText(/WB30 研究员草稿/);
    const outcome = await s.snapshot('首次成功发送', 'latestConversationId', 'latestBotId', 'latestAttachmentNames', 'conversationCount', 'modelRequests');
    expect(outcome.latestConversationId).toEqual(expect.any(String));
    expect(before.recentConversationIds).not.toContain(outcome.latestConversationId);
    expect(outcome).toMatchObject({
      latestBotId: 'wb30-researcher', latestAttachmentNames: ['wb30-draft.txt'],
      conversationCount: Number(before.conversationCount) + 1, modelRequests: Number(before.modelRequests) + 1,
    });
  },
  sendFailure: async s => {
    await newChat(s);
    await s.fill(editor(s), 'WB30 初次发送失败草稿');
    await s.click('发送', s.composer);
    await expect(s.role('alert', /发送失败|未发送/)).toBeVisible();
    await expect(editor(s)).toHaveValue('WB30 初次发送失败草稿');
    await expect(s.area('最近对话', s.tree)).not.toContainText('WB30 初次发送失败草稿');
    await s.verify('发送失败不入最近列表', { newConversationCount: 0, acceptedMessages: 0 });
  },
});

accept('C02', '对话正文、续问与项目成果', '02-chat.png', {
  main: async s => {
    await openTrial(s);
    const user = s.area('首轮用户消息');
    const bot = s.area('研究员首轮回复');
    await labels(s, [firstUser, ...attachments], user);
    await labels(s, [firstReply], bot);
    expect((await user.boundingBox())!.x).toBeGreaterThan((await bot.boundingBox())!.x);
    for (const label of ['引用', '收藏', '更多', /2\s*处依据/]) await expect(s.control(label, bot)).toBeVisible();
    const card = s.area(proposal);
    await expect(card).toContainText(/草稿\s*v1/);
    await expect(s.composer).toHaveCount(1);
    await s.capture('conversation');

    const initial = await s.snapshot('对话及成果基线', 'modelRequests', 'projectArtifactCount', 'messageCount');
    await s.click('引用', bot);
    await expect(s.composer).toContainText(/引用.*研究员/);
    await s.click('收藏', bot);
    await s.click('预览', card);
    const preview = s.panel(/首批试用建议|成果预览/);
    await expect(preview).toContainText(/v1/);
    await s.click('关闭', preview);
    await s.stable('引用、收藏和预览不触发运行或项目成果', {
      ...initial, personalBookmarkMessageIds: ['wb30-answer-1'],
    });
    await s.click('收为成果', card);
    const save = s.panel('收为成果');
    await expect(s.control(/确认|保存/, save)).toBeDisabled();
    await s.click('选择项目', save);
    await s.click('OpcOrbit', save);
    await s.click('选择可见范围', save);
    await s.click('仅项目成员', save);
    await s.click('保存成果', save);
    await s.reload();
    await s.click('项目', s.rail);
    await s.click('OpcOrbit', s.tree);
    await s.click('成果', s.main);
    await s.click(proposal, s.main);
    await expect(s.main.or(s.panel(proposal)).filter({ hasText: /来自.*首批试用方案/ })).toBeVisible();
    await s.verify('个人书签与项目持久成果分别保存', {
      personalBookmarkMessageIds: ['wb30-answer-1'], projectArtifactCount: Number(initial.projectArtifactCount) + 1,
      artifactProjectId: 'wb30-opcorbit', artifactVisibility: 'project-members', artifactSourceMessageId: 'wb30-answer-2',
    });

    await openTrial(s);
    await s.click('版本', s.main);
    await s.click('v2', s.main);
    await expect(s.area(proposal)).toContainText(/v2/);
    await s.click('分支', s.main);
    await s.click('分支 B', s.main);
    await expect(s.main).toContainText('WB30 分支 B 回答');
    await expect(s.text(firstReply)).toHaveCount(0);
    await s.click('分支', s.main);
    await s.click('主分支', s.main);
    await expect(s.text(firstReply)).toBeVisible();

    const messageCount = await counter(s, 'messageCount');
    const modelRequests = await counter(s, 'modelRequests');
    const cdp = await s.page.context().newCDPSession(s.page);
    await editor(s).focus();
    s.log('输入法合成期间按回车');
    try {
      await cdp.send('Input.imeSetComposition', { text: 'xu wen', selectionStart: 6, selectionEnd: 6 });
      await s.key(editor(s), 'Enter');
      await s.stable('输入法选字回车无发送', { messageCount, modelRequests });
      await cdp.send('Input.insertText', { text: '续问' });
    } finally {
      await cdp.detach();
    }
    await expect(editor(s)).toHaveValue(/续问/);
    const question = 'WB30 续问：请只整理名额';
    await s.fill(editor(s), question);
    await s.key(editor(s), 'Enter');
    await s.key(editor(s), 'Enter');
    await s.click('产品经理', s.tree);
    await expect(s.text(question)).toHaveCount(0);
    await s.verify('重复回车只接收一次且回复关联原 Bot', {
      messagesMatchingFollowup: 1, followupBotId: 'wb30-researcher', followupConversationId: 'wb30-trial-chat',
      leakedMessagesToOtherBot: 0, modelRequests: modelRequests + 1,
    });
    await s.stable('重复回车与切换结束后仍只有一个调用', { messagesMatchingFollowup: 1, modelRequests: modelRequests + 1 });
    await s.click(trial, s.tree);
    await expect(s.text(question)).toBeVisible();
  },
});

accept('C03', '依据追溯与引用定位', '03-source.png', {
  main: async s => {
    const panel = await source(s);
    await expect(s.text(firstReply)).toBeVisible();
    await labels(s, ['可以核对的事实', '研究员的建议', '还缺什么信息', /报名汇总.*2[–—-]21/, /本周排班.*B2:C3/], panel);
    await s.capture('evidence', panel);
    const opener = s.control(/2\s*处依据/, s.area('研究员首轮回复'));
    await s.click('关闭', panel);
    await expect(opener).toBeFocused();
    s.log('点击原消息中的行内引文 1');
    await s.click(/^(?:1|引用 1)$/, s.area('研究员首轮回复'));
    await expect(panel).toBeVisible();
    await s.click(/试用报名表\.xlsx/, panel);
    const file = s.panel(/附件预览|试用报名表\.xlsx/);
    await labels(s, [/报名汇总/, /2[–—-]21/], file);
    await s.verify('打开同轮附件与选区', {
      sourceMessageId: 'wb30-answer-1', sourceAttachmentId: 'wb30-signups', sourceSelection: '报名汇总!2:21',
    });
    await s.click('关闭', file);
    await s.click('追问依据', panel);
    await expect(s.composer).toContainText(/引用.*依据|引用.*研究员/);
    await s.stable('追问只填入且不产生消息或调用', { newMessages: 0, modelRequests: 0 });
  },
  unavailable: async s => {
    const panel = await source(s);
    await expect(panel).toContainText(/无法读取|文件缺失|附件不可用/);
    await expect(panel).not.toContainText(/WB30 旧摘要|WB30 另一轮材料|20\s*家报名/);
    await s.capture('unavailable-source', panel);
    await s.verify('缺失引用保持原身份且无替代摘要', {
      sourceMessageId: 'wb30-answer-1', sourceAttachmentId: 'wb30-signups', sourceAvailable: false, fallbackSourceIds: [],
    });
  },
});

async function execution(s: Scenario): Promise<Locator> {
  await s.click('查看进度', s.main);
  const panel = s.panel('本轮详情');
  await tab(s, '执行记录', panel);
  return panel;
}

accept('C04', '执行记录、停止回执与实际用量', '04-running.png', {
  main: async s => {
    await openTrial(s);
    await send(s, 'WB30 请整理一页试用建议，等我补充信息');
    const panel = await execution(s);
    await labels(s, [/进行中.*\d+\s*秒/, '读取本轮要求', '核对名额和分组', '正在整理建议稿', '等待交付', /未获准发送邀请/], panel);
    await s.capture('running', panel);
    const running = await s.snapshot('执行中原始记录', 'runId', 'runCount');
    expect(running.runId).toEqual(expect.any(String));
    await expect(panel).toContainText('等待补充');
    await s.click('首页', s.rail);
    await expect(s.area('继续工作')).toContainText(/试用建议/);
    await s.click(/整理一页试用建议|正在整理试用建议/, s.area('继续工作'));
    await expect(s.role('heading', trial, s.main)).toBeVisible();
    if (!(await panel.isVisible())) await execution(s);
    await s.stable('导航、历史与轮询不另起任务', running, 1_200);
    await s.click('停止本轮', panel);
    await expect(s.text(/停止中|等待停止回执/, panel)).toBeVisible();
    await expect(s.text('已停止', panel)).toHaveCount(0);
    await s.capture('stopping', panel);
    await s.verify('未收到回执仍是停止中', { ...running, runState: 'stopping', stopReceiptId: null });
    await expect(s.text('已停止', panel)).toBeVisible({ timeout: 20_000 });
    await s.reload();
    if (!(await panel.isVisible())) await s.click('本轮详情', s.area('最新执行记录'));
    await tab(s, '执行记录', panel);
    await expect(s.text('已停止', panel)).toBeVisible();
    await tab(s, '模型与用量', panel);
    await expect(panel).toContainText(/137\s*(?:Tokens|令牌)/i);
    const stop = await s.snapshot('持久停止回执', 'stopReceiptId');
    expect(stop.stopReceiptId).toEqual(expect.any(String));
    expect(stop.stopReceiptId).not.toBe('');
    await s.verify('刷新读取同一运行、回执和实计用量', {
      ...running, ...stop, runState: 'stopped', billedTokens: 137, sentInvites: 0,
    });
  },
  failure: async s => {
    await openTrial(s);
    const panel = await execution(s);
    await s.click('停止本轮', panel);
    await expect(s.role('alert', /未收到回执|停止失败/)).toBeVisible();
    await expect(s.text('已停止', panel)).toHaveCount(0);
    await s.verify('失败回执不被标成停止成功', { stopReceiptId: null, runState: 'stop-failed', sentInvites: 0 });
    await s.click('重试停止', panel);
    await expect(s.text('已停止', panel)).toBeVisible();
    await s.verify('重试沿用原运行', { runId: 'wb30-stop-original', runCount: 1, runState: 'stopped' });
  },
});

const planNames = ['核实客户可参加的日期', '准备首批候选名单', '撰写客户邀请邮件'] as const;
async function split(s: Scenario): Promise<Locator> {
  await openTrial(s);
  await s.click('更多', s.area(proposal));
  await s.click('拆分任务');
  return s.panel('拆分任务');
}

accept('C05', '任务拆分、草稿保留与失败重试', '05-plan.png', {
  main: async s => {
    const panel = await split(s);
    await labels(s, [/首批试用建议.*草稿 v1/, '保存到项目', '选择要创建的任务', '带入项目的内容', /个人对话不会一并带入/], panel);
    await expect(s.control('OpcOrbit', panel)).toBeVisible();
    await s.check(s.role('checkbox', planNames[0], panel), true);
    await s.check(s.role('checkbox', planNames[1], panel), true);
    await s.check(s.role('checkbox', planNames[2], panel), false);
    await s.capture('plan', panel);
    await s.click('编辑', s.area(planNames[0], panel));
    const item = s.panel(/编辑任务|核实客户可参加的日期/);
    await s.click('负责人', item);
    await s.click('工程师', item);
    await s.fill(s.role('textbox', '截止时间', item), '2026-12-31 10:00');
    await s.click('应用', item);
    await s.click('创建 2 项任务', panel);
    await s.click('项目', s.rail);
    await s.click('OpcOrbit', s.tree);
    await s.click('任务', s.main);
    await expect(s.control(planNames[0], s.main)).toBeVisible();
    await expect(s.control(planNames[1], s.main)).toBeVisible();
    await expect(s.control(planNames[2], s.main)).toHaveCount(0);
    await s.click(planNames[0], s.main);
    await expect(s.panel(/任务详情|核实客户可参加的日期/)).toContainText(/工程师/);
    await openTrial(s);
    await expect(s.area('未提交草稿')).toContainText(planNames[2]);
    const state = await s.snapshot('任务及来源读回', 'createdWorkItemIds', 'workItemTitles', 'workItemOwnerId',
      'workItemDue', 'retainedDraftTitles', 'workItemSourceMessageIds', 'sharedPrivateMessageIds', 'sharedAttachmentIds',
      'modelRequests', 'sentInvites');
    const ids = state.createdWorkItemIds as string[];
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(state).toMatchObject({
      workItemTitles: [planNames[0], planNames[1]], workItemOwnerId: 'wb30-engineer', workItemDue: '2026-12-31T10:00:00+08:00',
      retainedDraftTitles: [planNames[2]], workItemSourceMessageIds: ['wb30-answer-2', 'wb30-answer-2'],
      sharedPrivateMessageIds: [], sharedAttachmentIds: [], modelRequests: 0, sentInvites: 0,
    });
  },
  partial: async s => {
    const panel = await split(s);
    await s.click('创建 2 项任务', panel);
    await expect(panel).toContainText(/1\s*项成功/);
    await expect(s.area(planNames[1], panel)).toContainText(/失败/);
    const first = await s.snapshot('首次成功项 ID', 'firstWorkItemId');
    expect(first.firstWorkItemId).toEqual(expect.any(String));
    await s.click(/重试.*失败/, panel);
    await s.verify('只重试失败项', {
      ...first, workItemTitles: [planNames[0], planNames[1]], workItemAttempts: [1, 2], modelRequests: 0, sentInvites: 0,
    });
  },
  prototype: async s => {
    const panel = await split(s);
    await expect(panel).toContainText(/原型|部分接入/);
    await expect(panel).toContainText(/未创建|暂不支持多项|仅预览/);
    await expect(s.control('创建 2 项任务', panel)).toBeDisabled();
    await s.capture('prototype', panel);
    await s.verify('原型样本无真实写入和调用', { createdWorkItemIds: [], modelRequests: 0, sentInvites: 0 });
  },
});

accept('B06', '全部 Bot、搜索与授权可见范围', '06-bots.png', {
  main: async s => {
    await openBots(s);
    await expect(s.control('新建 Bot', s.main)).toBeVisible();
    for (const name of ['已启用', '模板库', '已停用']) await expect(s.role('tab', name, s.main)).toBeVisible();
    await expect(s.area(researcher)).toContainText(/核查资料/);
    await expect(s.control('从模板添加', s.main)).toBeVisible();
    await s.capture('directory');
    const search = s.role('searchbox', /搜索名称或职责/, s.main);
    await s.fill(search, '核查资料');
    await expect(s.area(researcher)).toBeVisible();
    await expect(s.area('工程师')).toHaveCount(0);
    await s.click(researcher, s.area(researcher));
    await expect(s.role('heading', researcher, s.main)).toBeVisible();
    await s.click('全部 Bot', s.main);
    await expect(search).toHaveValue('核查资料');
    await s.click('设置', s.area(researcher));
    await expect(s.role('tab', '角色与指令', s.main)).toHaveAttribute('aria-selected', 'true');
    await s.click('全部 Bot', s.main);
    await s.click('新建对话', s.area(researcher));
    await expect(s.role('heading', '新建对话', s.main)).toBeVisible();
    await expect(s.role('log', /消息|对话/, s.main).getByRole('article')).toHaveCount(0);
    await openBots(s);
    await s.fill(search, '');
    await tab(s, '模板库');
    await expect(s.main).toContainText('纪要助手');
    await tab(s, '已停用');
    const retired = s.area('WB30 已停用 Bot');
    await expect(retired).toBeVisible();
    await expect(s.control('新建对话', retired)).toBeDisabled();
    await expect(s.text('WB30 越权 Bot')).toHaveCount(0);
    await s.fill(search, '越权');
    await expect(s.text('WB30 越权 Bot')).toHaveCount(0);
    await s.verify('列表和点击动作符合角色范围', {
      retiredStartAllowed: false, unauthorizedVisibleBotIds: [], latestBotId: 'wb30-researcher', modelRequests: 0,
    });
  },
});

type Creation = '描述需求' | '从模板创建' | '空白创建';
async function createPreview(s: Scenario, entry: Creation, name: string, fromTree = false): Promise<Locator> {
  if (fromTree) await s.click('新建 Bot', s.tree);
  else await s.click('新建 Bot', s.main);
  const dialog = s.panel('新建 Bot');
  for (const option of ['描述需求', '从模板创建', '空白创建']) await expect(s.role('tab', option, dialog)).toBeVisible();
  await tab(s, entry, dialog);
  if (entry === '描述需求') {
    await s.fill(s.role('textbox', /想让这个 Bot 帮你做什么/, dialog), 'WB30 根据合成记录整理决定，不发送纪要。');
    await expect(dialog).toContainText(/计量|用量/);
    const prior = await counter(s, 'configGenerationRequests');
    await s.click('生成配置草稿', dialog);
    await s.verify('配置生成使用一笔独立合成计量', { configGenerationRequests: prior + 1, sentInvites: 0 });
  } else {
    if (entry === '从模板创建') await s.click('纪要助手', dialog);
    await s.click(/预览配置|预览/, dialog);
  }
  const preview = s.panel(/配置草稿|配置预览/);
  await expect(preview).toContainText(/草稿|未启用/);
  await s.fill(s.role('textbox', '名称', preview), name);
  return preview;
}

accept('B07', '三种新建 Bot 路径及模板隔离', '07-create.png', {
  main: async s => {
    await openBots(s);
    await s.click('新建 Bot', s.tree);
    const create = s.panel('新建 Bot');
    await labels(s, [/可编辑的配置草稿/, /权限需要你另外选择/], create);
    await s.capture('create');
    await s.click('取消', create);
    const baseline = await counter(s, 'botCount');
    const entries: Creation[] = ['描述需求', '从模板创建', '空白创建'];
    for (const [index, entry] of entries.entries()) {
      const title = `WB30 ${entry}`;
      const canceled = await createPreview(s, entry, `${title} 取消`, index === 0);
      await s.verify('预览未创建启用 Bot', { botCount: baseline + index, previewEnabledCount: 0 });
      await s.click('取消', canceled);
      await expect(s.text(`${title} 取消`)).toHaveCount(0);
      await s.verify('取消没有新增 Bot', { botCount: baseline + index });
      const saved = await createPreview(s, entry, title);
      await s.click('保存 Bot', saved);
      await s.reload();
      await openBots(s);
      await expect(s.area(title)).toBeVisible();
      await s.verify('保存且刷新读回独立 Bot', {
        botCount: baseline + index + 1, latestBotName: title, copiedCredentialCount: 0,
        copiedDelegationCount: 0, copiedConversationCount: 0, copiedGrantCount: 0,
      });
    }
  },
  templateCopies: async s => {
    await openBots(s);
    for (const name of ['WB30 纪要一', 'WB30 纪要二']) {
      await s.click('保存 Bot', await createPreview(s, '从模板创建', name));
      await openBots(s);
      await expect(s.area(name)).toBeVisible();
    }
    const original = await s.snapshot('两个副本身份', 'firstCopyId', 'secondCopyId', 'secondCopyInstruction');
    expect(original.firstCopyId).toEqual(expect.any(String));
    expect(original.secondCopyId).toEqual(expect.any(String));
    expect(original.firstCopyId).not.toBe(original.secondCopyId);
    await s.click('设置', s.area('WB30 纪要一'));
    await s.fill(s.role('textbox', '工作指令', s.main), 'WB30 只调整第一份副本');
    await s.click('保存更改', s.main);
    await profile(s, '角色与指令', 'WB30 纪要二');
    await expect(s.role('textbox', '工作指令', s.main)).toHaveValue(String(original.secondCopyInstruction));
    await s.verify('模板副本独立保存且无继承', {
      ...original, firstCopyInstruction: 'WB30 只调整第一份副本', copiedCredentialCount: 0,
      copiedDelegationCount: 0, copiedConversationCount: 0, copiedGrantCount: 0,
    });
  },
});

accept('B08', 'Bot 概览与会话范围', '08-overview.png', {
  main: async s => {
    await profile(s);
    await expect(s.main).toContainText('已启用');
    for (const name of tabs) await expect(s.role('tab', name, s.main)).toBeVisible();
    await labels(s, ['最近对话', '常用工作', '工作范围', '当前工作']);
    await expect(s.area('工作范围')).toContainText(/个人空间.*OpcOrbit.*BuyCN/);
    await s.capture('profile');
    await s.click(trial, s.area('最近对话'));
    await expect(s.role('heading', trial, s.main)).toBeVisible();
    await expect(s.main).toContainText('个人空间');
    await s.verify('打开个人会话的身份和范围', { activeConversationId: 'wb30-trial-chat', activeProjectId: null, modelRequests: 0 });
    await profile(s);
    await s.click(report, s.area('最近对话'));
    await expect(s.role('heading', report, s.main)).toBeVisible();
    await expect(s.text(firstReply)).toHaveCount(0);
    await s.click(/返回.*BuyCN|BuyCN/, s.main);
    await expect(s.role('heading', 'BuyCN', s.main)).toBeVisible();
    await s.verify('项目历史无私人材料', { activeProjectId: 'wb30-buycn', leakedPrivateMessageIds: [], modelRequests: 0 });
    await profile(s);
    await s.click('核查一份资料', s.area('常用工作'));
    await expect(editor(s)).toHaveValue(/核查一份资料/);
    await s.stable('快捷建议只填入，无新调用', { modelRequests: 0, newMessages: 0 });
  },
});

accept('B09', '角色与指令、隔离试聊与版本冲突', '09-edit.png', {
  main: async s => {
    await profile(s, '角色与指令');
    const form = s.area('角色与指令');
    const instruction = s.role('textbox', '工作指令', form);
    const trialArea = s.area('试聊');
    await expect(s.role('textbox', '名称', form)).toHaveValue(researcher);
    await expect(s.role('textbox', '一句话介绍', form)).toHaveValue(/核查资料/);
    await expect(trialArea).toContainText('草稿版本');
    await expect(s.control('版本历史', form)).toBeVisible();
    await s.capture('instructions');
    const original = await instruction.inputValue();
    const baseline = await s.snapshot('正式对话与版本基线', 'botRevision', 'formalMessageCount', 'sentInvites');
    await s.fill(instruction, 'WB30 隔离草稿回执');
    const trialPrompt = 'WB30 试聊：两人每人最多三家';
    await s.fill(s.role('textbox', /试试修改后的研究员|试聊输入/, trialArea), trialPrompt);
    await s.click(/发送试聊|发送/, trialArea);
    await expect(trialArea).toContainText(/最多.*6\s*家/);
    await s.verify('试聊使用草稿，正式记录未变', { ...baseline, trialInstruction: 'WB30 隔离草稿回执', trialMessageCount: 1 });
    await s.click('取消', form);
    await profile(s, '角色与指令');
    await expect(instruction).toHaveValue(original);
    await s.verify('取消未产生版本', baseline);
    const newInstruction = 'WB30 正式指令：先结论后依据';
    await s.fill(instruction, newInstruction);
    await s.click('保存更改', form);
    await s.reload();
    await profile(s, '角色与指令');
    await expect(instruction).toHaveValue(newInstruction);
    await s.click('版本历史', form);
    await expect(s.panel('版本历史')).toContainText(/v2|版本 2/);
    const saved = await s.snapshot('读回正式版本', 'botRevision', 'formalInstruction');
    expect(saved.botRevision).toEqual(expect.any(String));
    expect(saved.botRevision).not.toBe(baseline.botRevision);
    expect(saved.formalInstruction).toBe(newInstruction);
    await newChat(s);
    await send(s, 'WB30 核对新指令版本');
    await s.verify('下一轮使用新版本且没有外发', { latestRunBotRevision: saved.botRevision, sentInvites: 0 });
  },
  conflict: async s => {
    await profile(s, '角色与指令');
    const instruction = s.role('textbox', '工作指令', s.main);
    await s.fill(instruction, 'WB30 发生冲突后保留草稿');
    await s.click('保存更改', s.main);
    await expect(s.role('alert', /版本冲突|有更新版本/)).toBeVisible();
    await expect(instruction).toHaveValue('WB30 发生冲突后保留草稿');
    await s.verify('冲突保留服务端新版本不覆盖', { botRevision: 'wb30-bot-v2', formalInstruction: 'WB30 并发保存的版本', formalMessageCount: 0 });
  },
});

accept('B10', '技能与权限、服务端拒绝与原型边界', '10-access.png', {
  main: async s => {
    await profile(s, '技能与权限');
    await labels(s, ['可用技能', '工具与操作', '可用位置', '权限如何生效']);
    await expect(s.area('读取附件')).toContainText('允许');
    await expect(s.area('联网查证')).toContainText('每次确认');
    await expect(s.area('对外发送')).toContainText('禁止');
    await s.capture('access');
    const baseline = await s.snapshot('权限变更前真实授权', 'effectiveGrantIds', 'permissionRevision');
    await s.click('写入项目文件', s.main);
    const edit = s.panel(/写入项目文件|编辑工具权限/);
    for (const state of ['允许', '每次确认', '禁止']) await expect(s.role('radio', state, edit)).toBeVisible();
    await s.check(s.role('radio', '禁止', edit), true);
    await s.click('保存', edit);
    await s.reload();
    await profile(s, '技能与权限');
    await expect(s.area('写入项目文件')).toContainText('禁止');
    await s.click('查看权限变更记录', s.main);
    await expect(s.panel('权限变更记录')).toContainText(/写入项目文件.*每次确认.*禁止/);
    const changed = await s.snapshot('权限审计回读', 'permissionRevision', 'permissionAuditId', 'writePermission');
    expect(changed).toMatchObject({ writePermission: 'deny', permissionAuditId: expect.any(String) });
    expect(changed.permissionRevision).not.toBe(baseline.permissionRevision);
    await s.click('关闭', s.panel('权限变更记录'));
    await s.click('方案对比', s.main);
    const skill = s.panel('方案对比');
    await s.check(s.role('switch', '启用技能', skill), false);
    await s.click('保存', skill);
    await s.verify('关闭技能未添加权限', { addedGrantIds: [], sentInvites: 0 });
    await s.click('方案对比', s.main);
    await s.check(s.role('switch', '启用技能', skill), true);
    await s.click('保存', skill);
    await s.verify('启用技能不自行增加权限', { addedGrantIds: [], copiedGrantCount: 0, sentInvites: 0 });
    await s.click('更多', s.main);
    await s.click('复制 Bot');
    const copy = s.panel(/复制 Bot|配置预览/);
    await s.fill(s.role('textbox', '名称', copy), 'WB30 权限隔离副本');
    await s.click('保存 Bot', copy);
    await s.verify('实际复制不带权限', { latestBotName: 'WB30 权限隔离副本', copiedGrantCount: 0, sentInvites: 0 });
  },
  denied: async s => {
    // The sample revokes the role server-side before this ordinary synthetic write intent.
    await openTrial(s);
    await s.click('收为成果', s.area(proposal));
    const drawer = s.panel('收为成果');
    await s.click('选择项目', drawer);
    await s.click('OpcOrbit', drawer);
    await s.click('选择可见范围', drawer);
    await s.click('仅项目成员', drawer);
    const status = s.page.waitForResponse(response => response.request().method() === 'POST' &&
      [403, 404].includes(response.status()) && new URL(response.url()).origin === new URL(s.page.url()).origin);
    await s.click('保存成果', drawer);
    const denied = await status;
    s.log('服务端拒绝回执', { status: denied.status(), path: new URL(denied.url()).pathname });
    await expect(s.role('alert', /权限不足|无权|不可用/)).toBeVisible();
    await s.verify('拒绝对应同一合成目标且零写入、零外发', {
      deniedAction: 'save-project-artifact', deniedProjectId: 'wb30-opcorbit',
      deniedHttpStatus: denied.status(), projectArtifactCount: 0, sentInvites: 0,
    });
  },
  prototype: async s => {
    await profile(s, '技能与权限');
    await expect(s.main).toContainText(/原型|部分接入/);
    await expect(s.main).toContainText(/未接入|仅供预览|无法验证真实权限/);
    await s.capture('permission-prototype');
    await s.verify('原型不产生有效授权改动', { permissionChangeCount: 0, addedGrantIds: [] });
  },
});

accept('B11', '模型设置、历史快照与唯一请求对账', '11-model.png', {
  main: async s => {
    await profile(s, '模型与用量');
    await labels(s, ['模型', '连接方式', '计量归属', '单轮预算', '已知用量', '已核费用', /待核/]);
    await s.capture('model');
    const base = await s.snapshot('模型设置及使用基线', 'defaultModelId', 'connectionId', 'activeRunModelVersion',
      'historicalModelVersion', 'requestIds', 'knownCostCents', 'unknownCostRequestIds');
    const model = s.panel(/默认模型|选择模型/);
    await s.click('模型', s.main);
    await s.click('WB30 离线模型 B', model);
    await s.click('取消', model);
    await s.verify('取消模型调整', base);
    await s.click('模型', s.main);
    await s.click('WB30 离线模型 B', model);
    await s.click('保存', model);
    await s.reload();
    await profile(s, '模型与用量');
    await expect(s.area('模型')).toContainText('WB30 离线模型 B');
    await s.verify('保存不改连接、既有运行、历史版本或计量', { ...base, defaultModelId: 'wb30-model-b' });
    await s.click('查看调用明细', s.main);
    const ledger = s.panel('调用明细');
    await expect(ledger).toContainText(/已核费用/);
    await expect(ledger).toContainText(/待核|未知费用/);
    const detail = await s.snapshot('唯一请求逐笔对账', 'usageEntries', 'requestIds', 'knownCostCents', 'unknownCostRequestIds');
    type Usage = { requestId: string; costCents: number | null };
    const entries = detail.usageEntries as Usage[];
    expect(entries.length).toBeGreaterThan(1);
    const ids = entries.map(entry => entry.requestId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(ids).toEqual(detail.requestIds);
    expect(entries.filter(entry => entry.costCents === null).map(entry => entry.requestId)).toEqual(detail.unknownCostRequestIds);
    expect(entries.reduce((sum, entry) => sum + (entry.costCents ?? 0), 0)).toBe(detail.knownCostCents);
    await s.stable('浏览用量明细不计新用量', { requestIds: base.requestIds, knownCostCents: base.knownCostCents });
    await s.click('关闭', ledger);
    await newChat(s);
    await expect(s.composer).toContainText('WB30 离线模型 B');
    await send(s, 'WB30 核对新会话模型');
    await s.verify('只有新运行使用新模型，连接不静默切换', {
      latestRunModelVersion: 'wb30-model-b@1', connectionId: base.connectionId,
      activeRunModelVersion: base.activeRunModelVersion, historicalModelVersion: base.historicalModelVersion,
    });
  },
  unavailable: async s => {
    await profile(s, '模型与用量');
    await s.click('模型', s.main);
    const model = s.panel(/默认模型|选择模型/);
    await s.click('WB30 离线模型 B', model);
    await expect(model).toContainText(/连接不可用|模型不可用|询问我/);
    await expect(s.control(/保存|切换连接/, model)).toBeDisabled();
    await s.click('取消', model);
    await s.verify('不可用模型未静默切换', { defaultModelId: 'wb30-model-a', connectionId: 'wb30-team-offline', modelRequests: 0 });
  },
});

accept('B12', '知识与记忆、来源、适用范围及撤回', '12-knowledge.png', {
  main: async s => {
    await profile(s, '知识与记忆');
    await labels(s, ['可用知识', '工作习惯', '记忆设置']);
    await expect(s.area('先讲结论，再给依据')).toContainText('已确认');
    await expect(s.area('对比方案时增加适用条件')).toContainText('待确认');
    await expect(s.area('调研方法库')).toContainText('个人空间');
    await expect(s.area('产品术语表')).toContainText('OpcOrbit');
    await s.capture('knowledge');
    await s.click(report, s.tree);
    await s.click('更多', s.area('研究员引用回复'));
    await s.click('记住工作习惯');
    const candidate = s.panel(/记住工作习惯|待确认偏好/);
    await expect(candidate).toContainText(/待确认|尚未生效/);
    await s.verify('引用生成候选且未生效', {
      preferenceState: 'pending', effectivePreferenceIds: [], preferenceSourceMessageId: 'wb30-buycn-answer',
    });
    await s.click('适用范围', candidate);
    await s.click('仅 BuyCN', candidate);
    await s.click('确认偏好', candidate);
    await profile(s, '知识与记忆');
    await s.click('WB30 先记录限制条件', s.main);
    const detail = s.panel(/工作习惯详情|WB30 先记录限制条件/);
    await expect(detail).toContainText(/BuyCN/);
    await expect(detail).toContainText(/渠道调研报告.*v1|来源.*版本/s);
    await s.verify('确认后只对指定范围生效', {
      preferenceState: 'confirmed', preferenceId: 'wb30-buycn-preference', preferenceProjectId: 'wb30-buycn',
      preferenceRevision: 'wb30-pref-v1', preferenceSourceMessageId: 'wb30-buycn-answer', effectivePreferenceIds: ['wb30-buycn-preference'],
    });
    await profile(s, '知识与记忆', '产品经理');
    await expect(s.text('WB30 先记录限制条件')).toHaveCount(0);
    await s.click('项目', s.rail);
    await s.click('OpcOrbit', s.tree);
    await s.click('知识', s.main);
    await expect(s.text('WB30 先记录限制条件')).toHaveCount(0);
    await s.verify('跨项目与其他 Bot 无该偏好', { otherProjectPreferenceIds: [], otherBotPreferenceIds: [] });
    await profile(s, '知识与记忆');
    await s.click('WB30 先记录限制条件', s.main);
    await s.click('撤回', detail);
    const confirm = s.panel(/撤回工作习惯|确认撤回/);
    await s.click('确认撤回', confirm);
    await s.reload();
    await profile(s, '知识与记忆');
    await expect(s.text('WB30 先记录限制条件')).toHaveCount(0);
    await s.verify('重开后已撤回且保留来源', {
      preferenceState: 'revoked', preferenceSourceMessageId: 'wb30-buycn-answer', effectivePreferenceIds: [], modelRequests: 0,
    });
  },
});

async function turnContext(s: Scenario): Promise<Locator> {
  await s.click('上下文', s.composer);
  return s.panel('本轮上下文');
}

accept('C13', '本轮上下文、取消及实际请求范围', '13-context.png', {
  main: async s => {
    await openTrial(s);
    const panel = await turnContext(s);
    await labels(s, ['将带入下一轮', '不包含的内容', /其他 Bot.*未发送的草稿.*未选中/, /报名汇总.*2[–—-]21/, /本周排班.*B2:C3/], panel);
    const history = s.role('checkbox', '当前对话', panel);
    const signup = s.role('checkbox', attachments[0], panel);
    const roster = s.role('checkbox', attachments[1], panel);
    const knowledge = s.role('checkbox', '调研方法库', panel);
    for (const control of [history, signup, roster]) await expect(control).toBeChecked();
    await expect(knowledge).not.toBeChecked();
    await s.capture('context', panel);
    await s.check(roster, false);
    await s.check(knowledge, true);
    await s.click('取消', panel);
    await turnContext(s);
    await expect(roster).toBeChecked();
    await expect(knowledge).not.toBeChecked();
    await s.check(knowledge, true);
    await s.check(knowledge, false);
    await s.check(roster, false);
    await s.click('编辑选区', s.area(attachments[0], panel));
    const selection = s.panel(/编辑选区|修改选区/);
    await s.fill(s.role('textbox', '选区', selection), '2:4');
    await s.click('应用', selection);
    await expect(s.area(attachments[0], panel)).toContainText(/2[–—:-]4/);
    await s.click('应用到下一轮', panel);
    const initialRequests = await counter(s, 'modelRequests');
    await send(s, 'WB30 只使用我选的内容');
    await s.verify('实际模型请求只含所选范围且历史不变', {
      modelRequests: initialRequests + 1, requestConversationId: 'wb30-trial-chat', requestBotId: 'wb30-researcher',
      requestMessageIds: ['wb30-message-1', 'wb30-answer-1', 'wb30-message-2', 'wb30-answer-2'],
      requestAttachmentIds: ['wb30-signups'], requestSelections: ['报名汇总!2:4'], requestKnowledgeIds: [],
      selectedRowMarkers: ['WB30-SIGNUP-2', 'WB30-SIGNUP-3', 'WB30-SIGNUP-4'],
      excludedMarkersFound: [], originalMessageSelections: ['报名汇总!2:21', '本周排班!B2:C3'],
    });
  },
  noTransfer: async s => {
    await openTrial(s);
    const panel = await turnContext(s);
    await expect(panel).toContainText(/不支持.*附件|附件未传输|仅.*元数据/);
    await expect(s.role('checkbox', attachments[0], panel)).toBeDisabled();
    await s.capture('attachment-limited', panel);
    await s.click('应用到下一轮', panel);
    await send(s, 'WB30 仅基于会话，不读取附件');
    await expect(s.area('研究员最新回复')).toContainText(/未读取附件|未收到附件|只能基于会话/);
    await s.verify('不可传输附件不进入模型请求', { requestAttachmentIds: [], requestSelections: [], attachmentReads: 0 });
  },
});
