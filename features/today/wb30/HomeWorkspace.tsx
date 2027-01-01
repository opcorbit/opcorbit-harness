'use client';

import {
  ArrowLeft, ArrowRight, ArrowUpRight, CalendarDays, ChevronRight, CircleHelp, Clock,
  Expand, FileText, Folder, Info, Loader, MessageCircle, Minimize2, Sparkles, Table2, X,
} from 'lucide-react';
import { Children, cloneElement, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type {
  HomeAgendaItem, HomeDecisionDetail, HomeDecisionOriginal, HomeDecisionSummary, HomeInboxFilter,
  HomeInboxItem, HomePage, HomePanel, HomeResource, HomeTaskFilter, HomeVerifiedOriginalSource,
  HomeWorkItem, HomeWorkspaceProps,
} from './types';
import styles from './home.module.css';

function isNonEmptyCoordinate(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Resolves a server-verified original message pointer for a decision card (closes F2).
 * Returns `null` unless `original.verified === true`, a complete `(id, botId, conversationId, messageId)`
 * coordinate is present, and any bound `decisionVersion` matches the card's active revision.
 */
export function resolveVerifiedOriginalSource(
  original: HomeDecisionOriginal | undefined,
  decisionRevision?: number,
): HomeVerifiedOriginalSource | null {
  if (!original || original.verified !== true) {
    return null;
  }
  if (
    original.decisionVersion !== undefined &&
    decisionRevision !== undefined &&
    original.decisionVersion !== decisionRevision
  ) {
    return null;
  }
  const candidate = original.originalSource ?? original.source;
  if (!candidate) {
    return null;
  }
  if (
    !isNonEmptyCoordinate(candidate.id) ||
    !isNonEmptyCoordinate(candidate.botId) ||
    !isNonEmptyCoordinate(candidate.conversationId) ||
    !isNonEmptyCoordinate(candidate.messageId)
  ) {
    return null;
  }
  return {
    ...candidate,
    botId: candidate.botId,
    conversationId: candidate.conversationId,
    messageId: candidate.messageId,
  };
}

const pageTitles: Record<HomePage, string> = {
  overview: '工作概览', inbox: '收件箱', tasks: '我的待办', calendar: '日程', favorites: '收藏', recent: '最近访问',
};

const inboxFilters: ReadonlyArray<{ id: HomeInboxFilter; label: string }> = [
  { id: 'all', label: '全部' }, { id: 'unread', label: '未读' },
  { id: 'pending', label: '待决定' }, { id: 'deferred', label: '已暂缓' },
];
const taskFilters: ReadonlyArray<{ id: HomeTaskFilter; label: string }> = [
  { id: 'all', label: '全部' }, { id: 'today', label: '今天到期' },
];

const decisionLabels: Record<HomeDecisionSummary['state'], string> = {
  pending: '待我决定', needs_evidence: '待补证', deferred: '已暂缓', verifying: '答复待核', resolved: '已处理',
};

const workIcons = { conversation: MessageCircle, result: FileText, run: Loader, work: Folder, decision: CircleHelp };
const evidenceIcons = { table: Table2, calendar: CalendarDays, file: FileText };

function isPending(item: HomeInboxItem): item is HomeDecisionSummary {
  return item.kind === 'decision' && (item.state === 'pending' || item.state === 'needs_evidence');
}

function useAction() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function run(action: () => void | Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return { busy, failed, run };
}

function ActionError({ children }: { children: ReactNode }) {
  return (
    <p
      className={styles.error}
      role="alert"
      aria-label={typeof children === 'string' ? children : undefined}
    >
      {children}
    </p>
  );
}

function Resource<T>({ value, retry, children }: {
  value: HomeResource<T>;
  retry?: () => void;
  children: (data: T) => ReactNode;
}) {
  if (value.status === 'loading') return <p className={styles.message} role="status">正在加载…</p>;
  if (value.status === 'error') return (
    <div className={styles.message}>
      <ActionError>{value.message || '加载失败，请稍后重试。'}</ActionError>
      {retry && <button className={styles.link} onClick={retry}>重试</button>}
    </div>
  );
  return children(value.data);
}

function DecisionCard({ decision, count, deferred, onOpen, onList, onDefer, deferLabel }: {
  decision: HomeDecisionSummary;
  count: number;
  deferred: number;
  onOpen: (trigger?: HTMLElement) => void;
  onList: (filter: HomeInboxFilter) => void;
  onDefer?: () => void | Promise<void>;
  deferLabel: string;
}) {
  const action = useAction();
  return (
    <section className={styles.featured} aria-label="首要决定">
      <div className={styles.split}>
        <div className={styles.decisionMeta}>
          <strong><CircleHelp />{decisionLabels[decision.state]}</strong>
          {(decision.projectLabel || decision.dueLabel) && (
            <span className={styles.meta}>{[decision.projectLabel, decision.dueLabel].filter(Boolean).join(' · ')}</span>
          )}
        </div>
        <button className={styles.link} onClick={() => onList('pending')}>全部 {count} 件 <ChevronRight /></button>
      </div>
      <h2>{decision.title}</h2>
      <p>{decision.summary}</p>
      <div className={styles.actions}>
        <button className={styles.primary} onClick={e => onOpen(e.currentTarget)}>
          {decision.state === 'needs_evidence' ? '查看缺少的依据' : '查看并决定'} <ArrowRight />
        </button>
        {onDefer && (
          <button className={styles.link} disabled={action.busy} onClick={() => void action.run(onDefer)}>
            <Clock /> {action.busy ? '正在暂缓…' : deferLabel}
          </button>
        )}
        {deferred > 0 && <button className={styles.link} onClick={() => onList('deferred')}>已暂缓 {deferred} 件</button>}
      </div>
      {action.failed && <ActionError>无法暂缓，请重试。</ActionError>}
    </section>
  );
}

function AgendaRow({ item, open, setDone, canShowCompletion }: {
  item: HomeAgendaItem;
  open: HomeWorkspaceProps['onOpenItem'];
  setDone?: HomeWorkspaceProps['onSetTaskDone'];
  canShowCompletion: boolean;
}) {
  const action = useAction();
  const [completion, setCompletion] = useState(false);
  const showCompletion = completion && item.kind === 'task' && item.done;

  useEffect(() => {
    if (!showCompletion) return;
    const timer = window.setTimeout(() => setCompletion(false), 3000);
    return () => window.clearTimeout(timer);
  }, [showCompletion]);

  function changeDone(done: boolean) {
    if (item.kind !== 'task' || !setDone || item.done === done) return;
    void action.run(async () => {
      await setDone(item, done);
      if (canShowCompletion) setCompletion(done);
    });
  }

  return (
    <li className={styles.row}>
      <div className={styles.agendaLine}>
        <span className={styles.time}>{item.time ?? '未定'}</span>
        {item.kind === 'event' ? (
          <span className={styles.calendarIcon}><CalendarDays aria-hidden="true" /></span>
        ) : (
          <input className={styles.check} type="checkbox" checked={item.done} disabled={!setDone || action.busy}
            aria-label={`${item.done ? '撤销完成' : '完成'} · ${item.title}`}
            onChange={() => changeDone(!item.done)} />
        )}
        <button className={styles.rowLink} onClick={() => open(item.source ?? item)}>
          <span className={item.kind === 'task' && item.done ? styles.done : undefined}>{item.title}</span>
          {item.meta && <span className={styles.rowMeta}>{item.meta}</span>}
          <ChevronRight />
        </button>
      </div>
      {showCompletion && (
        <div className={styles.completionNotice}>
          <span role="status">已完成任务</span><span aria-hidden="true">·</span>
          <button className={styles.accentLink} disabled={action.busy || !setDone} onClick={() => changeDone(false)}>撤销</button>
          <button className={styles.iconButton} aria-label="关闭完成提示" onClick={() => setCompletion(false)}><X /></button>
        </div>
      )}
      {action.failed && <ActionError>无法更新待办，请重试。</ActionError>}
    </li>
  );
}

function AgendaRows({ items, props, groupDays = false }: {
  items: readonly HomeAgendaItem[];
  props: HomeWorkspaceProps;
  groupDays?: boolean;
}) {
  if (!items.length) return <p className={styles.message}>暂无安排。</p>;
  const sorted = [...items].sort((a, b) => a.day.localeCompare(b.day) || (a.time ?? '24:00').localeCompare(b.time ?? '24:00'));
  return (
    <ul className={styles.rows}>
      {sorted.map((item, index) => (
        <AgendaGroup key={JSON.stringify([item.kind, item.id])}
          item={item} showDay={groupDays && sorted[index - 1]?.day !== item.day} props={props} />
      ))}
    </ul>
  );
}

function AgendaGroup({ item, showDay, props }: { item: HomeAgendaItem; showDay: boolean; props: HomeWorkspaceProps }) {
  return <>
    {showDay && <li className={styles.day}>{item.day === props.today ? '今天 · ' : ''}{item.day}</li>}
    <AgendaRow item={item} open={props.onOpenItem} setDone={props.onSetTaskDone} canShowCompletion={props.page !== 'calendar'} />
  </>;
}

function WorkRows({ items, open, emptyMessage = '暂无记录。' }: {
  items: readonly HomeWorkItem[];
  open: HomeWorkspaceProps['onOpenItem'];
  emptyMessage?: string;
}) {
  if (!items.length) return <p className={styles.message}>{emptyMessage}</p>;
  return (
    <ul className={styles.rows}>
      {items.map(item => {
        const Glyph = workIcons[item.kind];
        const subtitle = item.meta ?? [item.botName, item.spaceLabel].filter(Boolean).join(' · ');
        return (
          <li className={styles.row} key={JSON.stringify([item.kind, item.id])}>
            <button className={styles.workLine} onClick={() => open(item)}>
              <span className={styles.workIcon} data-kind={item.kind}><Glyph aria-hidden="true" /></span>
              <span className={styles.workText}>
                <span className={styles.workTitle}>{item.title}</span>
                {subtitle && <span className={styles.rowMeta}>{subtitle}</span>}
              </span>
              {item.status && <span className={styles.badge} data-tone={item.status.tone}>{item.status.label}</span>}
              <ChevronRight />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Overview({ props }: { props: HomeWorkspaceProps }) {
  const { inbox, agenda, activeTasks, today, localHour, displayName } = props;
  const agendaHeading = useId();
  const activeTasksHeading = useId();
  const workHeading = useId();
  const pending = inbox.status === 'ready' ? inbox.data.filter(isPending) : [];
  const deferred = inbox.status === 'ready' ? inbox.data.filter(item => item.kind === 'decision' && item.state === 'deferred').length : 0;
  const due = agenda.status === 'ready' ? agenda.data.filter(item => item.kind === 'task' && item.day === today && !item.done).length : undefined;
  const summary = inbox.status === 'ready'
    ? pending.length ? `${pending.length} 件待决定` : '没有待决定'
    : inbox.status === 'loading' ? '待决定加载中' : '待决定加载失败';
  const dueSummary = due === undefined
    ? agenda.status === 'loading' ? '今日待办加载中' : '今日待办加载失败'
    : due ? `${due} 项待办今天到期` : '今天没有到期待办';
  const greeting = localHour < 6 ? '夜深了' : localHour < 12 ? '早上好' : localHour < 18 ? '下午好' : '晚上好';
  const main = pending[0];
  const agendaSection = (
    <section
      className={activeTasks ? `${styles.section} ${styles.pairCard}` : styles.section}
      aria-labelledby={agendaHeading}
      data-testid={activeTasks ? 'home-agenda-section' : undefined}
    >
      <div className={styles.split}>
        <h2 id={agendaHeading}>今日安排</h2>
        <button className={styles.link} onClick={() => props.onNavigate('calendar')}>查看日程 <ChevronRight /></button>
      </div>
      <Resource value={agenda} retry={props.onRetry && (() => props.onRetry?.('agenda'))}>
        {items => <AgendaRows items={items.filter(item => item.day === today)} props={props} />}
      </Resource>
    </section>
  );
  return (
    <>
      <section className={styles.hero} aria-label="今日摘要">
        <div className={styles.landscape} aria-hidden="true" />
        {(props.briefByline || props.briefUpdatedLabel) && <div className={styles.byline}>
          {props.briefByline && <><span className={styles.sparkle}><Sparkles /></span><strong>{props.briefByline}</strong></>}
          {props.briefUpdatedLabel && <span>{props.briefUpdatedLabel}</span>}
        </div>}
        <h1>{greeting}{displayName && `，${displayName}`}</h1>
        <div className={styles.summary}>
          {inbox.status === 'ready'
            ? <button onClick={() => props.onNavigate('inbox', 'pending')}>{summary}</button>
            : <span>{summary}</span>}
          <span>，</span>
          {agenda.status === 'ready'
            ? <button onClick={() => props.onNavigate('tasks', 'today')}>{dueSummary}</button>
            : <span>{dueSummary}</span>}
          <span>。</span>
          {props.onOpenBrief && <button className={styles.briefLink} onClick={e => props.onOpenBrief?.(e.currentTarget)}>查看晨报 <ChevronRight /></button>}
        </div>
      </section>

      <Resource value={inbox} retry={props.onRetry && (() => props.onRetry?.('inbox'))}>
        {() => main ? (
          <DecisionCard key={JSON.stringify([main.id, main.revision, main.policyEpoch])}
            decision={main} count={pending.length} deferred={deferred}
            onList={filter => props.onNavigate('inbox', filter)} onOpen={trigger => props.onOpenDecision(main, trigger)}
            deferLabel={props.deferLabel ?? '稍后处理'}
            onDefer={main.canDefer !== false && props.onSetDeferred ? () => props.onSetDeferred?.(main, true) : undefined} />
        ) : deferred > 0 ? (
          <button className={styles.deferredLink} onClick={() => props.onNavigate('inbox', 'deferred')}>查看已暂缓的 {deferred} 件决定 <ChevronRight /></button>
        ) : null}
      </Resource>

      {activeTasks ? (
        <div className={styles.overviewPair} data-testid="home-overview-pair">
          {agendaSection}
          <section className={`${styles.section} ${styles.pairCard}`} aria-labelledby={activeTasksHeading} data-testid="home-active-tasks">
            <div className={styles.split}>
              <h2 id={activeTasksHeading}>后台进行中任务</h2>
              {activeTasks.status === 'ready' && activeTasks.data.length > 0 && (
                <span className={styles.taskCount}>{activeTasks.data.length} 项</span>
              )}
            </div>
            <Resource value={activeTasks} retry={props.onRetry && (() => props.onRetry?.('activeTasks'))}>
              {items => items.length === 0 && props.activeTasksLoading ? (
                <p className={styles.message} role="status">正在同步后台任务状态…</p>
              ) : items.length === 0 && props.activeTasksError ? (
                <div className={styles.message}>
                  <ActionError>{props.activeTasksError}</ActionError>
                  {props.onRetry && <button className={styles.link} onClick={() => props.onRetry?.('activeTasks')}>重试</button>}
                </div>
              ) : (
                <>
                  <WorkRows items={items} open={props.onOpenItem} emptyMessage="当前无后台运行中任务" />
                  {items.length > 0 && props.activeTasksError && (
                    <div className={styles.split}>
                      <ActionError>部分任务或状态同步失败，可重试刷新。</ActionError>
                      {props.onRetry && <button className={styles.link} onClick={() => props.onRetry?.('activeTasks')}>重试</button>}
                    </div>
                  )}
                </>
              )}
            </Resource>
          </section>
        </div>
      ) : agendaSection}

      <section className={styles.section} aria-labelledby={workHeading}>
        <div className={styles.split}>
          <h2 id={workHeading}>继续工作</h2>
          <button className={styles.link} onClick={() => props.onNavigate('recent')}>最近访问 <ChevronRight /></button>
        </div>
        <Resource value={props.continuations} retry={props.onRetry && (() => props.onRetry?.('continuations'))}>
          {items => <WorkRows items={items} open={props.onOpenItem} />}
        </Resource>
      </section>
    </>
  );
}

function FilterTabs<T extends string>({ label, tabs, filter, select, children }: {
  label: string;
  tabs: ReadonlyArray<{ id: T; label: string }>;
  filter: T;
  select: (filter: T) => void;
  children: ReactNode;
}) {
  const prefix = useId();
  return (
    <>
      <div className={styles.filters} role="tablist" aria-label={label}>
        {tabs.map(({ id, label: tabLabel }, index) => (
          <button key={id} className={styles.filter} role="tab" id={`${prefix}-tab-${id}`}
            aria-controls={`${prefix}-panel-${id}`} aria-selected={filter === id} tabIndex={filter === id ? 0 : -1}
            onClick={() => select(id)} onKeyDown={event => {
              const destinations: Partial<Record<string, number>> = {
                ArrowLeft: (index + tabs.length - 1) % tabs.length,
                ArrowRight: (index + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              };
              const next = destinations[event.key];
              const target = next === undefined ? undefined : tabs[next];
              if (!target) return;
              event.preventDefault();
              event.currentTarget.ownerDocument.getElementById(`${prefix}-tab-${target.id}`)?.focus();
              select(target.id);
            }}>{tabLabel}</button>
        ))}
      </div>
      {tabs.map(({ id }) => (
        <div key={id} role="tabpanel" id={`${prefix}-panel-${id}`} aria-labelledby={`${prefix}-tab-${id}`}
          hidden={filter !== id} tabIndex={filter === id ? 0 : undefined}>
          {filter === id && children}
        </div>
      ))}
    </>
  );
}

function Inbox({ props }: { props: HomeWorkspaceProps }) {
  const filter = props.inboxFilter ?? 'all';
  return (
    <FilterTabs label="筛选收件箱" tabs={inboxFilters} filter={filter} select={id => props.onNavigate('inbox', id)}>
      <Resource value={props.inbox} retry={props.onRetry && (() => props.onRetry?.('inbox'))}>
        {items => {
          const matches = items.filter(item => filter === 'all' ||
            (filter === 'unread' && item.unread === true) ||
            (filter === 'pending' && isPending(item)) ||
            (filter === 'deferred' && item.kind === 'decision' && item.state === 'deferred'));
          if (!matches.length) return <p className={styles.message}>此筛选下暂无事项。</p>;
          return <ul className={styles.rows}>{matches.map(item => (
            <li className={styles.row} key={JSON.stringify([item.kind, item.id])}>
              <button className={styles.inboxLine} onClick={e => item.kind === 'decision' ? props.onOpenDecision(item, e.currentTarget) : props.onOpenItem(item)}>
                <span>
                  <strong>{item.title}</strong>
                  {item.summary && <span className={styles.inboxSummary}>{item.summary}</span>}
                </span>
                <span className={styles.inboxStatus}>
                  {item.unread === true && <span className={styles.badge}>未读</span>}
                  {item.kind === 'decision' && <span className={styles.badge}>{item.statusLabel ?? decisionLabels[item.state]}</span>}
                </span>
                <ChevronRight />
              </button>
            </li>
          ))}</ul>;
        }}
      </Resource>
    </FilterTabs>
  );
}

function Secondary({ props }: { props: HomeWorkspaceProps }) {
  const { page } = props;
  return (
    <>
      <button className={styles.link} onClick={() => props.onNavigate('overview')}><ArrowLeft /> 工作概览</button>
      <h1 className={styles.pageTitle}>{pageTitles[page]}</h1>
      {page === 'inbox' && <Inbox props={props} />}
      {page === 'tasks' && (
        <FilterTabs label="筛选待办" tabs={taskFilters} filter={props.taskFilter ?? 'all'} select={id => props.onNavigate('tasks', id)}>
          <Resource value={props.agenda} retry={props.onRetry && (() => props.onRetry?.('agenda'))}>
            {items => <AgendaRows groupDays items={items.filter(item => item.kind === 'task' && (props.taskFilter !== 'today' || item.day === props.today))} props={props} />}
          </Resource>
        </FilterTabs>
      )}
      {page === 'calendar' && (
        <Resource value={props.agenda} retry={props.onRetry && (() => props.onRetry?.('agenda'))}>
          {items => <AgendaRows groupDays items={items} props={props} />}
        </Resource>
      )}
      {(page === 'favorites' || page === 'recent') && (
        <Resource value={props[page]} retry={props.onRetry && (() => props.onRetry?.(page))}>
          {items => <WorkRows items={items} open={props.onOpenItem} />}
        </Resource>
      )}
    </>
  );
}

type DecisionPanel = Extract<HomePanel, { kind: 'decision' }>;

function DecisionBody({ panel, summary, detail, props }: {
  panel: DecisionPanel;
  summary: HomeDecisionSummary;
  detail: HomeDecisionDetail;
  props: HomeWorkspaceProps;
}) {
  const [optionId, setOption] = useState<string>();
  const confirm = useAction();
  const defer = useAction();
  const groupName = useId();
  const scrollRegion = useRef<HTMLDivElement>(null);
  const option = detail.options.find(candidate => candidate.id === optionId);
  const pending = summary.state === 'pending';
  const deferred = summary.state === 'deferred';
  const canChangeDeferred = deferred ? summary.canResume === true
    : summary.canDefer !== false && (pending || summary.state === 'needs_evidence');
  const mayConfirm = pending && panel.decision.revision !== undefined && !!props.onRequestConfirmation && !panel.limitation;
  const hasConfirmation = panel.confirmation != null;
  const locked = confirm.busy || defer.busy || hasConfirmation;
  const requestConfirmation = props.onRequestConfirmation;
  const description = (detail.description ?? summary.summary)?.trim();
  const originalText = detail.original?.text?.trim();
  const verifiedOriginalSource = resolveVerifiedOriginalSource(
    detail.original,
    summary.revision ?? panel.decision.revision,
  );
  const hasVerifiedOriginal = verifiedOriginalSource !== null;

  useLayoutEffect(() => {
    const region = scrollRegion.current;
    if (hasConfirmation && region) region.scrollTop = region.scrollHeight;
  }, [hasConfirmation]);

  return (
    <>
      <div className={`${styles.panelScroll} ${styles.decisionScroll}`} ref={scrollRegion}>
        <div className={styles.split}>
          <span className={styles.panelMeta}>{summary.projectLabel && <><Folder />{summary.projectLabel}</>}</span>
          {summary.dueLabel && <span className={styles.meta}>{summary.dueLabel}</span>}
        </div>
        <h3 className={styles.decisionTitle}>{summary.title}</h3>
        {description && description !== originalText && <p className={styles.panelDescription}>{description}</p>}

        {detail.original && (
          <section
            className={styles.detailSection}
            data-decision-source-status={hasVerifiedOriginal ? 'verified' : 'summary'}
          >
            <h4>{hasVerifiedOriginal ? '原始请求' : '决定摘要'}</h4>
            <div className={styles.quote}>
              <div className={styles.split}><strong>{detail.original.byline}</strong><span>{detail.original.timeLabel}</span></div>
              <blockquote>{detail.original.text}</blockquote>
              {hasVerifiedOriginal && <button className={styles.accentLink} onClick={() => {
                props.onOpenItem(verifiedOriginalSource);
              }}>定位到项目原话 <ArrowUpRight /></button>}
            </div>
          </section>
        )}

        <section className={styles.detailSection}>
          <h4>相关依据</h4>
          {detail.evidence.length ? <ul className={styles.rows}>
            {detail.evidence.map(item => {
              const Glyph = evidenceIcons[item.kind];
              return <li key={item.id}>
                <button className={styles.evidenceLine} onClick={() => props.onOpenItem(item)}>
                  <Glyph /><span>{item.label}</span><ChevronRight />
                </button>
              </li>;
            })}
          </ul> : <p className={styles.message}>暂无可查的依据。</p>}
          {detail.missingEvidence && <p className={styles.message}>{detail.missingEvidence}</p>}
        </section>

        <fieldset className={styles.options} disabled={!pending || locked}>
          <legend>你的决定</legend>
          {detail.options.map(candidate => {
            const detailId = candidate.detail ? `${groupName}-${candidate.id}-detail` : undefined;
            return (
              <label key={candidate.id} className={styles.option} data-selected={option?.id === candidate.id && pending}>
                <input
                  type="radio"
                  name={groupName}
                  value={candidate.id}
                  aria-label={candidate.label}
                  aria-describedby={detailId}
                  checked={option?.id === candidate.id && pending}
                  onChange={() => setOption(candidate.id)}
                />
                <span>{candidate.label}{candidate.detail && <small id={detailId}>{candidate.detail}</small>}</span>
              </label>
            );
          })}
          {!detail.options.length && <p className={styles.message}>暂无可选方案。</p>}
        </fieldset>
        {props.onAskAboutDecision && detail.followUpLabel &&
          <button className={styles.accentLink} onClick={() => props.onAskAboutDecision?.(panel.decision)}>
            <MessageCircle />{detail.followUpLabel}
          </button>}
        {summary.state !== 'pending' && <p className={styles.message} role="status">{summary.statusLabel ?? decisionLabels[summary.state]}</p>}
        {panel.detailSlot}
        {panel.confirmation}
      </div>
      <footer className={styles.panelFooter}>
        {detail.impact && <p className={styles.impact}><Info />{detail.impact}</p>}
        {(panel.limitation || (pending && !mayConfirm)) && <p className={styles.message}>{panel.limitation ?? (props.suppressPartialNotices || props.drawerOverlay ? '可查看详情，请在原决定中确认处理。' : '部分接入：可查看详情，确认请在宿主原决定中处理。')}</p>}
        {(confirm.failed || defer.failed) && <ActionError>{confirm.failed ? '无法进入确认，请重读决定后重试。' : '无法更新暂缓状态，请重试。'}</ActionError>}
        <div className={styles.footerButtons}>
          {props.onSetDeferred && canChangeDeferred && (
            <button className={styles.outline} disabled={locked} onClick={() => void defer.run(() => props.onSetDeferred?.(panel.decision, !deferred))}>
              {defer.busy ? '正在更新…' : deferred ? '恢复待决定' : props.deferLabel ?? '稍后处理'}
            </button>
          )}
          {pending && <button className={styles.primary} disabled={!option || !mayConfirm || locked}
            onClick={() => {
              if (option && requestConfirmation && mayConfirm && !locked) {
                void confirm.run(() => requestConfirmation({ decision: panel.decision, optionId: option.id }));
              }
            }}>{confirm.busy ? '正在打开确认…' : option?.confirmLabel ?? '确认决定'}</button>}
        </div>
      </footer>
    </>
  );
}

function DetailPanel({ panel, props, overlay }: { panel: HomePanel; props: Parameters<typeof HomeWorkspace>[0]; overlay: boolean }) {
  const replacesHeader = props.overlayTitleBar && panel.expanded && !overlay;
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const summary = panel.kind === 'decision' && props.inbox.status === 'ready'
    ? props.inbox.data.find((item): item is HomeDecisionSummary => item.kind === 'decision' &&
        item.id === panel.decision.id && item.botId === panel.decision.botId && item.projectId === panel.decision.projectId)
    : undefined;
  const stale = panel.kind === 'decision' && (panel.expired || (summary && (
    summary.revision !== panel.decision.revision || summary.policyEpoch !== panel.decision.policyEpoch
  )));
  useEffect(() => { if (overlay) closeBtnRef.current?.focus(); }, [overlay, panel.kind, panel.kind === 'decision' ? panel.decision.id : '']);
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!overlay || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.onClosePanel(); return; }
    if (event.key !== 'Tab') return;
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]',
    )].filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0);
    const first = focusable[0], last = focusable.at(-1), active = document.activeElement;
    if (!first || !last) { event.preventDefault(); return; }
    if (event.shiftKey && (active === first || !focusable.includes(active as HTMLElement))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || !event.currentTarget.contains(active))) { event.preventDefault(); first.focus(); }
  }
  return (
    <>
      {overlay && <div className={styles.backdrop} data-testid="home-drawer-backdrop" aria-hidden="true" onClick={props.onClosePanel} />}
      <aside className={styles.panel} aria-labelledby={titleId}
        role={overlay ? 'dialog' : undefined} aria-modal={overlay || undefined} onKeyDown={overlay ? handleKeyDown : undefined}>
        <div className={styles.panelHeader} data-tauri-drag-region={replacesHeader ? 'deep' : undefined}>
          <h2 id={titleId} tabIndex={-1} data-home-panel-title>{panel.kind === 'brief' ? '晨报' : '查看并决定'}</h2>
          <div className={styles.panelTools}>
            {props.onTogglePanelExpanded && <button className={styles.iconButton}
              data-tauri-drag-region={replacesHeader ? 'false' : undefined}
              aria-label={panel.expanded ? '还原右栏' : '展开右栏'} onClick={props.onTogglePanelExpanded}>
              {panel.expanded ? <Minimize2 /> : <Expand />}
            </button>}
            <button ref={closeBtnRef} className={styles.iconButton} aria-label="关闭右栏"
              data-tauri-drag-region={replacesHeader ? 'false' : undefined} onClick={props.onClosePanel}><X /></button>
          </div>
        </div>
        {panel.kind === 'brief' ? (
          <div className={styles.panelScroll}>
            <Resource value={panel.content} retry={props.onRetry && (() => props.onRetry?.('brief'))}>{content => content}</Resource>
          </div>
        ) : stale ? (
          <div className={styles.panelScroll}>
            <ActionError>此决定版本已变化或已过期，请重读最新内容。</ActionError>
            {props.onRetry && <button className={styles.outline} onClick={() => props.onRetry?.('decision')}>重读决定</button>}
          </div>
        ) : !summary ? (
          <div className={styles.panelScroll}>
            {props.inbox.status === 'loading' ? <p className={styles.message} role="status">正在核对决定…</p> :
              <ActionError>{props.inbox.status === 'error' ? '无法核对原决定。' : '此决定已不可见。'}</ActionError>}
            {props.inbox.status === 'error' && props.onRetry && <button className={styles.outline} onClick={() => props.onRetry?.('decision')}>重读决定</button>}
          </div>
        ) : (
          <Resource value={panel.content} retry={props.onRetry && (() => props.onRetry?.('decision'))}>
            {detail => <DecisionBody key={JSON.stringify([summary.id, summary.botId, summary.projectId, summary.revision, summary.policyEpoch, summary.state])}
              panel={panel} summary={summary} detail={detail} props={props} />}
          </Resource>
        )}
      </aside>
    </>
  );
}

// Host actions can be nested in a toolbar or fragment. Keep the slot SSR-safe.
function excludeHeaderActions(children: ReactNode): ReactNode {
  return Children.map(children, child => {
    if (!isValidElement<{ children?: ReactNode; role?: string; 'data-tauri-drag-region'?: string }>(child)) return child;
    if (child.props.role === 'button' || (typeof child.type === 'string' &&
        ['button', 'input', 'a', 'select', 'textarea', 'summary'].includes(child.type))) {
      return cloneElement(child, { 'data-tauri-drag-region': 'false' });
    }
    return child.props.children == null ? child : cloneElement(child, {}, excludeHeaderActions(child.props.children));
  });
}

export function HomeWorkspace(props: HomeWorkspaceProps & { readonly overlayTitleBar?: boolean }) {
  const panel = props.panel, overlay = Boolean(props.drawerOverlay && panel);
  const deferredInFlight = useRef(new Set<string>()), panelTriggerRef = useRef<HTMLElement | null>(null);
  const captureTrigger = (trigger?: HTMLElement) => (panelTriggerRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const setDeferred = props.onSetDeferred;
  const controls: typeof props = {
    ...props,
    onOpenBrief: props.onOpenBrief && (t => props.onOpenBrief?.(captureTrigger(t) ?? undefined)),
    onOpenDecision: (d, t) => props.onOpenDecision(d, captureTrigger(t) ?? undefined),
    onClosePanel: () => {
      const trigger = panelTriggerRef.current;
      panelTriggerRef.current = null;
      props.onClosePanel();
      if (props.drawerOverlay && trigger?.isConnected) requestAnimationFrame(() => trigger.isConnected && trigger.focus());
    },
    onSetDeferred: setDeferred && (async (decision, deferred) => {
      const key = JSON.stringify([decision.projectId, decision.id]);
      if (deferredInFlight.current.has(key)) return;
      deferredInFlight.current.add(key);
      try { await setDeferred(decision, deferred); } finally { deferredInFlight.current.delete(key); }
    }),
  };
  return (
    <div className={styles.root} data-theme={props.theme ?? 'light'}>
      <div className={styles.layout} data-panel={panel ? (panel.expanded ? 'expanded' : 'open') : undefined} data-drawer-mode={overlay ? 'overlay' : undefined}>
        <div className={styles.main}>
          <header className={styles.header} data-tauri-drag-region={props.overlayTitleBar ? 'deep' : undefined}>
            <div className={styles.headerTitle}><h2>{pageTitles[props.page]}</h2>{props.dateLabel && <span>{props.dateLabel}</span>}</div>
            {props.headerActions && <div className={styles.headerActions} data-tauri-drag-region={props.overlayTitleBar ? 'false' : undefined}>
              {props.overlayTitleBar ? excludeHeaderActions(props.headerActions) : props.headerActions}
            </div>}
          </header>
          <div className={styles.scroll} data-testid="workspace-today">
            <div className={styles.content}>{props.page === 'overview' ? <Overview props={controls} /> : <Secondary props={controls} />}</div>
          </div>
          {props.composer && <div className={styles.composer}>{props.composer}</div>}
        </div>
        {panel && <DetailPanel panel={panel} props={controls} overlay={overlay} />}
      </div>
    </div>
  );
}
