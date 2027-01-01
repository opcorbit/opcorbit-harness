'use client';

// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  AppWindow, Blocks, BookOpen, CalendarDays, ChevronDown, ChevronRight, CircleDot,
  CodeXml, Compass, Ellipsis, Folder, History, House, Inbox, LayoutDashboard, LayoutGrid,
  Megaphone, MessageCircle, PanelLeftClose, PanelLeftOpen, PanelTop, Pin, Plus, Search,
  Settings, ShieldCheck, Sparkles, SquareCheckBig, Star, UserRound, UsersRound, X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type {
  NavBot, NavConversation, NavCount, NavData, NavDataSource, NavHomePage,
  NavProjectGroup, NavSection, WorkbenchNavProps, WorkbenchNavTarget,
} from './types';
import { OpcOrbitMark } from '../../../src/ui/harness/OpcOrbitBrand';
import styles from './WorkbenchNav.module.css';

const sections = {
  home: { label: '首页', icon: House },
  chat: { label: '对话', icon: MessageCircle },
  search: { label: '搜索', icon: Search },
  projects: { label: '项目', icon: Folder },
  apps: { label: '全部功能', icon: Blocks },
} satisfies Record<NavSection, { label: string; icon: LucideIcon }>;

const projectGroups = {
  pinned: { label: '置顶项目', icon: Pin, source: 'pinned-projects' },
  mine: { label: '我的项目', icon: Folder, source: 'mine-projects' },
  shared: { label: '共享项目', icon: UsersRound, source: 'shared-projects' },
} satisfies Record<NavProjectGroup, { label: string; icon: LucideIcon; source: NavDataSource }>;

const botIcons = {
  sparkles: Sparkles, book: BookOpen, panel: PanelTop, code: CodeXml, megaphone: Megaphone,
} satisfies Record<NonNullable<NavBot['icon']>, LucideIcon>;

const runIndicatorLabels: Record<NonNullable<NavConversation['runIndicator']>, string> = {
  running: '运行中',
  needs_decision: '待决定',
  idle: '空闲',
};

const narrowQuery = '(max-width: 767px)';

function subscribeToNarrow(change: () => void) {
  const media = window.matchMedia(narrowQuery);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
}

function Icon({ icon: Graphic, size = 16 }: { icon: LucideIcon; size?: number }) {
  return <Graphic aria-hidden="true" size={size} strokeWidth={1.75} />;
}

interface IconButtonProps {
  readonly label: string;
  readonly icon?: LucideIcon;
  readonly children?: ReactNode;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly className?: string;
  readonly current?: boolean;
  readonly expanded?: boolean;
  readonly controls?: string;
  readonly unavailable?: string;
  readonly size?: number;
}

function IconButton({
  label, icon, children, onClick, className, current, expanded, controls, unavailable, size,
}: IconButtonProps) {
  const name = unavailable ? label + '（' + unavailable + '）' : label;
  return (
    <button type="button" className={className ?? styles.tool}
      aria-label={name} title={name} aria-current={current ? 'page' : undefined}
      aria-expanded={expanded} aria-controls={controls} aria-disabled={unavailable ? true : undefined}
      onClick={unavailable ? undefined : onClick}>
      {icon && <Icon icon={icon} size={size} />}
      {children}
    </button>
  );
}

interface RowProps {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly tone?: NavBot['icon'];
  readonly detail?: string;
  readonly count?: NavCount;
  readonly unread?: boolean;
  readonly runIndicator?: NavConversation['runIndicator'];
  readonly current?: boolean;
  readonly pressed?: boolean;
  readonly primary?: boolean;
  readonly trailing?: LucideIcon;
  readonly unavailable?: string;
  readonly onClick: () => void;
}

function Row({
  label, icon, tone, detail, count, unread, runIndicator, current, pressed, primary, trailing, unavailable, onClick,
}: RowProps) {
  const indicatorId = useId();
  const indicatorLabel = runIndicator ? runIndicatorLabels[runIndicator] : undefined;
  const rowAriaLabel =
    runIndicator && !unavailable && !count
      ? [label, detail, unread ? '未读' : undefined].filter(Boolean).join(' ')
      : undefined;
  return (
    <button type="button" className={primary ? styles.primary : styles.row}
      aria-label={rowAriaLabel}
      aria-describedby={runIndicator && !unavailable ? indicatorId : undefined}
      aria-current={current ? 'page' : undefined} aria-pressed={pressed}
      aria-disabled={unavailable ? true : undefined} onClick={unavailable ? undefined : onClick}
      title={unavailable ? label + '（' + unavailable + '）' : [label, detail, indicatorLabel].filter(Boolean).join(' · ')}>
      <span className={tone ? styles.botIcon : styles.rowIcon} data-tone={tone}>
        <Icon icon={icon} size={tone ? 15 : 17} />
      </span>
      <span className={styles.label}>{label}</span>
      {unavailable ? <span className={styles.meta}>暂不可用<span className={styles.srOnly}> · {unavailable}</span></span> : (
        <>
          {detail && <span className={styles.meta}>{detail}</span>}
          {count && count.value > 0 && (
            <span className={styles.badge}><span className={styles.srOnly}>{count.label} </span>{count.value}</span>
          )}
          {runIndicator && indicatorLabel && (
            <span id={indicatorId} className={styles.runIndicator} data-run-indicator={runIndicator}
              role="img" aria-label={indicatorLabel} title={indicatorLabel}>
              <span className={styles.srOnly}>{indicatorLabel}</span>
            </span>
          )}
          {unread && <span className={styles.dot}><span className={styles.srOnly}>未读</span></span>}
          {trailing && <span className={styles.rowIcon}><Icon icon={trailing} size={13} /></span>}
        </>
      )}
    </button>
  );
}

interface GroupProps {
  readonly label: string;
  readonly children: ReactNode;
  readonly controls?: ReactNode;
  readonly expanded?: boolean;
  readonly onToggle?: () => void;
}

function Group({ label, children, controls, expanded, onToggle }: GroupProps) {
  const id = useId();
  return (
    <section className={styles.group} aria-labelledby={id + '-label'}>
      <div className={styles.groupHeader}>
        {onToggle ? (
          <button type="button" className={styles.groupToggle} aria-expanded={expanded}
            aria-controls={id} onClick={onToggle}>
            <span id={id + '-label'}>{label}</span>
            <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
          </button>
        ) : <h3 id={id + '-label'}>{label}</h3>}
        {controls}
      </div>
      <div id={id} hidden={expanded === false}>{children}</div>
    </section>
  );
}

interface DataProps<T> {
  readonly data: NavData<T> | undefined;
  readonly source: NavDataSource;
  readonly label: string;
  readonly onRetry: WorkbenchNavProps['onRetry'];
  readonly suppressPartialNotices?: boolean;
  readonly children: (value: T) => ReactNode;
}

function Data<T>({ data, source, label, onRetry, suppressPartialNotices, children }: DataProps<T>) {
  if (!data) {
    return (
      <p className={styles.status}>
        {suppressPartialNotices ? `${label}暂不可用` : `部分接入 · ${label}暂不可用`}
      </p>
    );
  }
  if (data.status === 'loading') return <p className={styles.status} role="status">正在读取{label}…</p>;
  if (data.status === 'error') {
    return (
      <div className={styles.status}>
        <span role="status">{data.message || '无法读取' + label}</span>
        {onRetry && <button type="button" aria-label={'重试读取' + label}
          onClick={() => onRetry(source)}>重试</button>}
      </div>
    );
  }
  return children(data.value);
}

function List<T>({ children, ...props }: DataProps<readonly T[]>) {
  return (
    <Data {...props}>{(items) => items.length
      ? children(items)
      : <p className={styles.status}>暂无{props.label}</p>}</Data>
  );
}

function getNarrow() {
  return window.matchMedia(narrowQuery).matches;
}

const desktopOnServer = () => false;
const subscribeNoop = () => () => {};
const isClientSnapshot = () => true;

export function WorkbenchNav({
  activeSection, selection, collapsed, theme = 'system', account, home, chat, search, projects, apps,
  unavailable, notices, byosNoticeCapsule, suppressPartialNotices = false,
  onNavigate, onCollapsedChange, onRetry, overlayTitleBar, statusSlot,
}: WorkbenchNavProps & { readonly overlayTitleBar?: boolean; statusSlot?: (className: string) => ReactNode }) {
  const id = useId();
  const narrow = useSyncExternalStore(subscribeToNarrow, getNarrow, desktopOnServer);
  const isClient = useSyncExternalStore(subscribeNoop, isClientSnapshot, desktopOnServer);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [capsulePinned, setCapsulePinned] = useState(false);
  const [capsuleHovered, setCapsuleHovered] = useState(false);
  const [capsulePos, setCapsulePos] = useState({ bottom: 12, left: 74 });
  const drawer = useRef<HTMLDialogElement>(null);
  const closeControl = useRef<HTMLButtonElement>(null);
  const revealControl = useRef<HTMLButtonElement>(null);
  const desktopClose = useRef<HTMLButtonElement>(null);
  const pendingDesktopFocus = useRef(false);
  const drawerOpener = useRef<HTMLElement | null>(null);
  const capsuleBtnRef = useRef<HTMLButtonElement>(null);
  const capsulePopoverRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const capsuleOpen = Boolean(byosNoticeCapsule) && (capsulePinned || capsuleHovered);
  const capsulePopoverId = `${id}-byos-popover`;
  const dataDefaults = { onRetry, suppressPartialNotices };

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
  }, []);

  const closeCapsule = useCallback((restoreFocus = false) => {
    clearHoverTimer();
    setCapsulePinned(false);
    setCapsuleHovered(false);
    if (restoreFocus) capsuleBtnRef.current?.focus();
  }, [clearHoverTimer]);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  useLayoutEffect(() => {
    if (!capsuleOpen) return;
    const updatePosition = () => {
      const rect = capsuleBtnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const pop = capsulePopoverRef.current?.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight;
      const popW = pop && pop.width > 0 ? pop.width : Math.min(312, vw - 24);
      const popH = pop && pop.height > 0 ? pop.height : 124;
      const left = Math.max(12, Math.min(rect.right + 10, vw - popW - 12));
      const bottom = Math.max(12, Math.min(vh - rect.bottom, vh - popH - 12));
      setCapsulePos((prev) => (prev.bottom === bottom && prev.left === left ? prev : { bottom, left }));
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => { window.removeEventListener('resize', updatePosition); window.removeEventListener('scroll', updatePosition, true); };
  }, [capsuleOpen]);

  useEffect(() => {
    if (!capsuleOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const active = document.activeElement;
      const focusInsideCapsule = Boolean(
        active && (capsuleBtnRef.current?.contains(active) || capsulePopoverRef.current?.contains(active)),
      );
      if (capsulePinned || focusInsideCapsule) {
        event.preventDefault();
        event.stopPropagation();
        closeCapsule(true);
        return;
      }
      clearHoverTimer();
      setCapsuleHovered(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (capsuleBtnRef.current?.contains(target) || capsulePopoverRef.current?.contains(target))) return;
      closeCapsule(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => { document.removeEventListener('keydown', onKeyDown, true); document.removeEventListener('pointerdown', onPointerDown, true); };
  }, [capsuleOpen, capsulePinned, closeCapsule, clearHoverTimer]);

  const enterCapsuleHover = () => { clearHoverTimer(); setCapsuleHovered(true); };
  const leaveCapsuleHover = () => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => { hoverTimerRef.current = null; setCapsuleHovered(false); }, 140);
  };

  useLayoutEffect(() => {
    const dialog = drawer.current;
    if (narrow && drawerOpen && dialog && !dialog.open) {
      dialog.showModal();
      closeControl.current?.focus();
    }
    if (!narrow && drawerOpen) {
      setDrawerOpen(false);
      drawerOpener.current = null;
      (collapsed ? revealControl.current : desktopClose.current)?.focus();
    }
  }, [narrow, drawerOpen, collapsed]);

  useLayoutEffect(() => {
    if (pendingDesktopFocus.current && !narrow) {
      (collapsed ? revealControl.current : desktopClose.current)?.focus();
      pendingDesktopFocus.current = false;
    }
  }, [collapsed, narrow]);

  function openDrawer(opener: HTMLButtonElement) {
    drawerOpener.current = opener;
    setDrawerOpen(true);
  }

  function closeDrawer() {
    if (!drawer.current?.open) return;
    drawer.current.close();
    setDrawerOpen(false);
    drawerOpener.current?.focus();
    drawerOpener.current = null;
  }

  function changeDesktop(next: boolean) {
    pendingDesktopFocus.current = true;
    onCollapsedChange(next);
  }

  function navigate(target: WorkbenchNavTarget) {
    if (target.kind !== 'search-type' && target.kind !== 'search-filter') closeDrawer();
    onNavigate(target);
  }

  function switchSection(section: NavSection, opener: HTMLButtonElement) {
    if (narrow) openDrawer(opener);
    onNavigate({ kind: 'section', section });
  }

  function backdrop(event: MouseEvent<HTMLDialogElement>) {
    if (event.target !== event.currentTarget) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX >= box.right ||
        event.clientY < box.top || event.clientY >= box.bottom) closeDrawer();
  }

  function releaseSearchShortcut(event: KeyboardEvent<HTMLDialogElement>) {
    if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      closeDrawer();
    }
  }

  function fold(key: string) {
    return {
      expanded: !folded.has(key),
      onToggle() {
        setFolded((previous) => {
          const next = new Set(previous);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      },
    };
  }

  function targetRow(target: WorkbenchNavTarget, props: Omit<RowProps, 'onClick'>) {
    return <Row {...props} unavailable={props.unavailable ?? unavailable?.[target.kind]}
      onClick={() => navigate(target)} />;
  }

  function homeRow(page: NavHomePage, label: string, icon: LucideIcon, count?: NavData<NavCount>) {
    return (
      <>
        {targetRow({ kind: 'home', page }, {
          label, icon, current: selection?.kind === 'home' && selection.page === page,
          count: count?.status === 'ready' ? count.value : undefined,
        })}
        {count && count.status !== 'ready' && (page === 'inbox' || page === 'tasks') &&
          <Data data={count} label={page === 'inbox' ? '未读数' : '今日到期数'} source={page} {...dataDefaults}>
            {() => null}
          </Data>}
      </>
    );
  }

  function conversationRow(item: NavConversation, pinned: boolean) {
    const current = selection?.kind === 'conversation' &&
      selection.scope.conversationId === item.scope.conversationId &&
      selection.scope.botId === item.scope.botId && selection.scope.projectId === item.scope.projectId;
    return (
      <div key={item.id} className={styles.conversation} data-current={current || undefined}
        data-has-menu={!pinned || undefined}>
        {targetRow({ kind: 'conversation', scope: item.scope }, {
          label: item.label, detail: current && !pinned ? undefined : item.description,
          icon: pinned ? Pin : MessageCircle, current, unread: item.unread,
          runIndicator: item.runIndicator, unavailable: item.unavailable,
        })}
        {!pinned && (
          <IconButton label={item.label + '的更多操作'} icon={Ellipsis} size={15}
            className={styles.conversationMenu}
            unavailable={item.unavailable ?? unavailable?.['conversation-menu']}
            onClick={() => navigate({ kind: 'conversation-menu', scope: item.scope })} />
        )}
      </div>
    );
  }

  function treeContent() {
    switch (activeSection) {
      case 'home':
        return (
          <>
            <div className={styles.action}>
              {targetRow({ kind: 'quick-record' }, { label: '快速记录', icon: Plus, primary: true })}
            </div>
            <div className={styles.homeRows}>
              {homeRow('overview', '工作概览', LayoutDashboard)}
              {homeRow('inbox', '收件箱', Inbox, home?.inbox)}
              {homeRow('tasks', '我的待办', SquareCheckBig, home?.tasks)}
              {homeRow('schedule', '日程', CalendarDays)}
              <div className={styles.divider} />
              {homeRow('favorites', '收藏', Star)}
              {homeRow('recent', '最近访问', History)}
            </div>
          </>
        );
      case 'chat':
        return (
          <>
            <div className={styles.action}>
              {targetRow({ kind: 'new-chat' }, { label: '新建对话', icon: Plus, primary: true })}
            </div>
            <Group label="我的 Bot" controls={
              <>
                <IconButton label="新建 Bot" icon={Plus} unavailable={unavailable?.['create-bot']}
                  onClick={() => navigate({ kind: 'create-bot' })} />
                <IconButton label="我的 Bot 更多操作" icon={Ellipsis} unavailable={unavailable?.['bot-menu']}
                  onClick={() => navigate({ kind: 'bot-menu' })} />
              </>
            }>
              <List data={chat?.bots} source="bots" label="我的 Bot" {...dataDefaults}>
                {(items) => items.map((item) => {
                  const tone = item.icon ?? 'sparkles';
                  return (
                    <div key={item.id} className={styles.botRow}>
                      {targetRow({ kind: 'bot', botId: item.id }, {
                        label: item.label, icon: botIcons[tone], tone, unread: item.unread,
                        unavailable: item.unavailable,
                        current: (selection?.kind === 'bot' || selection?.kind === 'new-chat') &&
                          selection.botId === item.id,
                      })}
                    </div>
                  );
                })}
              </List>
              <div className={styles.catalog}>
                {targetRow({ kind: 'bots' }, {
                  label: '查看全部 Bot', icon: LayoutGrid, trailing: ChevronRight,
                  current: selection?.kind === 'bots',
                })}
              </div>
            </Group>
            <Group label="置顶对话" {...fold('pinned-conversations')}>
              <List data={chat?.pinned} source="pinned-conversations" label="置顶对话" {...dataDefaults}>
                {(items) => items.map((item) => conversationRow(item, true))}
              </List>
            </Group>
            <Group label="最近对话" {...fold('recent-conversations')}>
              <List data={chat?.recent} source="recent-conversations" label="最近对话" {...dataDefaults}>
                {(groups) => groups.map((group) => (
                  <section key={group.id} className={styles.bucket} aria-label={group.label}>
                    <h4>{group.label}</h4>
                    {group.items.map((item) => conversationRow(item, false))}
                  </section>
                ))}
              </List>
            </Group>
          </>
        );
      case 'search':
        return (
          <>
            <Group label="类型" {...fold('search-types')}>
              <List data={search?.types} source="search-types" label="搜索类型" {...dataDefaults}>
                {(items) => items.map((item) => (
                  <div key={item.id}>
                    {targetRow({ kind: 'search-type', typeId: item.id }, {
                      ...item, icon: Search, pressed: search?.selectedTypeId === item.id,
                    })}
                  </div>
                ))}
              </List>
            </Group>
            <Group label="筛选" {...fold('search-filters')}>
              <List data={search?.filters} source="search-filters" label="搜索筛选" {...dataDefaults}>
                {(items) => items.map((item) => {
                  const selected = search?.selectedFilterIds.includes(item.id) ?? false;
                  return (
                    <div key={item.id}>
                      {targetRow({ kind: 'search-filter', filterId: item.id, selected: !selected }, {
                        ...item, icon: selected ? SquareCheckBig : CircleDot, pressed: selected,
                      })}
                    </div>
                  );
                })}
              </List>
            </Group>
          </>
        );
      case 'projects':
        return (['pinned', 'mine', 'shared'] as const).map((group) => {
          const { label, icon, source } = projectGroups[group];
          return (
            <Group key={group} label={label} {...fold(source)}>
              <List data={projects?.groups[group]} source={source} label={label} {...dataDefaults}>
                {(items) => items.map((item) => (
                  <div key={item.id}>
                    {targetRow({ kind: 'project', projectId: item.id }, {
                      ...item, icon, current: selection?.kind === 'project' && selection.projectId === item.id,
                    })}
                  </div>
                ))}
              </List>
            </Group>
          );
        });
      case 'apps':
        return (
          <>
            {targetRow({ kind: 'apps', page: 'discover' }, {
              label: '发现', icon: Compass, current: selection?.kind === 'apps' && selection.page === 'discover',
            })}
            {targetRow({ kind: 'apps', page: 'mine' }, {
              label: '我的', icon: AppWindow, current: selection?.kind === 'apps' && selection.page === 'mine',
            })}
            <Group label="固定" {...fold('pinned-apps')}>
              <List data={apps?.pinned} source="pinned-apps" label="固定功能" {...dataDefaults}>
                {(items) => items.map((item) => (
                  <div key={item.id}>
                    {targetRow({ kind: 'app', appId: item.id }, {
                      ...item, icon: Pin, current: selection?.kind === 'app' && selection.appId === item.id,
                    })}
                  </div>
                ))}
              </List>
            </Group>
            <Group label="分类" {...fold('app-categories')}>
              <List data={apps?.categories} source="app-categories" label="功能分类" {...dataDefaults}>
                {(items) => items.map((item) => (
                  <div key={item.id}>
                    {targetRow({ kind: 'app-category', categoryId: item.id }, {
                      ...item, icon: LayoutGrid,
                      current: selection?.kind === 'app-category' && selection.categoryId === item.id,
                    })}
                  </div>
                ))}
              </List>
            </Group>
          </>
        );
    }
  }

  function railButton(section: NavSection) {
    const { label, icon } = sections[section];
    return <IconButton label={label} icon={icon} size={21} className={styles.railButton}
      current={activeSection === section} unavailable={unavailable?.[section] ?? unavailable?.section}
      onClick={(event) => switchSection(section, event.currentTarget)} />;
  }

  const title = sections[activeSection].label;
  const tree = (
    <>
      <header className={styles.heading} data-tauri-drag-region={overlayTitleBar ? 'deep' : undefined}>
        <h2 id={id + '-title'}>{title}</h2>
        <button type="button" className={styles.tool} data-tauri-drag-region={overlayTitleBar ? 'false' : undefined}
          ref={narrow ? closeControl : desktopClose}
          aria-label={narrow ? '关闭导航' : '收起二级导航'}
          title={narrow ? '关闭导航' : '收起二级导航'}
          onClick={narrow ? closeDrawer : () => changeDesktop(true)}>
          <Icon icon={narrow ? X : PanelLeftClose} />
        </button>
      </header>
      <nav className={styles.treeBody} aria-label={title + '导航'}>
        {notices?.[activeSection] && <p className={styles.notice}>{notices[activeSection]}</p>}
        {treeContent()}
      </nav>
    </>
  );

  return (
    <div className={styles.shell} data-theme={theme}>
      <nav className={styles.rail} aria-label="主导航">
        <IconButton label="OpcOrbit 首页" className={styles.brand}
          unavailable={unavailable?.home ?? unavailable?.section} onClick={(event) => switchSection('home', event.currentTarget)}>
          <OpcOrbitMark size={24} decorative />
        </IconButton>
        <div className={styles.railMain}>
          {railButton('home')}
          {railButton('chat')}
          {railButton('search')}
          {railButton('projects')}
          <div className={styles.railDivider} />
          {railButton('apps')}
          {(narrow || collapsed) && (
            <button type="button" className={styles.reveal} ref={revealControl}
              aria-label={narrow ? '打开二级导航' : '展开二级导航'}
              title={narrow ? '打开二级导航' : '展开二级导航'}
              aria-haspopup={narrow ? 'dialog' : undefined}
              aria-expanded={narrow ? drawerOpen : false}
              aria-controls={id}
              onClick={narrow ? (event) => openDrawer(event.currentTarget) : () => changeDesktop(false)}>
              <Icon icon={PanelLeftOpen} size={19} />
            </button>
          )}
        </div>
        <div className={styles.railFoot}>
          <IconButton label="设置" icon={Settings} size={20} className={styles.railButton}
            current={selection?.kind === 'settings'} unavailable={unavailable?.settings}
            onClick={() => navigate({ kind: 'settings' })} />
          <IconButton label={account ? '账户 · ' + account.label : '账户'}
            className={styles.railButton + ' ' + styles.account}
            current={selection?.kind === 'account'} unavailable={unavailable?.account}
            onClick={() => navigate({ kind: 'account' })}>
            <span aria-hidden="true">{account?.initials ||
              (account?.label ? Array.from(account.label.trim())[0] : '') ||
              <Icon icon={UserRound} size={17} />}</span>
          </IconButton>
          {statusSlot ? statusSlot(styles.byosCapsule!) : byosNoticeCapsule && (
            <button ref={capsuleBtnRef} type="button" className={styles.byosCapsule}
              data-testid={byosNoticeCapsule.testId ?? 'byos-status-capsule'}
              aria-label={byosNoticeCapsule.label} aria-haspopup="dialog" aria-expanded={capsuleOpen}
              aria-controls={capsuleOpen ? capsulePopoverId : undefined}
              onMouseEnter={enterCapsuleHover} onMouseLeave={leaveCapsuleHover}
              onClick={() => (capsulePinned ? closeCapsule(false) : setCapsulePinned(true))}>
              <ShieldCheck aria-hidden="true" size={12} strokeWidth={1.9} /><span>自用</span>
            </button>
          )}
        </div>
      </nav>
      {narrow ? (
        <dialog id={id} ref={drawer} className={styles.drawer} aria-labelledby={id + '-title'}
          onClick={backdrop} onKeyDown={releaseSearchShortcut} onCancel={(event) => { event.preventDefault(); closeDrawer(); }}>
          {tree}
        </dialog>
      ) : <aside id={id} className={styles.panel} hidden={collapsed} aria-labelledby={id + '-title'}>{tree}</aside>}
      {isClient && byosNoticeCapsule && capsuleOpen && createPortal(
        <div id={capsulePopoverId} ref={capsulePopoverRef} role="dialog" aria-label={byosNoticeCapsule.label}
          data-testid="byos-status-popover" data-theme={theme}
          className={`${styles.byosPopover} wb30-byos-popover`} style={{ bottom: capsulePos.bottom, left: capsulePos.left }}
          onMouseEnter={enterCapsuleHover} onMouseLeave={leaveCapsuleHover}>
          <div className={styles.byosPopoverHeader}>
            <span className={styles.byosPopoverTitle}>
              <ShieldCheck aria-hidden="true" size={15} strokeWidth={1.9} /><span>{byosNoticeCapsule.label}</span>
            </span>
            <button type="button" className={styles.byosPopoverClose} aria-label="关闭内部自用说明" onClick={() => closeCapsule(true)}>
              <X aria-hidden="true" size={14} />
            </button>
          </div>
          <p className={styles.byosPopoverText} data-testid="byos-boundary-notice-text">{byosNoticeCapsule.fullNotice}</p>
        </div>,
        document.body,
      )}
    </div>
  );
}
