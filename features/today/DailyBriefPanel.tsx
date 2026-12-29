'use client';

import { useId, useState } from 'react';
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
import {
  ADHOC_ALERT,
  describeBriefDecision,
  formatBusinessDate,
  INITIAL_BRIEF_DAY,
  MORNING_ITEMS,
  nextBusinessDate,
  projectCarryover,
  SIGNAL_TODO_ID,
  updateBriefDays,
  type BriefAction,
  type BriefDay,
  type BriefDecision,
  type BriefItem,
} from './dailyBriefPreview';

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

const CALENDAR_CONFLICT = {
  titleA: '客户交付方案内部评审',
  titleB: '华东商机复盘例会',
  windowLabel: '10:30 - 11:00',
};

const actionStyle = { minHeight: 44, maxWidth: '100%' };

function EvidenceLink({ href }: { href: string }) {
  return (
    <Link href={href} prefetch={false} className="btn" style={actionStyle}>
      <span>查看原事项与依据</span>
      <ArrowRight size={14} aria-hidden="true" />
    </Link>
  );
}

function BriefItemRow({
  item,
  morning,
  evening,
  isEvening,
  canDefer,
  dispatch,
}: {
  item: BriefItem;
  morning?: BriefDecision;
  evening?: BriefDecision;
  isEvening: boolean;
  canDefer: boolean;
  dispatch: (action: BriefAction) => void;
}) {
  const itemId = item.itemId;
  const ownerId = useId();
  const [ownerDraft, setOwnerDraft] = useState<string>();
  const owner = ownerDraft ?? (evening?.status === 'awaiting_evidence' ? evening.owner : item.ownerLabel);
  const unverifiedCost = item.kind === 'unreconciled_cost';

  return (
    <article className="rowbox" data-testid={`daily-item-${itemId}`}>
      <div style={{ display: 'grid', gap: 8 }}>
        <div className="h wrap" style={{ gap: 6 }}>
          <Badge tone={item.tone}>{item.categoryLabel}</Badge>
          <Badge tone={morning?.status === 'deferred' ? 'warn' : 'info'}>
            晨报：{describeBriefDecision(morning)}
          </Badge>
          {isEvening && (
            <Badge tone={evening?.status === 'signed_off' ? 'good' : 'info'}>
              夜报：{describeBriefDecision(evening)}
            </Badge>
          )}
        </div>
        <h3 style={{ fontSize: 15 }}>{item.title}</h3>
        <p style={{ fontSize: 13 }}>{item.summary}</p>
        <div className="h wrap" style={{ gap: 8 }}>
          <EvidenceLink href={item.deepLinkHref} />
          {isEvening ? (
            <Button
              disabled={unverifiedCost}
              style={actionStyle}
              onClick={() => dispatch({ type: 'sign_off', itemId })}
            >
              签收完成
            </Button>
          ) : (
            <Button style={actionStyle} onClick={() => dispatch({ type: 'prioritize', itemId })}>
              今日优先处理
            </Button>
          )}
          <Button
            disabled={!canDefer}
            style={actionStyle}
            onClick={() => dispatch({ type: 'defer', itemId })}
          >
            延至明日
          </Button>
        </div>
        {isEvening && (
          <>
            {unverifiedCost && <small>费用仍待核对，将继续列入次日承接。</small>}
            <form
              style={{ display: 'grid', gap: 6 }}
              onSubmit={(event) => {
                event.preventDefault();
                dispatch({ type: 'await_evidence', itemId, owner });
                setOwnerDraft(undefined);
              }}
            >
              <label htmlFor={ownerId}>补证负责人</label>
              <div className="h wrap" style={{ gap: 8 }}>
                <input
                  id={ownerId}
                  required
                  value={owner}
                  onChange={(event) => setOwnerDraft(event.currentTarget.value)}
                  style={{
                    ...actionStyle,
                    flex: '1 1 9rem',
                    minWidth: 0,
                    border: '1px solid var(--stroke)',
                    borderRadius: 9,
                    padding: '8px 10px',
                    fontSize: 16,
                  }}
                />
                <Button type="submit" disabled={!owner.trim()} style={actionStyle}>
                  待补证
                </Button>
              </div>
            </form>
          </>
        )}
      </div>
    </article>
  );
}

export function DailyBriefPanel({
  businessDate,
  timezone = 'Asia/Shanghai',
}: DailyBriefPanelProps) {
  const date = businessDate ?? formatBusinessDate(new Date(), timezone);
  const tomorrow = nextBusinessDate(date);
  const [days, setDays] = useState<ReadonlyMap<string, BriefDay>>(() => new Map());
  const day = days.get(date) ?? INITIAL_BRIEF_DAY;
  const { eveningGenerated } = day;
  const dispatch = (action: BriefAction) => setDays((previous) => updateBriefDays(previous, date, action));

  const sources = INITIAL_SOURCES.map((source) =>
    source.sourceId === 'src_calendar_synthetic' && day.calendarSynced
      ? { ...source, syncState: 'synced' as const, syncedAt: '08:42' }
      : source,
  );
  const isPartialReady = sources.some((source) => source.syncState === 'pending_sync');
  const carryoverItems = projectCarryover(day, date);

  return (
    <div
      data-testid="daily-brief-panel"
      style={{ display: 'grid', gap: 16, minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <Card
        title={eveningGenerated ? '今日夜报与早晚对照' : '今日晨报（手动核对）'}
        subtitle={`${date} · ${timezone} · v${day.version}`}
        pretty
      >
        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          <Badge tone="good">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>合成数据 · 本地预览</span>
          </Badge>
          <Badge tone={isPartialReady ? 'warn' : 'info'}>
            {eveningGenerated ? (
              <Moon size={13} aria-hidden="true" />
            ) : (
              <Sun size={13} aria-hidden="true" />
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
          <span>{day.notice}</span>
        </div>
        <p style={{ marginBottom: 12 }}>决定仅保留在当前页面，刷新后清空。</p>

        <div className="h wrap" style={{ gap: 10 }}>
          {isPartialReady && (
            <Button
              variant="primary"
              data-testid="daily-sync-calendar-btn"
              style={actionStyle}
              onClick={() => dispatch({ type: 'sync_calendar' })}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>补齐合成日历并刷新晨报</span>
            </Button>
          )}
          <Button
            data-testid="daily-convert-signal-btn"
            style={actionStyle}
            onClick={() => dispatch({ type: 'convert_signal' })}
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>
              {day.signalConverted
                ? `信号待办预览（${SIGNAL_TODO_ID}）`
                : '将新信号转为待办（去重）'}
            </span>
          </Button>
          <Button
            variant={eveningGenerated ? 'default' : 'primary'}
            data-testid="daily-generate-evening-btn"
            style={actionStyle}
            onClick={() => dispatch({ type: 'generate_evening' })}
          >
            <Moon size={14} aria-hidden="true" />
            <span>{eveningGenerated ? '重新生成夜报' : '手动生成夜报并核对次日承接'}</span>
          </Button>
        </div>
      </Card>

      {day.calendarSynced && (
        <Card title="日程时段冲突提示（只读）" subtitle="收到变更依据前持续保留">
          <div className="notice warn" data-testid="daily-calendar-conflict">
            <CalendarClock size={16} aria-hidden="true" />
            <div className="grow">
              <strong>
                时段重叠（{CALENDAR_CONFLICT.windowLabel}）：{CALENDAR_CONFLICT.titleA} 与 {CALENDAR_CONFLICT.titleB}
              </strong>
              <div>日程调整及邀请由人员在日历中处理。</div>
            </div>
          </div>
        </Card>
      )}

      <Card title="今日原始核对事项" subtitle={`共 ${MORNING_ITEMS.length} 项`}>
        <div style={{ display: 'grid', gap: 10 }}>
          {MORNING_ITEMS.map((item) => (
            <BriefItemRow
              key={`${date}:${item.itemId}`}
              item={item}
              morning={day.morningDecisions[item.itemId]}
              evening={day.eveningDecisions[item.itemId]}
              isEvening={eveningGenerated}
              canDefer={tomorrow !== null}
              dispatch={dispatch}
            />
          ))}
        </div>
      </Card>

      {eveningGenerated && (
        <>
          <Card title="晚间新增临时事项">
            <div className="notice warn" data-testid="daily-adhoc-alert">
              <div className="grow" style={{ display: 'grid', gap: 8 }}>
                <Badge tone={ADHOC_ALERT.tone}>未决告警</Badge>
                <strong>{ADHOC_ALERT.title}</strong>
                <div>{ADHOC_ALERT.summary}</div>
                <div>负责人：{ADHOC_ALERT.ownerLabel}</div>
                <div>
                  <EvidenceLink href={ADHOC_ALERT.deepLinkHref} />
                </div>
              </div>
            </div>
          </Card>

          <Card title="次日承接预览" subtitle={tomorrow ?? undefined}>
            <div className="notice soft" data-testid="daily-carryover-summary">
              <span>
                {tomorrow
                  ? `来自 ${date} 夜报，共 ${carryoverItems.length} 项未完事项。`
                  : '业务日期无效，无法计算次日承接。'}
              </span>
            </div>
            {carryoverItems.length > 0 && (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {carryoverItems.map(({ item, date: targetDate, owner, status }) => (
                  <li
                    key={item.itemId}
                    className="rowbox"
                    data-testid={`daily-carryover-item-${item.itemId}`}
                  >
                    <div style={{ display: 'grid', gap: 8 }}>
                      <div className="h wrap" style={{ gap: 6 }}>
                        <strong>{item.title}</strong>
                        <Badge tone={item.tone}>{status}</Badge>
                        {item.kind === 'unreconciled_cost' && <Badge tone="warn">费用待核</Badge>}
                      </div>
                      <div className="h wrap" style={{ gap: 8 }}>
                        <span>目标日期：<time dateTime={targetDate}>{targetDate}</time></span>
                        <span>负责人：{owner}</span>
                      </div>
                      <p>依据：{item.summary}</p>
                      <div>
                        <EvidenceLink href={item.deepLinkHref} />
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
