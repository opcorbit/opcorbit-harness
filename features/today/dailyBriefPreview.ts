export interface BriefItem {
  itemId: string;
  title: string;
  categoryLabel: string;
  tone: 'info' | 'warn' | 'bad' | 'good';
  summary: string;
  deepLinkHref: string;
  ownerLabel: string;
  kind: 'work' | 'unreconciled_cost' | 'alert';
}

export const MORNING_ITEMS: readonly BriefItem[] = [
  {
    itemId: 'opp-alpha-evidence',
    title: '华东智造商机补证与证据核验',
    categoryLabel: '待补证据',
    tone: 'warn',
    summary: '客户验收条款摘录已更新，待确认是否纳入放行清单。',
    deepLinkHref: '/opportunities/opp_alpha_001',
    ownerLabel: '张总',
    kind: 'work',
  },
  {
    itemId: 'cost-reconcile',
    title: '月度回执对账与未知费用封顶复核',
    categoryLabel: '待核费用',
    tone: 'info',
    summary: '存在一笔待核回执，需确认是否人工结案并保留差异单。',
    deepLinkHref: '/usage',
    ownerLabel: '林财务',
    kind: 'unreconciled_cost',
  },
  {
    itemId: 'release-gate',
    title: '03→04 品牌一页纸内部放行复核',
    categoryLabel: '待拍板',
    tone: 'good',
    summary: '两项前置核验已齐备，等待今日拍板顺序确认。',
    deepLinkHref: '/deliverables',
    ownerLabel: '王经理',
    kind: 'work',
  },
];

export const ADHOC_ALERT: BriefItem = {
  itemId: 'adhoc-alert',
  title: '晚间临时告警：沙箱工作节点延迟升高',
  categoryLabel: '临时告警',
  tone: 'bad',
  summary: '合成监控记录显示沙箱工作节点延迟升高，需值守复核。',
  deepLinkHref: '/inbox',
  ownerLabel: '值守负责人',
  kind: 'alert',
};

export const SIGNAL_TODO_ID = 'todo_signal_supplier_quote';

export type BriefDecision =
  | { status: 'prioritized' | 'signed_off' }
  | { status: 'deferred'; until: string }
  | { status: 'awaiting_evidence'; owner: string };

type Decisions = Readonly<Record<string, BriefDecision | undefined>>;

export interface BriefDay {
  version: number;
  calendarSynced: boolean;
  signalConverted: boolean;
  eveningGenerated: boolean;
  morningDecisions: Decisions;
  eveningDecisions: Decisions;
  notice: string;
}

export const INITIAL_BRIEF_DAY: BriefDay = {
  version: 1,
  calendarSynced: false,
  signalConverted: false,
  eveningGenerated: false,
  morningDecisions: {},
  eveningDecisions: {},
  notice: '可手动补齐日历、核对事项和预览次日承接。',
};

type ItemAction =
  | { type: 'prioritize' | 'defer' | 'sign_off'; itemId: string }
  | { type: 'await_evidence'; itemId: string; owner: string };

export type BriefAction = ItemAction | { type: 'sync_calendar' | 'convert_signal' | 'generate_evening' };

export function formatBusinessDate(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    calendar: 'gregory',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value.padStart(4, '0');
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

export function nextBusinessDate(businessDate: string): string | null {
  const date = new Date(`${businessDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== businessDate) {
    return null;
  }
  date.setUTCDate(date.getUTCDate() + 1);
  return date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : null;
}

export function describeBriefDecision(decision?: BriefDecision): string {
  switch (decision?.status) {
    case 'prioritized':
      return '今日优先处理';
    case 'deferred':
      return `已延期至 ${decision.until}`;
    case 'signed_off':
      return '已签收完成';
    case 'awaiting_evidence':
      return `待补证（负责人：${decision.owner}）`;
    default:
      return '待确认';
  }
}

function recordItemDecision(day: BriefDay, businessDate: string, action: ItemAction): BriefDay {
  const item = MORNING_ITEMS.find(({ itemId }) => itemId === action.itemId);
  if (!item) return day;

  let decision: BriefDecision;
  switch (action.type) {
    case 'prioritize':
      if (day.eveningGenerated) return day;
      decision = { status: 'prioritized' };
      break;
    case 'defer': {
      const until = nextBusinessDate(businessDate);
      if (!until) return day;
      decision = { status: 'deferred', until };
      break;
    }
    case 'sign_off':
      if (!day.eveningGenerated || item.kind === 'unreconciled_cost') return day;
      decision = { status: 'signed_off' };
      break;
    case 'await_evidence': {
      const owner = action.owner.trim();
      if (!day.eveningGenerated || !owner) return day;
      decision = { status: 'awaiting_evidence', owner };
      break;
    }
  }

  const decisions = day.eveningGenerated ? 'eveningDecisions' : 'morningDecisions';
  return {
    ...day,
    version: day.version + 1,
    [decisions]: { ...day[decisions], [item.itemId]: decision },
    notice: `已记录「${item.title}」：${describeBriefDecision(decision)}。`,
  };
}

export function updateBriefDays(
  days: ReadonlyMap<string, BriefDay>,
  businessDate: string,
  action: BriefAction,
): ReadonlyMap<string, BriefDay> {
  const day = days.get(businessDate) ?? INITIAL_BRIEF_DAY;
  let updated: BriefDay;
  switch (action.type) {
    case 'sync_calendar':
      if (day.calendarSynced) return days;
      updated = {
        ...day,
        calendarSynced: true,
        version: day.version + 1,
        notice: '合成日历已补齐并刷新同一天晨报，检测到 1 组时段冲突。',
      };
      break;
    case 'convert_signal':
      updated = {
        ...day,
        signalConverted: true,
        notice: day.signalConverted
          ? `同源信号已对应唯一待办预览 ${SIGNAL_TODO_ID}，重复点击不会重复建单。`
          : `已预览该信号的唯一待办（${SIGNAL_TODO_ID}）。`,
      };
      break;
    case 'generate_evening':
      updated = {
        ...day,
        eveningGenerated: true,
        notice: day.eveningGenerated
          ? '已重新生成夜报，保留当前逐项决定和临时告警。'
          : '已生成夜报。请逐项确认，次日承接预览会随决定更新。',
      };
      break;
    default:
      updated = recordItemDecision(day, businessDate, action);
  }
  return updated === day ? days : new Map(days).set(businessDate, updated);
}

interface CarryoverItem {
  item: BriefItem;
  date: string;
  owner: string;
  status: string;
}

export function projectCarryover(day: BriefDay, businessDate: string): CarryoverItem[] {
  const targetDate = nextBusinessDate(businessDate);
  if (!day.eveningGenerated || !targetDate) return [];

  const rows = MORNING_ITEMS.flatMap((item): CarryoverItem[] => {
    const eveningDecision = day.eveningDecisions[item.itemId];
    const decision = eveningDecision ?? day.morningDecisions[item.itemId];
    if (decision?.status === 'signed_off' && item.kind !== 'unreconciled_cost') return [];
    return [{
      item,
      date: decision?.status === 'deferred' ? decision.until : targetDate,
      owner: decision?.status === 'awaiting_evidence' ? decision.owner : item.ownerLabel,
      status: eveningDecision ? describeBriefDecision(eveningDecision) : '夜报待确认',
    }];
  });

  return [
    ...rows,
    { item: ADHOC_ALERT, date: targetDate, owner: ADHOC_ALERT.ownerLabel, status: '未决告警' },
  ];
}
