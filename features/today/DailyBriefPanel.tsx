'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { Badge, Button, Card } from '@/ui/harness';

export interface DailyBriefPanelProps {
  businessDate?: string;
  timezone?: string;
}

interface PanelSourceState {
  sourceId: string;
  label: string;
  syncState: 'synced' | 'pending_sync' | 'revoked';
  syncedAt: string | null;
}

interface PanelBriefItem {
  itemId: string;
  title: string;
  categoryLabel: string;
  tone: 'info' | 'warn' | 'bad' | 'good';
  summary: string;
  deepLinkHref: string;
  decisionStatus:
    | 'pending'
    | 'prioritized'
    | 'deferred'
    | 'signed_off'
    | 'awaiting_evidence'
    | 'unresolved_alert';
  deferredUntilDate?: string;
  ownerLabel?: string;
  isAdhoc?: boolean;
}

interface PanelCalendarConflict {
  conflictId: string;
  titleA: string;
  titleB: string;
  windowLabel: string;
}

const INITIAL_SOURCES: PanelSourceState[] = [
  {
    sourceId: 'src_work_items',
    label: '今日就绪工作项',
    syncState: 'synced',
    syncedAt: '08:15',
  },
  {
    sourceId: 'src_calendar_synthetic',
    label: '合成日程日历',
    syncState: 'pending_sync',
    syncedAt: null,
  },
  {
    sourceId: 'src_metering_unknown',
    label: '待核费用台账',
    syncState: 'synced',
    syncedAt: '08:10',
  },
];

const INITIAL_MORNING_ITEMS: PanelBriefItem[] = [
  {
    itemId: 'opp-alpha-evidence',
    title: '华东智造商机补证与证据核验',
    categoryLabel: '待补证据',
    tone: 'warn',
    summary: '客户验收条款摘录已更新，待确认是否纳入放行清单。',
    deepLinkHref: '/opportunities/opp_alpha_001',
    decisionStatus: 'pending',
    ownerLabel: '张总',
  },
  {
    itemId: 'cost-reconcile',
    title: '月度回执对账与未知费用封顶复核',
    categoryLabel: '待核费用',
    tone: 'info',
    summary: '存在一笔待核回执，需确认是否人工结案并保留差异单。',
    deepLinkHref: '/usage',
    decisionStatus: 'pending',
    ownerLabel: '林财务',
  },
  {
    itemId: 'release-gate',
    title: '03→04 品牌一页纸内部放行复核',
    categoryLabel: '待拍板',
    tone: 'good',
    summary: '两项前置核验已齐备，等待今日拍板顺序确认。',
    deepLinkHref: '/deliverables',
    decisionStatus: 'pending',
    ownerLabel: '王经理',
  },
];

const CALENDAR_CONFLICT_FIXTURE: PanelCalendarConflict = {
  conflictId: 'calconf_morning_overlap',
  titleA: '客户交付方案内部评审',
  titleB: '华东商机复盘例会',
  windowLabel: '10:30 - 11:00',
};

export function DailyBriefPanel({
  businessDate = '2026-12-28',
  timezone = 'Asia/Shanghai',
}: DailyBriefPanelProps) {
  const [briefVersion, setBriefVersion] = useState<number>(1);
  const [activePeriod, setActivePeriod] = useState<'morning' | 'evening'>('morning');
  const [sources, setSources] = useState<PanelSourceState[]>(INITIAL_SOURCES);
  const [items, setItems] = useState<PanelBriefItem[]>(INITIAL_MORNING_ITEMS);
  const [calendarConflicts, setCalendarConflicts] = useState<PanelCalendarConflict[]>(
    [],
  );
  const [signalConvertedTodoId, setSignalConvertedTodoId] = useState<string | null>(
    null,
  );
  const [eveningGenerated, setEveningGenerated] = useState<boolean>(false);
  const [statusNotice, setStatusNotice] = useState<string>(
    '昨日夜报仅作只读参考，未顶替今日晨报。所有核对均需手动触发，无后台自动派发。',
  );

  const pendingSources = sources.filter((s) => s.syncState === 'pending_sync');
  const isPartialReady = pendingSources.length > 0;

  const handleSyncCalendarRefresh = () => {
    setSources((prev) =>
      prev.map((s) =>
        s.sourceId === 'src_calendar_synthetic'
          ? { ...s, syncState: 'synced', syncedAt: '08:42' }
          : s,
      ),
    );
    setCalendarConflicts([CALENDAR_CONFLICT_FIXTURE]);
    setBriefVersion((v) => v + 1);
    setStatusNotice(
      '合成日历已补齐并刷新同一天晨报：检测到 1 组时段冲突，未修改任何外部日历，也未代发会议邀请。',
    );
  };

  const handlePrioritizeItem = (itemId: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.itemId === itemId
          ? { ...item, decisionStatus: 'prioritized' }
          : item,
      ),
    );
    setBriefVersion((v) => v + 1);
    setStatusNotice('已记录优先处理决定（仅对当前版本生效，无自动审批或外部写入）。');
  };

  const handleDeferItem = (itemId: string) => {
    setItems((prev) =>
      prev.map((item) =>
        item.itemId === itemId
          ? {
              ...item,
              decisionStatus: 'deferred',
              deferredUntilDate: '2026-12-29',
            }
          : item,
      ),
    );
    setBriefVersion((v) => v + 1);
    setStatusNotice('已明确延期至 2026-12-29，将在次日晨报唯一承接，不产生重复工作项。');
  };

  const handleConvertSignalOnce = () => {
    if (signalConvertedTodoId) {
      setStatusNotice(
        `同源信号已对应唯一待办 ${signalConvertedTodoId}，重复点击不会重复建单。`,
      );
      return;
    }
    const createdId = 'todo_signal_supplier_quote';
    setSignalConvertedTodoId(createdId);
    setStatusNotice(
      `已将新信号转为唯一待办（${createdId}），未触发自动派发。`,
    );
  };

  const handleGenerateEveningBrief = () => {
    setActivePeriod('evening');
    setEveningGenerated(true);
    setItems((prev) => {
      const updated = prev.map((item, idx) => {
        if (idx === 0) {
          return { ...item, decisionStatus: 'signed_off' as const };
        }
        if (idx === 1) {
          return {
            ...item,
            decisionStatus: 'awaiting_evidence' as const,
            ownerLabel: '林财务',
          };
        }
        return {
          ...item,
          decisionStatus: 'deferred' as const,
          deferredUntilDate: '2026-12-29',
        };
      });
      const hasAdhoc = updated.some((i) => i.itemId === 'adhoc-alert');
      if (hasAdhoc) return updated;
      return [
        ...updated,
        {
          itemId: 'adhoc-alert',
          title: '晚间临时告警：沙箱工作节点延迟升高',
          categoryLabel: '临时告警',
          tone: 'bad',
          summary: '独立保留处理状态，未结案前跨日不会自动消失。',
          deepLinkHref: '/inbox',
          decisionStatus: 'unresolved_alert',
          ownerLabel: '值守负责人',
          isAdhoc: true,
        },
      ];
    });
    setStatusNotice(
      '已手动生成今日夜报并完成早晚对照：原三项与晚间新增临时告警分列，次日仅承接仍需处理事项（0 重复建单）。',
    );
  };

  const originalItems = items.filter((i) => !i.isAdhoc);
  const adhocItems = items.filter((i) => i.isAdhoc);
  const carryoverItems = items.filter((i) => i.decisionStatus !== 'signed_off');

  return (
    <div
      data-testid="daily-brief-panel"
      style={{ display: 'grid', gap: 16, minWidth: 0 }}
    >
      <Card
        title={activePeriod === 'morning' ? '今日晨报（手动只读核对）' : '今日夜报与早晚对照'}
        subtitle={`${businessDate} · ${timezone} · v${briefVersion}`}
        pretty
      >
        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          <Badge tone="good">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>仅手动只读核对 · 零后台定时派发</span>
          </Badge>
          <Badge tone={isPartialReady ? 'warn' : 'info'}>
            {activePeriod === 'morning' ? (
              <Sun size={13} aria-hidden="true" />
            ) : (
              <Moon size={13} aria-hidden="true" />
            )}
            <span data-testid="daily-brief-readiness">
              {isPartialReady ? '部分就绪（存在未同步来源）' : '来源齐备'}
            </span>
          </Badge>
        </div>

        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          {sources.map((src) => (
            <Badge
              key={src.sourceId}
              tone={
                src.syncState === 'synced'
                  ? 'neutral'
                  : src.syncState === 'pending_sync'
                    ? 'warn'
                    : 'bad'
              }
            >
              <Clock size={12} aria-hidden="true" />
              <span>
                {src.label}：
                {src.syncState === 'synced'
                  ? `已同步 ${src.syncedAt}`
                  : '未同步（不代表无日程）'}
              </span>
            </Badge>
          ))}
        </div>

        <div className="notice soft" role="status" style={{ marginBottom: 12 }}>
          <span>{statusNotice}</span>
        </div>

        <div className="h wrap" style={{ gap: 10 }}>
          {isPartialReady && (
            <Button
              variant="primary"
              data-testid="daily-sync-calendar-btn"
              style={{ minHeight: 44 }}
              onClick={handleSyncCalendarRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>补齐合成日历并刷新晨报</span>
            </Button>
          )}
          <Button
            data-testid="daily-convert-signal-btn"
            style={{ minHeight: 44 }}
            onClick={handleConvertSignalOnce}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>
              {signalConvertedTodoId
                ? `信号已转唯一待办 (${signalConvertedTodoId})`
                : '将新信号转为待办（去重）'}
            </span>
          </Button>
          <Button
            variant={eveningGenerated ? 'default' : 'primary'}
            data-testid="daily-generate-evening-btn"
            style={{ minHeight: 44 }}
            onClick={handleGenerateEveningBrief}
          >
            <Moon size={14} aria-hidden="true" />
            <span>手动生成夜报并核对次日承接</span>
          </Button>
        </div>
      </Card>

      {calendarConflicts.length > 0 && (
        <Card title="日程时段冲突提示（只读）" subtitle="收到变更依据前持续保留">
          <div style={{ display: 'grid', gap: 8 }}>
            {calendarConflicts.map((conf) => (
              <div
                key={conf.conflictId}
                className="notice warn"
                data-testid="daily-calendar-conflict"
              >
                <CalendarClock size={16} aria-hidden="true" />
                <div className="grow">
                  <strong>
                    时段重叠（{conf.windowLabel}）：{conf.titleA} 与 {conf.titleB}
                  </strong>
                  <div>仅提示待人工调整，不会修改外部日历或自动发送会议邀请。</div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card
        title="今日原始核对事项"
        subtitle={`共 ${originalItems.length} 项`}
      >
        <div style={{ display: 'grid', gap: 10 }}>
          {originalItems.map((item) => (
            <article
              key={item.itemId}
              className="rowbox"
              data-testid={`daily-item-${item.itemId}`}
            >
              <div style={{ display: 'grid', gap: 8 }}>
                <div className="h wrap" style={{ gap: 6 }}>
                  <Badge tone={item.tone}>{item.categoryLabel}</Badge>
                  <Badge
                    tone={
                      item.decisionStatus === 'signed_off'
                        ? 'good'
                        : item.decisionStatus === 'deferred'
                          ? 'warn'
                          : 'info'
                    }
                  >
                    {item.decisionStatus === 'pending' && '待确认'}
                    {item.decisionStatus === 'prioritized' && '今日优先处理'}
                    {item.decisionStatus === 'deferred' &&
                      `已延期至 ${item.deferredUntilDate ?? '次日'}`}
                    {item.decisionStatus === 'signed_off' && '已签收完成'}
                    {item.decisionStatus === 'awaiting_evidence' &&
                      `待补证（负责人：${item.ownerLabel ?? '待指定'}）`}
                  </Badge>
                </div>

                <h3 style={{ fontSize: 15 }}>{item.title}</h3>
                <p style={{ fontSize: 13 }}>{item.summary}</p>

                <div className="h wrap" style={{ gap: 8 }}>
                  <Link
                    href={item.deepLinkHref}
                    className="btn"
                    style={{ minHeight: 44 }}
                  >
                    <span>查看原事项与依据</span>
                    <ArrowRight size={14} aria-hidden="true" />
                  </Link>
                  {item.decisionStatus !== 'signed_off' && (
                    <>
                      <Button
                        style={{ minHeight: 44 }}
                        onClick={() => handlePrioritizeItem(item.itemId)}
                      >
                        今日优先处理
                      </Button>
                      <Button
                        style={{ minHeight: 44 }}
                        onClick={() => handleDeferItem(item.itemId)}
                      >
                        延至明日
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </article>
          ))}
        </div>
      </Card>

      {eveningGenerated && (
        <Card
          title="晚间新增临时事项与次日唯一承接"
          subtitle={`承接 ${carryoverItems.length} 项 · 跨日零重复建单`}
        >
          <div style={{ display: 'grid', gap: 10 }}>
            {adhocItems.map((adhoc) => (
              <div
                key={adhoc.itemId}
                className="notice warn"
                data-testid="daily-adhoc-alert"
              >
                <div className="grow">
                  <strong>{adhoc.title}</strong>
                  <div>{adhoc.summary}</div>
                </div>
              </div>
            ))}

            <div className="notice soft" data-testid="daily-carryover-summary">
              <span>
                次日晨报将仅承接仍需处理的 {carryoverItems.length}{' '}
                项（延期事项附目标日期、待补证附负责人、未决告警与未核费用跨日保留），并按来源唯一键去重，保证零重复工作项。
              </span>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
