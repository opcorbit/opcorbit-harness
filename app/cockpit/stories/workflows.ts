import catalog from './catalog.json';
export type Story = (typeof catalog)[number];
export type Surface = 'today' | 'projects' | 'chat';
type Step = [string, ...number[]];
type Journey = { surface: Surface; title: string; steps: Step[] };
function flow(surface: Surface, title: string, ...steps: Step[]): Journey {
  return { surface, title, steps };
}

// One control can serve several requirements. Numbers stay private to routing and coverage tests.
export const journeys = {
  brief: flow(
    'today',
    '今日简报',
    ['晨报与晚间复盘', 140, 141, 142, 114],
    ['接班与排序', 116, 117],
    ['监测变化', 120],
  ),
  inbox: flow(
    'today',
    '收件箱',
    ['待办', 2],
    ['邮件与回复', 146, 147, 148, 149],
    ['重大告警', 150, 151, 152],
    ['共同问题', 97],
  ),
  schedule: flow(
    'today',
    '提醒与自动化',
    ['新建提醒', 81],
    ['送达记录', 159],
    ['个人自动化', 158],
    ['错过的触发', 160],
  ),
  capture: flow('today', '快速记录', ['记录与分类', 143, 144], ['整理为规则', 145]),
  identity: flow(
    'today',
    '身份与设备',
    ['账户与项目', 1, 5],
    ['已登记设备', 45],
    ['宿主状态', 47],
    ['手机处理', 41],
    ['休眠后接续', 107],
  ),
  decide: flow('today', '决策复核', ['查找反例', 118], ['核对分歧', 101], ['两端同时处理', 44]),
  opportunity: flow(
    'projects',
    '商机查证',
    ['选择商机', 26, 31],
    ['查证与补证', 27, 28, 29, 30, 32, 109],
    ['核准素材', 33],
    ['影响范围', 108, 38],
    ['营销草案', 110],
  ),
  delivery: flow(
    'projects',
    '交付与签收',
    ['准备单页', 34],
    ['批注与文件', 125, 74, 82, 127],
    ['修订与审批', 36, 35],
    ['保存与核验', 37, 39, 49],
    ['交付后跟进', 51],
  ),
  track: flow(
    'projects',
    '成果跟进',
    ['下一步', 51],
    ['处理结果', 52],
    ['暂停与重开', 53],
    ['沉淀模板', 50, 112],
  ),
  team: flow(
    'projects',
    '协作看板',
    ['计划与分工', 76, 77, 91, 92, 93],
    ['并行队列', 78, 94, 95],
    ['分支进展', 96, 98, 100, 106, 72],
    ['独立复核', 79, 101],
    ['共享预算', 103],
    ['两端改派', 102],
  ),
  engineering: flow(
    'projects',
    '研发验收',
    ['基线与报错', 128, 129],
    ['工作分包', 130],
    ['复核与上线', 131, 132, 133],
    ['对齐需求', 126],
    ['交接原工具', 90],
  ),
  handoff: flow(
    'projects',
    '交接与追踪',
    ['写交接稿', 139, 83, 138],
    ['核对来源', 137, 136],
    ['回传记录', 154],
    ['双端接手', 43],
  ),
  migration: flow(
    'projects',
    '工具迁移',
    ['评估工作类型', 115, 164],
    ['确认接手', 113],
    ['工具能力', 134, 135],
  ),
  costs: flow(
    'projects',
    '项目用量',
    ['工作项费用', 105],
    ['按 Bot 与模型', 66],
    ['费用来源', 67],
    ['待核费用', 68],
  ),
  manage: flow(
    'chat',
    '管理 Bot',
    ['我的 Bot', 10, 11, 12, 111],
    ['从模板创建', 6, 7],
    ['空白创建', 8],
    ['描述需求', 9],
    ['运行通道', 20, 25],
  ),
  model: flow(
    'chat',
    '模型与上下文',
    ['选择模型', 55, 54, 56],
    ['运行方式', 4, 57, 21, 22, 23, 24, 104],
    ['本轮上下文', 58],
    ['发送预算', 59],
    ['双端用量', 69],
  ),
  turn: flow(
    'chat',
    '本轮执行',
    ['进度与停止', 17, 60, 61, 99],
    ['澄清问题', 80],
    ['重答与版本', 62, 19],
    ['依据与回执', 63, 18, 64],
    ['会话用量', 65],
  ),
  conversation: flow(
    'chat',
    '会话接续',
    ['查找上下文', 73, 16],
    ['离开后的变化', 85],
    ['压缩会话', 87],
    ['探索分支', 88],
    ['手机接续', 42],
  ),
  research: flow(
    'chat',
    '资料核查',
    ['本地查证', 75],
    ['仅引用选区', 122],
    ['单次询问 Grok', 153],
    ['记入知识库', 119],
  ),
  plan: flow(
    'chat',
    '拆分任务',
    ['拆成三项', 84, 123],
    ['先出方案', 76],
    ['独立复核', 79],
    ['交接原工具', 83],
  ),
  reuse: flow(
    'chat',
    '知识与技能',
    ['知识候选', 119, 145],
    ['选择技能', 121, 134, 135],
    ['工作习惯', 89],
    ['协作模板', 112],
  ),
  billing: flow(
    'today',
    '订阅与账单',
    ['本周订阅', 155],
    ['分类对账', 156],
    ['额度告警', 157],
    ['Grok 渠道', 161],
    ['工具清单', 162],
    ['近 30 天', 163],
  ),
} as const satisfies Record<string, Journey>;
export type Flow = keyof typeof journeys;
export type TaskContext = { label: string; text?: string };
export type ActiveFlow = { flow: Flow; step: number; context: TaskContext };
export type Launch = (flow: Flow, step?: number, context?: ActiveFlow['context']) => void;
export const nativeActions = {
  today: [40, 70, 3, 46],
  projects: [15, 48],
  chat: [13, 14, 71, 86, 124],
} as const;
export const getStory = (id: number) => catalog[id - 1]!;
export function destination(id: number) {
  for (const name of Object.keys(journeys) as Flow[]) {
    const step = journeys[name].steps.findIndex(([, ...numbers]) => numbers.includes(id));
    if (step >= 0) return { flow: name, step, surface: journeys[name].surface };
  }
  return undefined;
}
