'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowRight,
  Bot,
  FileCheck2,
  FolderKanban,
  Home,
  Inbox,
  Lock,
  Menu,
  Moon,
  Search,
  ShieldAlert,
  Sun,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache } from '@/client-runtime';
import {
  Badge,
  BottomBar,
  Button,
  Card,
  Drawer,
  InspectorPane,
  InternalSelfUseBanner,
  StagePane,
} from '@/ui/harness';
import type { OpportunitySummaryCard } from './model';
import styles from './opportunity.module.css';

export interface OpportunityIndexViewProps {
  tenantName: string;
  actorDisplayName: string;
  opportunities: OpportunitySummaryCard[];
  initialExecutionMode?: ExecutionMode;
}

const NAV_ITEMS = [
  { href: '/today', label: '今日', roleTag: 'X4', icon: Home, active: false },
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
    active: true,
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

export function OpportunityIndexView({
  tenantName,
  actorDisplayName,
  opportunities,
  initialExecutionMode = 'byos_internal_self_use',
}: OpportunityIndexViewProps) {
  const router = useRouter();
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(initialExecutionMode);
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [lookupId, setLookupId] = useState('opp_forbidden_999');
  const [revoked, setRevoked] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
    });
  }, []);

  const handleLookupSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = lookupId.trim();
    if (!cleaned || revoked) return;
    router.push(`/opportunities/${encodeURIComponent(cleaned)}`);
  };

  return (
    <div className="orbit-shell" data-testid="opportunities-index-page">
      <nav className="rail" aria-label="主导航栏">
        <Link href="/" aria-label="工作台首页">
          <img src="/mark.svg" alt="OpcOrbit" className="logo" />
        </Link>
        {NAV_ITEMS.map((item) => {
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

      <aside className="tree" aria-label="商机导航树">
        <Link href="/" className="brand">
          OpcOrbit Harness
        </Link>
        <small>当前授权视图</small>
        <div className="notice soft" style={{ padding: '10px 11px' }}>
          <div className={styles.breakWord}>
            <strong style={{ display: 'block', fontSize: 13 }}>
              {tenantName}
            </strong>
            <small>{actorDisplayName}</small>
          </div>
        </div>
        <small>V6 工作区入口</small>
        {NAV_ITEMS.map((item) => {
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
      </aside>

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
          <img
            src="/mark.svg"
            alt="OpcOrbit"
            className="logo mobile-menu-trigger"
            style={{ width: 24, height: 24 }}
          />
          <div className="grow cut">
            <strong>03 商机查证</strong>
            <span className="mast-sub">仅展示当前身份已授权商机</span>
          </div>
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
            style={{ margin: '12px 24px 0' }}
          >
            <ShieldAlert size={16} aria-hidden="true" />
            <div className="grow">
              <strong>切换运行路径须显式再授权</strong>
              <div style={{ fontSize: 12.5 }}>
                确认切换至 <code className="mono">{pendingMode}</code>？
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
              className={styles.revokedCard}
              role="alert"
              data-testid="revoked-banner"
            >
              <div className="between wrap" style={{ gap: 10 }}>
                <div className="h">
                  <ShieldAlert size={18} aria-hidden="true" />
                  <strong>会话已撤权 · 商机列表已清空</strong>
                </div>
                <Link href="/login" className="btn primary">
                  重新验证
                </Link>
              </div>
              <span style={{ fontSize: 13 }}>
                已清空本端缓存与可见商机清单，请重新登录后再访问 03 商机查证。
              </span>
            </div>
          )}

          <div className="between wrap" style={{ gap: 8, marginBottom: 10 }}>
            <span className="caps" data-role-slot="X5">
              03 商机查证 · 最小授权视图
            </span>
            <Badge tone="info">源台账只读 · 合成双商机</Badge>
          </div>

          <h1 style={{ marginBottom: 6 }}>已授权商机清单</h1>
          <p style={{ fontSize: 13, marginBottom: 18 }}>
            仅列出当前账号有权限查看的商机；越权访问或输入不存在的商机编号时，均返回完全一致的{' '}
            <code>404 Resource not found</code>，不泄露对象是否存在（G05）。
          </p>

          {revoked ? (
            <Card title="商机列表已锁定">
              <p style={{ fontSize: 13 }}>
                当前会话处于撤权状态，所有商机入口已禁用。
              </p>
            </Card>
          ) : (
            <div
              className={styles.summaryGrid}
              data-testid="authorized-opportunities-list"
            >
              {opportunities.map((opp) => (
                <article
                  key={opp.opportunityId}
                  className={styles.sectionCard}
                  data-testid={`opportunity-card-${opp.opportunityId}`}
                >
                  <div className={styles.sectionHeader}>
                    <span className="mono">{opp.opportunityId}</span>
                    <Badge tone={opp.buyerVerified ? 'good' : 'warn'}>
                      {opp.buyerVerified ? '买单人已核' : '待补买单人签字'}
                    </Badge>
                  </div>

                  <div>
                    <h2 className={styles.breakWord}>{opp.title}</h2>
                    <small className="mono">
                      {opp.codeName} · {opp.projectId} · evidence v
                      {opp.evidenceVersion}
                    </small>
                  </div>

                  <div className="h wrap" style={{ gap: 6 }}>
                    <Badge tone={opp.conflictCount > 0 ? 'warn' : 'good'}>
                      冲突/过期 {opp.conflictCount}
                    </Badge>
                    <Badge tone={opp.missingCount > 0 ? 'warn' : 'good'}>
                      缺失证据 {opp.missingCount}
                    </Badge>
                    <Badge tone="info">可见放行 {opp.visibleReleaseCount}</Badge>
                  </div>

                  <div className={styles.actionRow} style={{ marginTop: 'auto' }}>
                    <Link
                      href={`/opportunities/${opp.opportunityId}`}
                      className="btn primary"
                      data-testid={`open-opportunity-${opp.opportunityId}`}
                    >
                      <span>进入 03 证据核验</span>
                      <ArrowRight size={14} aria-hidden="true" />
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          )}

          {/* G05 Unauthorized ID Uniform 404 Demo */}
          <Card
            title="G05 未授权编号直查演示（统一 404 零存在泄露）"
            subtitle="Acceptance · G05"
          >
            <div data-testid="g05-unauthorized-demo">
              <p style={{ fontSize: 13, marginBottom: 12 }}>
                尝试访问未授权商机 <code>opp_forbidden_999</code>{' '}
                或任意不存在编号，页面必须呈现完全一致的统一 404 画面，禁止透露对象是否存在、所属租户或冲突计数。
              </p>

              <form onSubmit={handleLookupSubmit} className={styles.actionRow}>
                <input
                  type="text"
                  value={lookupId}
                  disabled={revoked}
                  data-testid="g05-lookup-input"
                  aria-label="输入商机编号进行 G05 边界检查"
                  className={styles.textInput}
                  style={{ flex: '1 1 220px' }}
                  onChange={(e) => setLookupId(e.target.value)}
                />
                <Button
                  type="submit"
                  disabled={revoked}
                  data-testid="g05-lookup-submit"
                >
                  <Search size={14} aria-hidden="true" />
                  <span>直查该编号</span>
                </Button>
                <Link
                  href="/opportunities/opp_forbidden_999"
                  className="btn"
                  data-testid="g05-forbidden-demo-link"
                >
                  <Lock size={14} aria-hidden="true" />
                  <span>验证 opp_forbidden_999 (404)</span>
                </Link>
              </form>
            </div>
          </Card>
        </div>

        <BottomBar>
          <Button
            data-testid="opportunities-simulate-revoke-btn"
            onClick={() => defaultScopedCache.clearAllOnRevocation()}
          >
            模拟撤权清屏
          </Button>
          <Link href="/today" className="btn">
            返回今日工作台
          </Link>
        </BottomBar>
      </StagePane>

      <InspectorPane title="03 查证隔离说明">
        <div className="detail">
          <i>授权双商机</i>
          <span className="mono">opp_alpha_001, opp_beta_002</span>
        </div>
        <div className="detail">
          <i>统一 404</i>
          <span>越权与不存在完全同形</span>
        </div>
        <div className="detail">
          <i>隐藏依赖</i>
          <span>绝不向前端暴露</span>
        </div>
      </InspectorPane>

      <Drawer
        open={drawerOpen}
        title="工作区导航"
        onClose={() => setDrawerOpen(false)}
      >
        {NAV_ITEMS.map((item) => {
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
      </Drawer>
    </div>
  );
}
