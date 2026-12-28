'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import {
  BarChart3,
  Bot,
  CheckSquare,
  FileCheck2,
  FolderKanban,
  Home,
  Inbox,
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  ShieldAlert,
  SlidersHorizontal,
  Sun,
  Zap,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache } from '@/client-runtime';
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
} from '@/ui/harness';

export type WorkspaceSection =
  | 'today'
  | 'assignment'
  | 'opportunity'
  | 'workboard'
  | 'inbox'
  | 'deliverables'
  | 'usage'
  | 'administration';

export interface FeatureMountSlots {
  today?: ReactNode;
  opportunity?: ReactNode;
  assignment?: ReactNode;
  workboard?: ReactNode;
  inbox?: ReactNode;
  deliverables?: ReactNode;
  usage?: ReactNode;
  administration?: ReactNode;
}

export interface WorkbenchShellProps {
  initialSection?: WorkspaceSection;
  initialExecutionMode?: ExecutionMode;
  activeTenantLabel?: string;
  activeProjectLabel?: string;
  slots?: FeatureMountSlots;
  children?: ReactNode;
}

const RAIL_ITEMS: Array<{
  id: WorkspaceSection;
  label: string;
  roleTag: string;
  href?: string;
  icon: typeof Home;
}> = [
  { id: 'today', label: '今日', roleTag: 'X4', href: '/today', icon: Home },
  {
    id: 'assignment',
    label: '主助手',
    roleTag: 'X6',
    href: '/assistant',
    icon: Bot,
  },
  {
    id: 'opportunity',
    label: '商机查证',
    roleTag: 'X5',
    href: '/opportunities',
    icon: FileCheck2,
  },
  {
    id: 'workboard',
    label: '工作项',
    roleTag: 'X9',
    href: '/workboard',
    icon: FolderKanban,
  },
  {
    id: 'inbox',
    label: '收件箱',
    roleTag: 'X11',
    href: '/inbox',
    icon: Inbox,
  },
  {
    id: 'deliverables',
    label: '交付件',
    roleTag: 'X7',
    href: '/deliverables',
    icon: CheckSquare,
  },
  { id: 'usage', label: '用量', roleTag: 'X10', href: '/usage', icon: BarChart3 },
  {
    id: 'administration',
    label: '管理',
    roleTag: 'X8',
    href: '/admin',
    icon: SlidersHorizontal,
  },
];

export function WorkbenchShell({
  initialSection = 'today',
  initialExecutionMode = 'byos_internal_self_use',
  activeTenantLabel = '合成测试商贸有限公司',
  activeProjectLabel = '项目甲 · 商机试点',
  slots,
  children,
}: WorkbenchShellProps) {
  const [activeSection, setActiveSection] =
    useState<WorkspaceSection>(initialSection);
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(initialExecutionMode);
  const [pendingExecutionMode, setPendingExecutionMode] =
    useState<ExecutionMode | null>(null);
  const [isReauthSubmitting, setIsReauthSubmitting] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [sessionPolicyEpoch, setSessionPolicyEpoch] = useState<number>(1);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/v1/session', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const json = (await res.json().catch(() => null)) as
          | {
              ok?: boolean;
              meta?: { policyEpoch?: number };
              data?: { session?: { policyEpoch?: number } };
            }
          | null;
        const epoch = json?.data?.session?.policyEpoch ?? json?.meta?.policyEpoch;
        if (!cancelled && typeof epoch === 'number' && Number.isSafeInteger(epoch)) {
          setSessionPolicyEpoch(epoch);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const [focusMode, setFocusMode] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [revokedNotice, setRevokedNotice] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevokedNotice(true);
    });
  }, []);

  const currentMeta =
    RAIL_ITEMS.find((item) => item.id === activeSection) ?? RAIL_ITEMS[0]!;

  const activeSlotContent =
    slots?.[activeSection] ??
    children ?? (
      <Card title={`${currentMeta.label}工作台`} subtitle="授权工作区">
        <p>
          此模块已接入统一安全护栏、键盘焦点恢复与同源状态管理，将随阶段迭代逐步开放更多能力。
        </p>
      </Card>
    );

  return (
    <FocusGuard active={focusMode} onEscape={() => setFocusMode(false)}>
      <div className={`orbit-shell${focusMode ? ' focus-mode' : ''}`}>
        {/* 1. Desktop Left Icon Rail */}
        <nav className="rail" aria-label="主导航栏">
          <Link href="/" aria-label="工作台首页" data-testid="nav-home-logo">
            <img src="/mark.svg" alt="OpcOrbit" className="logo" />
          </Link>
          {RAIL_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeSection;
            if (item.href) {
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  className={`rail-item${active ? ' on' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  data-role-slot={item.roleTag}
                  data-testid={`rail-nav-${item.id}`}
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className={`rail-item${active ? ' on' : ''}`}
                aria-current={active ? 'page' : undefined}
                data-role-slot={item.roleTag}
                data-testid={`rail-nav-${item.id}`}
                onClick={() => setActiveSection(item.id)}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* 2. Desktop Secondary Tree */}
        <aside className="tree" aria-label="工作区导航树">
          <Link href="/" className="brand" data-testid="tree-home-brand">
            OpcOrbit Harness
          </Link>
          <small>当前企业与项目</small>
          <div className="notice soft" style={{ padding: '10px 11px' }}>
            <div>
              <strong style={{ display: 'block', fontSize: 13 }}>
                {activeTenantLabel}
              </strong>
              <small>{activeProjectLabel}</small>
            </div>
          </div>

          <small>工作区导航</small>
          {RAIL_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeSection;
            if (item.href) {
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  className={`nav${active ? ' on' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  data-role-slot={item.roleTag}
                  data-testid={`tree-nav-${item.id}`}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span className="cut grow">{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className={`nav${active ? ' on' : ''}`}
                data-role-slot={item.roleTag}
                data-testid={`tree-nav-${item.id}`}
                onClick={() => setActiveSection(item.id)}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="cut grow">{item.label}</span>
              </button>
            );
          })}

          <div className="rule" />
          <small>安全与会话</small>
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
            <Link
              href="/"
              aria-label="工作台首页"
              className="mobile-menu-trigger"
              style={{ alignItems: 'center', justifyContent: 'center' }}
            >
              <img
                src="/mark.svg"
                alt="OpcOrbit"
                className="logo"
                style={{ width: 24, height: 24 }}
              />
            </Link>
            <div className="grow cut">
              <strong>{currentMeta.label}</strong>
              <span className="mast-sub">{activeProjectLabel}</span>
            </div>

            <div className="h" style={{ gap: 6 }}>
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
                aria-pressed={focusMode}
                onClick={() => setFocusMode((prev) => !prev)}
              >
                {focusMode ? (
                  <>
                    <Minimize2 size={15} aria-hidden="true" />
                    <span>退出专注</span>
                  </>
                ) : (
                  <>
                    <Maximize2 size={15} aria-hidden="true" />
                    <span>专注视图</span>
                  </>
                )}
              </Button>
            </div>
          </header>

          {/* Mandatory Top Runtime-Mode Indicator & BYOS Internal Self-Use Banner */}
          <InternalSelfUseBanner
            executionMode={executionMode}
            stickyTop
            onSelectMode={(nextMode) => {
              setReauthError(null);
              if (nextMode === executionMode) {
                setPendingExecutionMode(null);
                return;
              }
              setPendingExecutionMode(nextMode);
            }}
          />

          {reauthError !== null && (
            <div
              className="notice warn"
              role="alert"
              data-testid="execution-mode-reauth-error"
              style={{ margin: '10px 16px 0' }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <div className="grow">
                <strong>服务端再授权未通过，已保留原运行路径（{executionMode}）</strong>
                <div style={{ fontSize: 13 }}>{reauthError}</div>
              </div>
            </div>
          )}

          {pendingExecutionMode !== null && (
            <div
              className="notice warn"
              role="alertdialog"
              aria-label="运行路径切换显式再授权确认"
              data-testid="execution-mode-reauth-dialog"
              data-current-mode={executionMode}
              data-pending-mode={pendingExecutionMode}
              style={{ margin: '10px 16px 0' }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
              <div className="grow">
                <strong>切换运行路径须显式再授权并新建运行（禁止静默切换）</strong>
                <div style={{ fontSize: 13 }}>
                  当前保持 <code className="mono">{executionMode}</code>{' '}
                  不变；确认后将向服务端提交再授权并切换至{' '}
                  <code className="mono">{pendingExecutionMode}</code>
                  ，新建独立运行实例，当前未完成会话不会静默回落或混跑。
                </div>
              </div>
              <div className="h" style={{ gap: 8 }}>
                <Button
                  data-testid="execution-mode-reauth-cancel"
                  disabled={isReauthSubmitting}
                  onClick={() => {
                    setPendingExecutionMode(null);
                    setReauthError(null);
                  }}
                >
                  取消并保留原路径
                </Button>
                <Button
                  variant="primary"
                  data-testid="execution-mode-reauth-confirm"
                  disabled={isReauthSubmitting}
                  onClick={async () => {
                    const targetMode = pendingExecutionMode;
                    setIsReauthSubmitting(true);
                    setReauthError(null);
                    try {
                      const res = await fetch('/api/v1/session', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: {
                          'content-type': 'application/json',
                          'Idempotency-Key': `idem_mode_switch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                          'If-Match': `"v${sessionPolicyEpoch}"`,
                        },
                        body: JSON.stringify({
                          action: 'switch_execution_mode',
                          executionMode: targetMode,
                          reauthConfirmed: true,
                        }),
                      });
                      const json = (await res.json().catch(() => null)) as
                        | {
                            ok?: boolean;
                            message?: string;
                            meta?: { policyEpoch?: number };
                            data?: {
                              executionMode?: ExecutionMode;
                              runId?: string;
                              session?: { policyEpoch?: number };
                            };
                          }
                        | null;
                      if (!res.ok || !json?.ok || !json.data?.executionMode || !json.data?.runId) {
                        if (res.status === 401) {
                          defaultScopedCache.clearAllOnRevocation();
                        }
                        setReauthError(
                          json?.message ??
                            `服务端拒绝切换运行路径 (HTTP ${res.status})`,
                        );
                        return;
                      }
                      const nextEpoch =
                        json.data.session?.policyEpoch ?? json.meta?.policyEpoch;
                      if (typeof nextEpoch === 'number' && Number.isSafeInteger(nextEpoch)) {
                        setSessionPolicyEpoch(nextEpoch);
                      }
                      setExecutionMode(json.data.executionMode);
                      setActiveRunId(json.data.runId);
                      setPendingExecutionMode(null);
                    } catch (err) {
                      setReauthError(
                        err instanceof Error
                          ? err.message
                          : '无法连接服务端完成运行路径再授权',
                      );
                    } finally {
                      setIsReauthSubmitting(false);
                    }
                  }}
                >
                  {isReauthSubmitting ? '正在服务端再授权...' : '确认再授权并切换'}
                </Button>
              </div>
            </div>
          )}

          <div className="body">
            {revokedNotice && (
              <div
                className="notice warn"
                role="alert"
                style={{ marginBottom: 16 }}
              >
                <ShieldAlert size={16} aria-hidden="true" />
                <div className="grow">
                  <strong>会话或权限已变更，本机缓存已清空。</strong>
                  <div>请重新登录并按当前权威版本核验后再继续操作。</div>
                </div>
                <Link href="/login" className="btn primary">
                  重新验证
                </Link>
              </div>
            )}

            <div
              className="between"
              style={{ marginBottom: 12 }}
              data-role-slot={currentMeta.roleTag}
            >
              <span className="caps">工作区 · {currentMeta.label}</span>
              <Badge tone="info">合成演示工作区</Badge>
            </div>

            <h1 style={{ marginBottom: 14 }}>{currentMeta.label}工作台</h1>

            <div
              data-feature-slot={currentMeta.id}
              data-role-slot={currentMeta.roleTag}
            >
              {activeSlotContent}
            </div>

            {/* Inline smallscreen guardrails */}
            <div className="smallscreen-only" style={{ marginTop: 20 }}>
              <Card title="权限与异常恢复边界">
                <p style={{ fontSize: 13 }}>
                  每次运行仅走单一路径（内部自用 / 企业 BYOK / 私有化 N1X
                  vLLM），切换路径须重新授权并新建运行；遇 401
                  或撤权立即清空本端租户/商机缓存。
                </p>
              </Card>
            </div>
          </div>

          <BottomBar>
            <Button
              onClick={() => defaultScopedCache.clearAllOnRevocation()}
              aria-label="模拟撤权并清空本端缓存"
            >
              模拟撤权清屏
            </Button>
            <Link
              href="/opportunities"
              className="btn primary"
              data-testid="bottom-bar-opportunities-link"
            >
              <Zap size={15} aria-hidden="true" />
              <span>进入 03 商机查证</span>
            </Link>
          </BottomBar>
        </StagePane>

        {/* 4. Desktop Right Inspector Pane */}
        <InspectorPane title="运行与安全护栏">
          <div className="detail">
            <i>当前路径</i>
            <strong className="mono" data-testid="inspector-execution-mode">
              {executionMode}
            </strong>
          </div>
          {activeRunId && (
            <div className="detail">
              <i>当前 Run</i>
              <strong className="mono" data-testid="inspector-active-run-id">
                {activeRunId}
              </strong>
            </div>
          )}
          <div className="detail">
            <i>控制面</i>
            <span>独立撤权入口 /control/v1/revoke</span>
          </div>
          <div className="detail">
            <i>隔离模式</i>
            <span>每 Run 低权 OS 沙箱 (G01)</span>
          </div>
          <div className="detail">
            <i>当前模块</i>
            <span data-role-slot={currentMeta.roleTag}>
              {currentMeta.label}
            </span>
          </div>

          <div className="rule" />
          <div className="notice soft">
            <span>
              按 <code>Esc</code> 可随时退出专注模式或关闭抽屉并恢复原焦点。所有业务写操作均受{' '}
              <code>If-Match</code> 与 <code>Idempotency-Key</code> 保护。
            </span>
          </div>
        </InspectorPane>

        {/* Mobile Navigation Drawer */}
        <Drawer
          open={drawerOpen}
          title="工作区导航"
          onClose={() => setDrawerOpen(false)}
        >
          <Link
            href="/"
            className="nav"
            style={{ minHeight: 44 }}
            data-testid="drawer-nav-home"
            onClick={() => setDrawerOpen(false)}
          >
            <Home size={16} aria-hidden="true" />
            <span className="grow">工作台总览</span>
          </Link>
          {RAIL_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeSection;
            if (item.href) {
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  className={`nav${active ? ' on' : ''}`}
                  style={{ minHeight: 44 }}
                  data-role-slot={item.roleTag}
                  data-testid={`drawer-nav-${item.id}`}
                  onClick={() => setDrawerOpen(false)}
                >
                  <Icon size={16} aria-hidden="true" />
                  <span className="grow">{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className={`nav${active ? ' on' : ''}`}
                style={{ minHeight: 44 }}
                data-role-slot={item.roleTag}
                data-testid={`drawer-nav-${item.id}`}
                onClick={() => {
                  setActiveSection(item.id);
                  setDrawerOpen(false);
                }}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="grow">{item.label}</span>
              </button>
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
