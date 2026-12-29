import { z } from 'zod';
import type {
  SyntheticFixtureBundle,
  SyntheticOpportunityFixture,
} from '@fixtures/v1/opportunities';

export type TodayScopeFilter =
  | 'all_authorized'
  | 'opp_alpha_001'
  | 'opp_beta_002';

export type DecisionStatus = 'pending_decision' | 'needs_evidence' | 'tightened';

export type DecisionStatusFilter = 'all' | DecisionStatus;

export interface PendingDecisionItem {
  id: string;
  opportunityId: 'opp_alpha_001' | 'opp_beta_002';
  codeName: string;
  title: string;
  summary: string;
  status: DecisionStatus;
  statusLabel: '待拍板' | '待补证' | '已收紧';
  evidenceVersion: number;
  policyEpoch: number;
  ownerRole: string;
  botTag: string;
  pendingDays: number;
  updatedAt: string;
  deepLinkOpportunity: string;
  deepLinkWorkboard: string;
  handledByPeer: boolean;
  tags: string[];
}

export interface DailyBriefSnapshot {
  period: 'morning' | 'evening';
  title: string;
  manualOnly: true;
  autoDispatchEnabled: false;
  manualLabel: string;
  capturedAt: string;
  highlights: Array<{
    id: string;
    label: string;
    detail: string;
    tone: 'info' | 'warn' | 'good';
  }>;
}

export interface TodayPayload {
  tenantId: string;
  tenantName: string;
  actorId: string;
  actorDisplayName: string;
  actorRole: string;
  controlEpoch: number;
  authorizedOpportunityIds: Array<'opp_alpha_001' | 'opp_beta_002'>;
  decisions: PendingDecisionItem[];
  briefs: {
    morning: DailyBriefSnapshot;
    evening: DailyBriefSnapshot;
  };
  dataSource: 'live_server' | 'offline_fixture_fallback';
}

export const TodayApiResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    controlEpoch: z.number().int().nonnegative(),
    decisions: z.array(
      z.object({
        id: z.string().min(1),
        opportunityId: z.enum(['opp_alpha_001', 'opp_beta_002']),
        codeName: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        status: z.enum(['pending_decision', 'needs_evidence', 'tightened']),
        evidenceVersion: z.number().int().positive(),
        policyEpoch: z.number().int().nonnegative(),
        ownerRole: z.string().min(1),
        botTag: z.string().min(1),
        pendingDays: z.number().int().nonnegative(),
        updatedAt: z.string().min(1),
        handledByPeer: z.boolean().default(false),
        tags: z.array(z.string()).default([]),
      }),
    ),
  }),
});

export function decisionStatusLabel(
  status: DecisionStatus,
): '待拍板' | '待补证' | '已收紧' {
  switch (status) {
    case 'pending_decision':
      return '待拍板';
    case 'needs_evidence':
      return '待补证';
    case 'tightened':
      return '已收紧';
  }
}

export function buildTodayInitialData(
  fixtures: SyntheticFixtureBundle,
): TodayPayload {
  const alpha: SyntheticOpportunityFixture = fixtures.opportunities.opp_alpha_001;
  const beta: SyntheticOpportunityFixture = fixtures.opportunities.opp_beta_002;
  const primaryActor =
    fixtures.actors.find((actor) => actor.actorId === 'approver_a') ??
    fixtures.actors[0]!;

  // Strictly project ONLY visible authorized items (never hidden dependent rel_alpha_hidden_002)
  const alphaVisibleReleases = alpha.releases.filter(
    (rel) => rel.visibleToOperator,
  );
  const betaVisibleReleases = beta.releases.filter(
    (rel) => rel.visibleToOperator,
  );

  const decisions: PendingDecisionItem[] = [
    {
      id: 'dec_alpha_missing_buyer',
      opportunityId: 'opp_alpha_001',
      codeName: alpha.codeName,
      title: `${alpha.title} · 补齐买单人签字与报价冲突核验`,
      summary: `检测到 ${alpha.conflicts.length} 项报价冲突（188,000 vs 246,000 元/年）与 ${alpha.missingEvidence.length} 项缺证（含买单人签字阻塞 03→04 放行）。`,
      status: 'needs_evidence',
      statusLabel: decisionStatusLabel('needs_evidence'),
      evidenceVersion: alpha.evidenceVersion,
      policyEpoch: alpha.policyEpoch,
      ownerRole: '商机负责人甲',
      botTag: '03 商机查证 Bot',
      pendingDays: 3,
      updatedAt: '2026-12-27 09:15',
      deepLinkOpportunity: `/opportunities/${alpha.opportunityId}`,
      deepLinkWorkboard: '/workboard',
      handledByPeer: false,
      tags: ['报价冲突', '买单人签字', '过期纪要'],
    },
    {
      id: 'dec_alpha_release_gate',
      opportunityId: 'opp_alpha_001',
      codeName: alpha.codeName,
      title: `${alpha.title} · 03→04 三字段放行前待拍板`,
      summary: `当前可见放行单 ${alphaVisibleReleases.length} 项（${alphaVisibleReleases[0]?.releaseId ?? 'rel_alpha_visible_001'}），需确认脱敏三字段且在补证后重新核对版本。`,
      status: 'pending_decision',
      statusLabel: decisionStatusLabel('pending_decision'),
      evidenceVersion: alpha.evidenceVersion,
      policyEpoch: alpha.policyEpoch,
      ownerRole: '商机负责人甲',
      botTag: '04 品牌单页准备 Bot',
      pendingDays: 1,
      updatedAt: '2026-12-27 10:05',
      deepLinkOpportunity: `/opportunities/${alpha.opportunityId}`,
      deepLinkWorkboard: '/workboard',
      handledByPeer: false,
      tags: ['03→04 放行', '三字段摘要', '双人复核'],
    },
    {
      id: 'dec_beta_isolated_guard',
      opportunityId: 'opp_beta_002',
      codeName: beta.codeName,
      title: `${beta.title} · 独立对照权限收紧巡检`,
      summary: `已启用严格商机隔离（可见放行单 ${betaVisibleReleases.length} 项）；商机 A 换证或撤权不得波及商机 B，待补现场并发实测（不阻塞当前内部只读单页）。`,
      status: 'tightened',
      statusLabel: decisionStatusLabel('tightened'),
      evidenceVersion: beta.evidenceVersion,
      policyEpoch: beta.policyEpoch,
      ownerRole: '小微负责人丁',
      botTag: '隔离边界巡检 Bot',
      pendingDays: 0,
      updatedAt: '2026-12-27 09:40',
      deepLinkOpportunity: `/opportunities/${beta.opportunityId}`,
      deepLinkWorkboard: '/workboard',
      handledByPeer: false,
      tags: ['独立对照', 'G05 隔离', '仅测试样机'],
    },
  ];

  const briefs: TodayPayload['briefs'] = {
    morning: {
      period: 'morning',
      title: '今日早检人工简报快照',
      manualOnly: true,
      autoDispatchEnabled: false,
      manualLabel: '手动触发查看 · 零自动派发（Manual Only · Zero Auto-Dispatch）',
      capturedAt: '2026-12-27 08:30',
      highlights: [
        {
          id: 'mb_1',
          label: '商机 A 阻塞项',
          detail: '报价草案 V1/V2 相差 58,000 元且缺买单人签字，03→04 放行保持人工门禁。',
          tone: 'warn',
        },
        {
          id: 'mb_2',
          label: '商机 B 独立对照',
          detail: 'opp_beta_002 证据版本 v1 与放行单保持独立，与商机 A 零共享缓存。',
          tone: 'good',
        },
        {
          id: 'mb_3',
          label: '原台账边界',
          detail: '源台账严格只读，未自动创建任何外部通知或后台执行任务。',
          tone: 'info',
        },
      ],
    },
    evening: {
      period: 'evening',
      title: '今日晚检人工收口快照',
      manualOnly: true,
      autoDispatchEnabled: false,
      manualLabel: '手动触发查看 · 零自动派发（Manual Only · Zero Auto-Dispatch）',
      capturedAt: '2026-12-27 18:00',
      highlights: [
        {
          id: 'eb_1',
          label: '待次日跟进',
          detail: '若今日未收到商机 A 买单人签认，维持「待补证」状态，严禁推断签约承诺。',
          tone: 'warn',
        },
        {
          id: 'eb_2',
          label: '通道与计费提醒',
          detail: '当前处于内部自用模式，对外交付客户前须切换企业 BYOK 或私有化 N1X。',
          tone: 'info',
        },
        {
          id: 'eb_3',
          label: '撤权控制面健康',
          detail: '独立撤权入口 /control/v1/revoke 就绪，本机缓存按租户与商机隔离。',
          tone: 'good',
        },
      ],
    },
  };

  return {
    tenantId: fixtures.tenant.tenantId,
    tenantName: fixtures.tenant.displayName,
    actorId: primaryActor.actorId,
    actorDisplayName: primaryActor.displayName,
    actorRole: primaryActor.role,
    controlEpoch: 1,
    authorizedOpportunityIds: ['opp_alpha_001', 'opp_beta_002'],
    decisions,
    briefs,
    dataSource: 'offline_fixture_fallback',
  };
}

export interface TodayFilterOptions {
  query: string;
  scope: TodayScopeFilter;
  statusFilter: DecisionStatusFilter;
  botFilter: string;
  revoked: boolean;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().toLowerCase();
}

/**
 * Pure scoped search & filter (US-003, US-070, G05).
 * - Immediately returns [] when revoked so zero stale items remain on screen.
 * - Filters strictly within the authorized opportunity set; never leaks hidden items.
 */
export function filterTodayDecisions(
  items: PendingDecisionItem[],
  options: TodayFilterOptions,
): PendingDecisionItem[] {
  if (options.revoked) {
    return [];
  }

  const normalizedQuery = normalizeSearchQuery(options.query);

  return items.filter((item) => {
    if (
      options.scope !== 'all_authorized' &&
      item.opportunityId !== options.scope
    ) {
      return false;
    }

    if (
      options.statusFilter !== 'all' &&
      (item.handledByPeer || item.status !== options.statusFilter)
    ) {
      return false;
    }

    if (options.botFilter !== 'all' && item.botTag !== options.botFilter) {
      return false;
    }

    if (!normalizedQuery) {
      return true;
    }

    const haystack = [
      item.title,
      item.summary,
      item.opportunityId,
      item.codeName,
      item.statusLabel,
      item.ownerRole,
      item.botTag,
      ...item.tags,
    ]
      .join(' ')
      .toLowerCase();

    return haystack.includes(normalizedQuery);
  });
}

export interface TodayPriorityCounts {
  pendingDecision: number;
  needsEvidence: number;
  tightened: number;
  totalActive: number;
}

export function computeTodayPriorityCounts(
  items: PendingDecisionItem[],
  revoked: boolean,
): TodayPriorityCounts {
  if (revoked) {
    return {
      pendingDecision: 0,
      needsEvidence: 0,
      tightened: 0,
      totalActive: 0,
    };
  }

  let pendingDecision = 0;
  let needsEvidence = 0;
  let tightened = 0;

  for (const item of items) {
    if (item.handledByPeer) continue;
    if (item.status === 'pending_decision') pendingDecision += 1;
    else if (item.status === 'needs_evidence') needsEvidence += 1;
    else if (item.status === 'tightened') tightened += 1;
  }

  return {
    pendingDecision,
    needsEvidence,
    tightened,
    totalActive: pendingDecision + needsEvidence + tightened,
  };
}

/**
 * Closes US-002 open interaction: when a peer handles an item first,
 * mark it cleanly and refresh pending queue counts without corrupting state.
 */
export function markDecisionHandledByPeer(
  items: PendingDecisionItem[],
  itemId: string,
): PendingDecisionItem[] {
  return items.map((item) => {
    if (item.id !== itemId || item.handledByPeer) return item;

    return {
      ...item,
      handledByPeer: true,
      summary: `${item.summary}（已由同权限协作者先一步处理，当前仅保留只读记录）`,
    };
  });
}

export function addRecentSearch(
  existing: string[],
  nextQuery: string,
): string[] {
  const trimmed = nextQuery.trim();
  if (!trimmed) return existing;

  const recent = new Map<string, string>();
  for (const query of [trimmed, ...existing]) {
    const key = normalizeSearchQuery(query);
    if (!key || recent.has(key)) continue;
    recent.set(key, query.trim());
    if (recent.size === 5) break;
  }
  return [...recent.values()];
}

export function clearRecentSearches(): string[] {
  return [];
}
