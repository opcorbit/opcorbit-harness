'use client';

import Link from 'next/link';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  ArrowRight,
  Bot,
  CalendarClock,
  CheckCircle2,
  FileCheck2,
  FolderKanban,
  Home,
  Inbox,
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  RefreshCw,
  Search,
  ShieldAlert,
  Sun,
  Trash2,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache, opcorbitFetch } from '@/client-runtime';
import {
  Badge,
  BottomBar,
  Button,
  Card,
  Drawer,
  FocusGuard,
  InspectorPane,
  InternalSelfUseBanner,
  StagePane,
  type BadgeTone,
} from '@/ui/harness';
import {
  TodayApiResponseSchema,
  addRecentSearch,
  clearRecentSearches,
  computeTodayPriorityCounts,
  decisionStatusLabel,
  filterTodayDecisions,
  markDecisionHandledByPeer,
  type DecisionStatus,
  type DecisionStatusFilter,
  type PendingDecisionItem,
  type TodayPayload,
  type TodayScopeFilter,
} from './model';
import { DailyBriefPanel } from './DailyBriefPanel';
import styles from './today.module.css';

export interface TodayWorkspaceProps {
  initialData: TodayPayload;
  initialExecutionMode?: ExecutionMode;
  hasLiveSession?: boolean;
}

const WORKSPACE_NAV = [
  { href: '/today', label: '今日', roleTag: 'X4', icon: Home, active: true },
  {
    href: '/assistant',
    label: '主助手',
    roleTag: 'X6',
    icon: Bot,
    active: false,
  },
  {
    href: '/opportunities',
    label: '商机查证',
    roleTag: 'X5',
    icon: FileCheck2,
    active: false,
  },
  {
    href: '/workboard',
    label: '工作项',
    roleTag: 'X9',
    icon: FolderKanban,
    active: false,
  },
  {
    href: '/inbox',
    label: '收件箱',
    roleTag: 'X11',
    icon: Inbox,
    active: false,
  },
] as const;

function statusTone(status: DecisionStatus): BadgeTone {
  switch (status) {
    case 'pending_decision':
      return 'info';
    case 'needs_evidence':
      return 'warn';
    case 'tightened':
      return 'good';
  }
}

export function TodayWorkspace({
  initialData,
  initialExecutionMode = 'byos_internal_self_use',
  hasLiveSession = false,
}: TodayWorkspaceProps) {
  const [decisions, setDecisions] = useState<PendingDecisionItem[]>(
    initialData.decisions,
  );
  const [controlEpoch, setControlEpoch] = useState<number>(
    initialData.controlEpoch,
  );
  const [dataSource, setDataSource] = useState<TodayPayload['dataSource']>(
    initialData.dataSource,
  );
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(initialExecutionMode);
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<TodayScopeFilter>('all_authorized');
  const [statusFilter, setStatusFilter] = useState<DecisionStatusFilter>('all');
  const [botFilter, setBotFilter] = useState<string>('all');
  const [recentSearches, setRecentSearches] = useState<string[]>([
    '报价冲突',
    'opp_alpha_001',
  ]);
  const [briefPeriod, setBriefPeriod] = useState<'morning' | 'evening'>(
    'morning',
  );
  const [briefRefreshedAt, setBriefRefreshedAt] = useState<string | null>(null);

  const [revoked, setRevoked] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(0);

  const [focusMode, setFocusMode] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Hydrate scoped cache & subscribe to revocation broadcasts
  useEffect(() => {
    defaultScopedCache.set(
      { tenantId: initialData.tenantId, opportunityId: 'opp_alpha_001' },
      'today_decisions',
      initialData.decisions,
    );

    const unsubscribe = defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
      setDecisions([]);
      setControlEpoch((prev) => prev + 1);
      setSyncMessage('控制面撤权已生效：本端缓存与待办列表已立即清空，所有拍板按钮已禁用。');
    });

    return unsubscribe;
  }, [initialData.decisions, initialData.tenantId]);

  // Attempt graceful live API hydration via same-origin client-runtime when a session cookie exists
  useEffect(() => {
    if (!hasLiveSession) return;
    const controller = new AbortController();
    let cancelled = false;

    async function hydrateLive() {
      try {
        const res = await opcorbitFetch('/api/v1/today', TodayApiResponseSchema, {
          signal: controller.signal,
        });
        if (cancelled) return;
        if (res.ok) {
          setControlEpoch(res.data.data.controlEpoch);
          setDecisions(
            res.data.data.decisions.map((d) => ({
              ...d,
              statusLabel: decisionStatusLabel(d.status),
              deepLinkOpportunity: `/opportunities/${d.opportunityId}`,
              deepLinkWorkboard: '/workboard',
            })),
          );
          setDataSource('live_server');
        } else if (res.status === 401 || res.error.clearClientCache) {
          setRevoked(true);
          setDecisions([]);
        }
      } catch {
        // Offline / isolated build fallback already hydrated with synthetic fixtures
      }
    }

    void hydrateLive();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  // Keyboard shortcut: '/' focuses scoped search
  useEffect(() => {
    const onGlobalKey = (event: KeyboardEvent) => {
      if (
        event.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA' &&
        document.activeElement?.tagName !== 'SELECT'
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, []);

  const botTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of decisions) {
      set.add(item.botTag);
    }
    return Array.from(set);
  }, [decisions]);

  const counts = useMemo(
    () => computeTodayPriorityCounts(decisions, revoked),
    [decisions, revoked],
  );

  const visibleDecisions = useMemo(
    () =>
      filterTodayDecisions(decisions, {
        query,
        scope,
        statusFilter,
        botFilter,
        revoked,
      }),
    [decisions, query, scope, statusFilter, botFilter, revoked],
  );

  const lastVisibleIndex = visibleDecisions.length - 1;
  const visibleFocusedIndex =
    lastVisibleIndex < 0 ? null : Math.min(focusedIndex ?? 0, lastVisibleIndex);

  // Reconcile before committing so expanding the queue cannot restore a stale index.
  if (focusedIndex !== visibleFocusedIndex) {
    setFocusedIndex(visibleFocusedIndex);
  }

  const currentBrief = initialData.briefs[briefPeriod];

  const handleQueueKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (visibleFocusedIndex === null) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    setFocusedIndex((prev) => {
      const currentIndex = prev ?? visibleFocusedIndex;
      return Math.max(0, Math.min(currentIndex + delta, lastVisibleIndex));
    });
  };

  const handleSearchCommit = () => {
    if (!query.trim()) return;
    setRecentSearches((prev) => addRecentSearch(prev, query));
  };

  const handleSimulatePeerSync = () => {
    if (revoked) return;
    const target = decisions.find(
      (item) => item.status === 'pending_decision' && !item.handledByPeer,
    );
    if (!target) {
      setSyncMessage('已核对最新授权投影：当前无新的他人先处理变更。');
      return;
    }
    setDecisions((prev) => markDecisionHandledByPeer(prev, target.id));
    setSyncMessage(
      `计数已刷新（US-002）：「${target.title}」已标记为同权限协作者先处理。`,
    );
  };

  const handleTriggerRevocation = () => {
    defaultScopedCache.clearAllOnRevocation();
  };

  return (
    <FocusGuard active={focusMode} onEscape={() => setFocusMode(false)}>
      <div
        className={`orbit-shell${focusMode ? ' focus-mode' : ''}`}
        data-testid="today-workspace"
      >
        {/* 1. Desktop Left Icon Rail */}
        <nav className="rail" aria-label="主导航栏">
          <Link href="/" aria-label="工作台首页">
            <img src="/mark.svg" alt="OpcOrbit" className="logo" />
          </Link>
          {WORKSPACE_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`rail-item${item.active ? ' on' : ''}`}
                aria-current={item.active ? 'page' : undefined}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        {/* 2. Desktop Secondary Tree */}
        <aside className="tree" aria-label="工作区导航树">
          <Link href="/" className="brand">
            OpcOrbit Harness
          </Link>
          <small>当前企业与授权视图</small>
          <div className="notice soft" style={{ padding: '10px 11px' }}>
            <div className={styles.breakWord}>
              <strong style={{ display: 'block', fontSize: 13 }}>
                {initialData.tenantName}
              </strong>
              <small>
                {initialData.actorDisplayName} · {initialData.actorRole}
              </small>
            </div>
          </div>

          <small>V6 工作区入口</small>
          {WORKSPACE_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav${item.active ? ' on' : ''}`}
                aria-current={item.active ? 'page' : undefined}
                data-role-slot={item.roleTag}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="cut grow">{item.label}</span>
              </Link>
            );
          })}

          <div className="rule" />
          <small>快捷商机范围</small>
          <Link href="/opportunities/opp_alpha_001" className="nav">
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">商机 A · 电商试点</span>
          </Link>
          <Link href="/opportunities/opp_beta_002" className="nav">
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">商机 B · 独立对照</span>
          </Link>

          <div className="rule" />
          <Link href="/login" className="nav">
            <ShieldAlert size={15} aria-hidden="true" />
            <span>切换身份 / 重新登录</span>
          </Link>
        </aside>

        {/* 3. Primary Stage */}
        <StagePane>
          <header className="mast">
            <Button
              variant="ghost"
              className="mobile-menu-trigger"
              aria-label="打开导航抽屉"
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={19} aria-hidden="true" />
            </Button>
            <div className="grow cut">
              <strong>今日工作台</strong>
              <span
                className={styles.desktopOnlyLabel}
                style={{ color: 'var(--mut)', marginLeft: 8 }}
              >
                {initialData.tenantName}
              </span>
            </div>

            <div className="h" style={{ gap: 6, flex: 'none' }}>
              <Button
                variant="ghost"
                aria-label={theme === 'light' ? '切换深色外观' : '切换浅色外观'}
                onClick={() =>
                  setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
                }
              >
                {theme === 'light' ? (
                  <Moon size={15} aria-hidden="true" />
                ) : (
                  <Sun size={15} aria-hidden="true" />
                )}
              </Button>
              <Button
                variant="ghost"
                aria-label={focusMode ? '退出专注视图' : '切换专注视图'}
                aria-pressed={focusMode}
                onClick={() => setFocusMode((prev) => !prev)}
              >
                {focusMode ? (
                  <>
                    <Minimize2 size={15} aria-hidden="true" />
                    <span className={styles.desktopOnlyLabel}>退出专注</span>
                  </>
                ) : (
                  <>
                    <Maximize2 size={15} aria-hidden="true" />
                    <span className={styles.desktopOnlyLabel}>专注视图</span>
                  </>
                )}
              </Button>
            </div>
          </header>

          <InternalSelfUseBanner
            executionMode={executionMode}
            stickyTop
            onSelectMode={(next) => {
              if (next === executionMode) {
                setPendingMode(null);
                return;
              }
              setPendingMode(next);
            }}
          />

          {pendingMode && (
            <div
              className="notice warn"
              role="alertdialog"
              aria-label="运行路径切换再授权确认"
              data-testid="today-mode-reauth-dialog"
              style={{ margin: '12px 24px 0' }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <div className="grow">
                <strong>切换运行路径须显式再授权（禁止静默切换）</strong>
                <div style={{ fontSize: 12.5 }}>
                  当前保持 <code className="mono">{executionMode}</code>，确认后切换至{' '}
                  <code className="mono">{pendingMode}</code>。
                </div>
              </div>
              <div className="h wrap" style={{ gap: 8 }}>
                <Button onClick={() => setPendingMode(null)}>取消</Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    setExecutionMode(pendingMode);
                    setPendingMode(null);
                  }}
                >
                  确认切换
                </Button>
              </div>
            </div>
          )}

          <div className="body">
            {revoked && (
              <div
                className={styles.revokedStateCard}
                role="alert"
                data-testid="revoked-banner"
                style={{ marginBottom: 16 }}
              >
                <div className="between wrap" style={{ gap: 10 }}>
                  <div className="h">
                    <ShieldAlert size={18} aria-hidden="true" />
                    <strong>
                      权限已撤回或控制纪元已推进（controlEpoch: {controlEpoch}）
                    </strong>
                  </div>
                  <Link href="/login" className="btn primary">
                    重新验证身份
                  </Link>
                </div>
                <div style={{ fontSize: 13 }}>
                  已立即清空本端租户/商机缓存与今日待办投影，所有拍板与流转按钮均已禁用，防止使用过期状态提交操作。
                </div>
              </div>
            )}

            <div className="between wrap" style={{ gap: 8, marginBottom: 10 }}>
              <span className="caps" data-role-slot="X4">
                今日工作台 · 授权待办投影
              </span>
              <div className="h wrap" style={{ gap: 6 }}>
                <span data-testid="today-data-source-badge">
                  <Badge tone={dataSource === 'live_server' ? 'good' : 'info'}>
                    {dataSource === 'live_server'
                      ? '实时服务端回执'
                      : '合成离线回退'}
                  </Badge>
                </span>
                <span data-testid="today-epoch-badge">
                  <Badge tone={revoked ? 'bad' : 'neutral'}>
                    controlEpoch v{controlEpoch} ·{' '}
                    {revoked ? '已撤权锁定' : '授权有效'}
                  </Badge>
                </span>
              </div>
            </div>

            <div className="between wrap" style={{ gap: 10, marginBottom: 16 }}>
              <div>
                <h1>今日先处理什么</h1>
                <p style={{ fontSize: 13, marginTop: 4 }}>
                  仅展示当前身份已获授权的待拍板、待补证与收紧巡检事项；未授权商机不进入搜索、列表与计数。
                </p>
              </div>
              <div className="h wrap" style={{ gap: 8 }}>
                <Button
                  data-testid="today-peer-sync-btn"
                  disabled={revoked}
                  onClick={handleSimulatePeerSync}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>刷新协作者状态</span>
                </Button>
              </div>
            </div>

            {syncMessage && !revoked && (
              <div
                className="notice soft"
                role="status"
                data-testid="today-sync-notice"
                style={{ marginBottom: 14 }}
              >
                <CheckCircle2 size={15} aria-hidden="true" />
                <span className="grow">{syncMessage}</span>
              </div>
            )}

            {/* 1. Today Action Priority Strip (US-070) */}
            <section
              aria-label="今日处理优先级概览"
              data-testid="today-priority-strip"
              className={styles.priorityStrip}
            >
              <button
                type="button"
                className={`${styles.priorityCard}${statusFilter === 'pending_decision' ? ` ${styles.priorityCardActive}` : ''}`}
                data-testid="priority-card-pending_decision"
                disabled={revoked}
                onClick={() =>
                  setStatusFilter((prev) =>
                    prev === 'pending_decision' ? 'all' : 'pending_decision',
                  )
                }
              >
                <div className="between">
                  <Badge tone="info">待拍板</Badge>
                  <small>US-002</small>
                </div>
                <span
                  className={styles.priorityNumber}
                  data-testid="priority-count-pending_decision"
                >
                  {counts.pendingDecision}
                </span>
                <small>需负责人明确放行或退回</small>
              </button>

              <button
                type="button"
                className={`${styles.priorityCard}${statusFilter === 'needs_evidence' ? ` ${styles.priorityCardActive}` : ''}`}
                data-testid="priority-card-needs_evidence"
                disabled={revoked}
                onClick={() =>
                  setStatusFilter((prev) =>
                    prev === 'needs_evidence' ? 'all' : 'needs_evidence',
                  )
                }
              >
                <div className="between">
                  <Badge tone="warn">待补证</Badge>
                  <small>03 查证</small>
                </div>
                <span
                  className={styles.priorityNumber}
                  data-testid="priority-count-needs_evidence"
                >
                  {counts.needsEvidence}
                </span>
                <small>缺关键依据或存在报价冲突</small>
              </button>

              <button
                type="button"
                className={`${styles.priorityCard}${statusFilter === 'tightened' ? ` ${styles.priorityCardActive}` : ''}`}
                data-testid="priority-card-tightened"
                disabled={revoked}
                onClick={() =>
                  setStatusFilter((prev) =>
                    prev === 'tightened' ? 'all' : 'tightened',
                  )
                }
              >
                <div className="between">
                  <Badge tone="good">已收紧</Badge>
                  <small>隔离巡检</small>
                </div>
                <span
                  className={styles.priorityNumber}
                  data-testid="priority-count-tightened"
                >
                  {counts.tightened}
                </span>
                <small>边界已锁定 · 对照商机无串扰</small>
              </button>
            </section>

            {/* 2. Scoped Search Bar (US-003) */}
            <Card
              title="按授权范围检索（US-003）"
              subtitle="按 / 快速聚焦 · G05 零越权泄露"
            >
              <div data-testid="today-scoped-search">
                <div className={styles.searchGrid}>
                  <div style={{ position: 'relative', minWidth: 0 }}>
                    <Search
                      size={15}
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        left: 11,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        color: 'var(--mut)',
                        pointerEvents: 'none',
                      }}
                    />
                    <input
                      ref={searchInputRef}
                      type="search"
                      value={query}
                      disabled={revoked}
                      data-testid="today-search-input"
                      aria-label="在已授权范围内搜索待办或商机"
                      placeholder="输入关键词、商机号（如 报价冲突 / opp_alpha_001）..."
                      className={styles.inputControl}
                      style={{ paddingLeft: 34 }}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setFocusedIndex(0);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          handleSearchCommit();
                        }
                      }}
                    />
                  </div>

                  <select
                    aria-label="商机范围筛选"
                    data-testid="today-scope-select"
                    value={scope}
                    disabled={revoked}
                    className={styles.selectControl}
                    onChange={(e) => {
                      setScope(e.target.value as TodayScopeFilter);
                      setFocusedIndex(0);
                    }}
                  >
                    <option value="all_authorized">全部已授权商机 (2)</option>
                    <option value="opp_alpha_001">
                      opp_alpha_001 · 商机 A
                    </option>
                    <option value="opp_beta_002">
                      opp_beta_002 · 商机 B
                    </option>
                  </select>

                  <select
                    aria-label="按 Bot 筛选"
                    data-testid="today-bot-select"
                    value={botFilter}
                    disabled={revoked}
                    className={styles.selectControl}
                    onChange={(e) => {
                      setBotFilter(e.target.value);
                      setFocusedIndex(0);
                    }}
                  >
                    <option value="all">全部关联 Bot</option>
                    {botTags.map((bot) => (
                      <option key={bot} value={bot}>
                        {bot}
                      </option>
                    ))}
                  </select>
                </div>

                {recentSearches.length > 0 && !revoked && (
                  <div className={styles.recentRow}>
                    <small>最近搜索：</small>
                    {recentSearches.map((term) => (
                      <button
                        key={term}
                        type="button"
                        className={styles.recentChip}
                        onClick={() => setQuery(term)}
                      >
                        {term}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={styles.recentChip}
                      data-testid="today-clear-recent-searches"
                      onClick={() => setRecentSearches(clearRecentSearches())}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>清除最近搜索</span>
                    </button>
                  </div>
                )}
              </div>
            </Card>

            {/* 3. Pending Decisions Queue (US-002) */}
            <div style={{ marginTop: 16 }}>
              <Card
                title={`待处理决策队列（当前可见 ${visibleDecisions.length} 项）`}
                subtitle="支持方向键 ↑ / ↓ 切换焦点"
              >
                <div
                  data-testid="today-decisions-queue"
                  role="list"
                  tabIndex={0}
                  aria-label="待处理决策列表"
                  onKeyDown={handleQueueKeyDown}
                >
                  {revoked ? (
                    <div
                      className="notice soft"
                      data-testid="today-queue-revoked-empty"
                    >
                      <span>当前会话已撤权，待办队列已清屏保护。</span>
                    </div>
                  ) : visibleDecisions.length === 0 ? (
                    <div
                      className="notice soft"
                      data-testid="today-queue-empty"
                    >
                      <span>
                        当前授权范围内无匹配待办（未授权或不存在的商机不会显示任何提示）。
                      </span>
                    </div>
                  ) : (
                    visibleDecisions.map((item, index) => {
                      const isFocused = index === visibleFocusedIndex;
                      return (
                        <article
                          key={item.id}
                          role="listitem"
                          data-testid={`decision-row-${item.id}`}
                          className={`${styles.decisionRow}${isFocused ? ` ${styles.decisionRowFocused}` : ''}`}
                          onClick={() => setFocusedIndex(index)}
                        >
                          <div className={styles.decisionHeader}>
                            <div className="grow" style={{ minWidth: 0 }}>
                              <div
                                className="h wrap"
                                style={{ gap: 8, marginBottom: 4 }}
                              >
                                <span
                                  data-testid={`decision-status-${item.id}`}
                                >
                                  <Badge
                                    tone={
                                      item.handledByPeer
                                        ? 'neutral'
                                        : statusTone(item.status)
                                    }
                                  >
                                    {item.handledByPeer
                                      ? '他人已处理'
                                      : item.statusLabel}
                                  </Badge>
                                </span>
                                <span className="mono">{item.opportunityId}</span>
                                <small>evidence v{item.evidenceVersion}</small>
                              </div>
                              <h3 className={styles.breakWord}>{item.title}</h3>
                            </div>
                            <small style={{ whiteSpace: 'nowrap' }}>
                              {item.pendingDays > 0
                                ? `已待核 ${item.pendingDays} 天`
                                : '今日更新'}
                            </small>
                          </div>

                          <p
                            className={styles.breakWord}
                            style={{ fontSize: 13, marginTop: 6 }}
                          >
                            {item.summary}
                          </p>

                          <div className={styles.decisionMeta}>
                            <span>负责人：{item.ownerRole}</span>
                            <span>·</span>
                            <span>来源：{item.botTag}</span>
                            <span>·</span>
                            <span>更新：{item.updatedAt}</span>
                          </div>

                          <div className={styles.decisionActions}>
                            {revoked ? (
                              <Button
                                disabled
                                data-testid={`decision-open-opp-${item.id}`}
                              >
                                已撤权锁定
                              </Button>
                            ) : (
                              <Link
                                href={item.deepLinkOpportunity}
                                className="btn primary"
                                data-testid={`decision-open-opp-${item.id}`}
                              >
                                <span>进入 03 商机查证</span>
                                <ArrowRight size={14} aria-hidden="true" />
                              </Link>
                            )}

                            {revoked ? (
                              <Button
                                disabled
                                data-testid={`decision-open-wb-${item.id}`}
                              >
                                工作项已锁定
                              </Button>
                            ) : (
                              <Link
                                href={item.deepLinkWorkboard}
                                className="btn"
                                data-testid={`decision-open-wb-${item.id}`}
                              >
                                打开工作项看板
                              </Link>
                            )}
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </Card>
            </div>

            {/* 4. Morning / Evening Manual Brief Snapshot Card (US-070) */}
            <div style={{ marginTop: 16 }}>
              <Card
                title="早晚人工巡检简报快照（US-070）"
                subtitle={briefRefreshedAt ?? currentBrief.capturedAt}
              >
                <div data-testid="today-manual-brief-card">
                  <div
                    className="notice soft"
                    data-testid="manual-brief-label"
                    style={{ marginBottom: 12 }}
                  >
                    <CalendarClock size={16} aria-hidden="true" />
                    <div className="grow">
                      <strong>{currentBrief.manualLabel}</strong>
                      <div style={{ fontSize: 12.5 }}>
                        仅在您主动点开或刷新时展示只读摘要；绝不在后台自动派发任务、发送客户消息或修改台账。
                      </div>
                    </div>
                  </div>

                  <div className={styles.briefTabs}>
                    <Button
                      variant={briefPeriod === 'morning' ? 'primary' : 'default'}
                      data-testid="brief-tab-morning"
                      disabled={revoked}
                      onClick={() => setBriefPeriod('morning')}
                    >
                      早检快照（手动）
                    </Button>
                    <Button
                      variant={briefPeriod === 'evening' ? 'primary' : 'default'}
                      data-testid="brief-tab-evening"
                      disabled={revoked}
                      onClick={() => setBriefPeriod('evening')}
                    >
                      晚检快照（手动）
                    </Button>
                    <Button
                      variant="ghost"
                      data-testid="brief-manual-refresh-btn"
                      disabled={revoked}
                      onClick={() =>
                        setBriefRefreshedAt('手动快照已刷新 · 2026-12-27 23:45')
                      }
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span>手动刷新快照</span>
                    </Button>
                  </div>

                  {revoked ? (
                    <div className="notice soft">
                      <span>撤权状态下简报内容已隐藏，请重新登录后查看。</span>
                    </div>
                  ) : (
                    <div className={styles.briefList}>
                      {currentBrief.highlights.map((hl) => (
                        <div key={hl.id} className={styles.briefItem}>
                          <div className={styles.briefItemHeader}>
                            <strong>{hl.label}</strong>
                            <Badge tone={hl.tone}>只读快照</Badge>
                          </div>
                          <p
                            className={styles.breakWord}
                            style={{ fontSize: 13 }}
                          >
                            {hl.detail}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </Card>
            </div>

            <div style={{ marginTop: 16 }} data-testid="today-daily-brief-mount">
              <DailyBriefPanel />
            </div>
          </div>

          <BottomBar>
            <Button
              data-testid="today-simulate-revoke-btn"
              onClick={handleTriggerRevocation}
            >
              模拟撤权清屏
            </Button>
            {revoked ? (
              <Button variant="primary" disabled>
                已撤权 · 请重新登录
              </Button>
            ) : (
              <Link href="/opportunities/opp_alpha_001" className="btn primary">
                <span>处理商机 A 待补证</span>
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
            )}
          </BottomBar>
        </StagePane>

        {/* 4. Desktop Right Inspector Pane */}
        <InspectorPane title="今日授权与边界检查">
          <div className="detail">
            <i>当前身份</i>
            <span>{initialData.actorDisplayName}</span>
          </div>
          <div className="detail">
            <i>授权范围</i>
            <span className="mono">opp_alpha_001, opp_beta_002</span>
          </div>
          <div className="detail">
            <i>控制纪元</i>
            <strong className="mono">v{controlEpoch}</strong>
          </div>
          <div className="detail">
            <i>数据来源</i>
            <span>
              {dataSource === 'live_server'
                ? '实时 /api/v1/today'
                : '合成离线回退（无伪造签收）'}
            </span>
          </div>

          <div className="rule" />
          <div className="notice soft">
            <span>
              <strong>G05 搜索防泄：</strong>
              未授权或隐藏依赖（如 <code>opp_forbidden_999</code>）不进入索引与计数。按{' '}
              <code>/</code> 快速聚焦搜索框，按 <code>Esc</code> 退出专注模式。
            </span>
          </div>
        </InspectorPane>

        {/* Mobile Navigation Drawer */}
        <Drawer
          open={drawerOpen}
          title="工作区导航"
          onClose={() => setDrawerOpen(false)}
        >
          {WORKSPACE_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav${item.active ? ' on' : ''}`}
                style={{ minHeight: 44 }}
                data-role-slot={item.roleTag}
                onClick={() => setDrawerOpen(false)}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="grow">{item.label}</span>
              </Link>
            );
          })}
          <div className="rule" />
          <Link
            href="/login"
            className="nav"
            style={{ minHeight: 44 }}
            onClick={() => setDrawerOpen(false)}
          >
            <ShieldAlert size={16} aria-hidden="true" />
            <span>切换身份 / 重新登录</span>
          </Link>
        </Drawer>
      </div>
    </FocusGuard>
  );
}
