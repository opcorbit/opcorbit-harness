import type {
  BudgetLimitConfig,
  MeteringAccountRecord,
  MeteringCurrency,
  ReservationViewRecord,
  UsagePeriodPreset,
  UsageRollupBucket,
  UsageSummaryResult,
} from '@/ai/metering';

export type UsageTabId =
  | 'answer'
  | 'conversation'
  | 'bot'
  | 'workItem'
  | 'project'
  | 'executionPath';

export interface UsageTabDefinition {
  id: UsageTabId;
  label: string;
  description: string;
}

export const USAGE_DRILLDOWN_TABS: readonly UsageTabDefinition[] = [
  {
    id: 'answer',
    label: '按回答',
    description: '逐轮回答明细与缓存/推理口径对照',
  },
  {
    id: 'conversation',
    label: '按会话',
    description: '整段对话消耗、保留失败与重答记录',
  },
  {
    id: 'bot',
    label: '按 Bot',
    description: '各智能体与主助手累计消耗与趋势',
  },
  {
    id: 'workItem',
    label: '按工作项',
    description: '围绕单件事的跨分支、跨通道真实总花费',
  },
  {
    id: 'project',
    label: '按项目',
    description: '当前权限可见项目维度汇总与边界隔离',
  },
  {
    id: 'executionPath',
    label: '按通道与账单',
    description: '企业 BYOK、订阅通道与私有化本地算力分项',
  },
] as const;

export const USAGE_PERIOD_OPTIONS: ReadonlyArray<{
  id: UsagePeriodPreset;
  label: string;
}> = [
  { id: 'all', label: '全部时段' },
  { id: 'today', label: '今天' },
  { id: 'last_7d', label: '近七日' },
  { id: 'this_month', label: '本月' },
];

export const DEFAULT_INDEPENDENT_SIBLING_BRANCHES = [
  {
    branchId: 'branch_compliance_check',
    label: '合规条款核查分支（无依赖）',
  },
  {
    branchId: 'branch_competitor_scan',
    label: '行业公开资料对照分支（无依赖）',
  },
] as const;

export interface UsageWorkspaceInitialData {
  summary: UsageSummaryResult;
  scopeVisibility: {
    actorId: string;
    actorRole: string;
    isOrgWide: boolean;
    visibilityLabel: string;
  };
  accounts: Array<Readonly<MeteringAccountRecord> & { projectId: string }>;
  limits: Array<Readonly<BudgetLimitConfig>>;
  reservations: ReservationViewRecord[];
}

export function formatMicrosMoney(
  micros: number | null,
  currency: MeteringCurrency = 'CNY',
): string {
  if (micros === null) return '多币种分列';
  const symbol = currency === 'USD' ? '$' : '¥';
  if (!Number.isSafeInteger(micros)) return `${symbol}—`;

  // One cent is 10,000 micros. Round the magnitude before applying the sign.
  const cents = (BigInt(Math.abs(micros)) + 5_000n) / 10_000n;
  const sign = micros < 0 && cents !== 0n ? '-' : '';
  const centDigits = (cents % 100n).toString().padStart(2, '0');
  return `${symbol}${sign}${cents / 100n}.${centDigits}`;
}

export function formatCurrencyMap(
  costsByCurrency: UsageRollupBucket['costsByCurrency'],
  field: 'settledCostMicros' | 'heldReservationMicros' | 'unknownCostUpperBoundMicros',
  activeCurrencies: readonly MeteringCurrency[],
): string {
  if (activeCurrencies.length === 0) {
    return field === 'unknownCostUpperBoundMicros' ? '无未知敞口' : '—';
  }
  return activeCurrencies
    .map((currency) => formatMicrosMoney(costsByCurrency[currency][field], currency))
    .join(' + ');
}

export function formatDurationSeconds(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(1)} 秒`;
}

export function formatTokenLabel(bucket: UsageRollupBucket): string {
  const known = bucket.tokens.knownTotalTokens;
  const unknownCount = bucket.tokens.unknownTokenRequestCount;
  if (known === 0 && unknownCount > 0) {
    return `未知（${unknownCount} 笔无回执）`;
  }
  if (unknownCount > 0) {
    return `${known.toLocaleString('zh-CN')} + ${unknownCount} 笔未知`;
  }
  return known.toLocaleString('zh-CN');
}

export function getBucketsForTab(
  summary: UsageSummaryResult,
  tab: UsageTabId,
): UsageRollupBucket[] {
  switch (tab) {
    case 'answer':
      return summary.byAnswer;
    case 'conversation':
      return summary.byConversation;
    case 'bot':
      return summary.byBot;
    case 'workItem':
      return summary.byWorkItem;
    case 'project':
      return summary.byProject;
    case 'executionPath':
      return summary.byExecutionPath;
  }
}

export function getCostStatusDisplay(status: string): {
  label: string;
  tone: 'neutral' | 'info' | 'good' | 'warn' | 'bad';
} {
  switch (status) {
    case 'settled':
      return { label: '已精确结算', tone: 'good' };
    case 'reconciled_after_manual_close':
      return { label: '正式对账核销完成', tone: 'good' };
    case 'pending_remote_unknown':
      return { label: '待核未知费用（预占锁定）', tone: 'warn' };
    case 'manual_closed':
      return { label: '负责人已人工结案（预占仍锁定）', tone: 'warn' };
    case 'reserved_pending':
      return { label: '预占待结', tone: 'info' };
    case 'subscription_quota_only':
      return { label: '订阅额度计量（不折算 API 费）', tone: 'info' };
    case 'local_compute_only':
      return { label: '本地算力耗时计量（非免费）', tone: 'neutral' };
    case 'released_unexecuted':
      return { label: '未执行已释放', tone: 'neutral' };
    default:
      return { label: status, tone: 'neutral' };
  }
}
