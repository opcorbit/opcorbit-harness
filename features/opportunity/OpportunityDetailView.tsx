'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  CheckCircle2,
  FileCheck2,
  FilePlus2,
  FolderKanban,
  Home,
  Inbox,
  Lock,
  Maximize2,
  Menu,
  Minimize2,
  Moon,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Zap,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import type { UniformNotFoundError } from '@contracts/http-sse';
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
} from '@/ui/harness';
import {
  EvidenceSupplementResponseSchema,
  OpportunityApiDetailResponseSchema,
  applyEvidenceSupplement,
  buildUniformNotFoundError,
  evaluateThreeFieldChecklist,
  runL0ImpactCheck,
  type L0ImpactCheckProjection,
  type OpportunityDetailModel,
  type OpportunityLookupResult,
} from './model';
import styles from './opportunity.module.css';

export interface OpportunityDetailViewProps {
  requestedId: string;
  lookup: OpportunityLookupResult;
  initialExecutionMode?: ExecutionMode;
  hasLiveSession?: boolean;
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

type PositiveEvidenceVersion = number & {
  readonly positiveEvidenceVersion: unique symbol;
};

function isPositiveEvidenceVersion(
  version: number,
): version is PositiveEvidenceVersion {
  return Number.isSafeInteger(version) && version > 0;
}

function buildDeliverablesHref(
  opportunityId: OpportunityDetailModel['opportunityId'],
  evidenceVersion: PositiveEvidenceVersion,
): string {
  return `/deliverables?opportunityId=${encodeURIComponent(opportunityId)}&evidenceVersion=${evidenceVersion}`;
}

export function OpportunityDetailView(props: OpportunityDetailViewProps) {
  const snapshot = props.lookup.found ? props.lookup.detail : null;
  const key = JSON.stringify([
    props.requestedId,
    snapshot?.tenantId,
    snapshot?.evidenceVersion,
    snapshot?.policyEpoch,
    snapshot?.controlEpoch,
    props.hasLiveSession ?? false,
  ]);

  return <OpportunityDetail key={key} {...props} />;
}

function OpportunityDetail({
  requestedId,
  lookup,
  initialExecutionMode = 'byos_internal_self_use',
  hasLiveSession = false,
}: OpportunityDetailViewProps) {
  const [executionMode, setExecutionMode] =
    useState<ExecutionMode>(initialExecutionMode);
  const [pendingMode, setPendingMode] = useState<ExecutionMode | null>(null);
  const [notFoundError, setNotFoundError] =
    useState<UniformNotFoundError | null>(lookup.found ? null : lookup.error);
  const [detail, setDetail] = useState<OpportunityDetailModel | null>(
    lookup.found ? lookup.detail : null,
  );

  // Interactive Evidence Supplement Form state
  const [suppTitle, setSuppTitle] = useState('');
  const [suppExcerpt, setSuppExcerpt] = useState('');
  const [suppDate, setSuppDate] = useState('2026-12-27');
  const [suppMissingKey, setSuppMissingKey] = useState(
    lookup.found
      ? (lookup.detail.missingEvidence[0]?.itemKey ?? 'buyer_signoff')
      : 'buyer_signoff',
  );
  const [submittingSupp, setSubmittingSupp] = useState(false);
  const [suppFeedback, setSuppFeedback] = useState<{
    tone: 'good' | 'warn' | 'bad';
    text: string;
  } | null>(null);

  // US-038 L0 Impact Check state
  const [l0Impact, setL0Impact] = useState<L0ImpactCheckProjection | null>(null);

  const [preparedDetail, setPreparedDetail] =
    useState<OpportunityDetailModel | null>(null);

  // Revocation & UI Chrome
  const [revoked, setRevoked] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (detail && !revoked) {
      defaultScopedCache.set(
        { tenantId: detail.tenantId, opportunityId: detail.opportunityId },
        'opportunity_detail',
        detail,
      );
    }

    return defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
      setL0Impact(null);
      setPreparedDetail(null);
      setSuppFeedback({
        tone: 'bad',
        text: '控制面撤权已生效：本机商机缓存已清空，所有补证与放行预备按钮已禁用。',
      });
    });
  }, [detail, revoked]);

  const initialEvidenceVersion = lookup.found
    ? lookup.detail.evidenceVersion
    : null;
  // Attempt live same-origin hydration for authorized opportunity when a session cookie exists
  useEffect(() => {
    if (initialEvidenceVersion === null || !hasLiveSession) return;
    const controller = new AbortController();
    let cancelled = false;

    async function hydrateLive() {
      try {
        const res = await opcorbitFetch(
          `/api/v1/opportunities/${encodeURIComponent(requestedId)}`,
          OpportunityApiDetailResponseSchema,
          { signal: controller.signal },
        );
        if (cancelled) return;
        if (res.ok) {
          const result = res.data.data;
          setDetail((prev) =>
            prev?.opportunityId === result.opportunityId &&
            prev.evidenceVersion === initialEvidenceVersion
              ? {
                  ...prev,
                  evidenceVersion: result.evidenceVersion,
                  policyEpoch: result.policyEpoch,
                  controlEpoch: result.controlEpoch ?? prev.controlEpoch,
                  dataSource: 'live_server',
                }
              : prev,
          );
        } else if (res.status === 401 || res.error.clearClientCache) {
          setRevoked(true);
        } else if (
          res.status === 404 &&
          res.error.requestId !== 'client_fallback'
        ) {
          // Real server 404 overrides local view strictly per G05
          setDetail(null);
          setNotFoundError(buildUniformNotFoundError(res.error.requestId));
        }
      } catch {
        // Offline/isolated fallback remains hydrated with explicit indicator
      }
    }

    void hydrateLive();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [hasLiveSession, initialEvidenceVersion, requestedId]);

  const checklistReadiness = useMemo(
    () => (detail ? evaluateThreeFieldChecklist(detail, revoked) : null),
    [detail, revoked],
  );

  const evidenceVersion =
    detail && isPositiveEvidenceVersion(detail.evidenceVersion)
      ? detail.evidenceVersion
      : null;
  const prepTarget =
    detail &&
    detail.opportunityId === requestedId &&
    checklistReadiness?.canSubmitPrep &&
    !submittingSupp &&
    evidenceVersion !== null
      ? { detail, evidenceVersion }
      : null;
  // Preparation belongs to the exact detail snapshot the operator reviewed.
  const preparedTarget =
    prepTarget?.detail === preparedDetail ? prepTarget : null;
  const prepBlockerReason =
    checklistReadiness?.blockerReason ??
    (evidenceVersion === null ? '当前证据版本无效，请刷新商机后重试。' : null);

  const handleToggleChecklist = (
    key: 'serviceName' | 'requiredInputs' | 'deliverableScope',
  ) => {
    if (!detail || revoked) return;
    setDetail({
      ...detail,
      threeFieldChecklist: detail.threeFieldChecklist.map((item) =>
        item.key === key ? { ...item, selected: !item.selected } : item,
      ),
    });
  };

  const handleRunL0Impact = () => {
    if (!detail || revoked) return;
    const result = runL0ImpactCheck(detail);
    setL0Impact(result);
  };

  const handleSubmitSupplement = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail || revoked || submittingSupp) return;

    setSubmittingSupp(true);
    setPreparedDetail(null);
    setSuppFeedback(null);

    let mode: 'live_server' | 'offline_draft_uncommitted' =
      'offline_draft_uncommitted';

    try {
      const idempotencyKey = `supp_${detail.opportunityId}_v${detail.evidenceVersion}_${Date.now()}`;
      const res = await opcorbitFetch(
        `/api/v1/opportunities/${encodeURIComponent(detail.opportunityId)}/evidence`,
        EvidenceSupplementResponseSchema,
        {
          method: 'POST',
          ifMatchVersion: detail.evidenceVersion,
          idempotencyKey,
          operationId: `op_${idempotencyKey}`,
          body: {
            sourceTitle: suppTitle.trim(),
            excerpt: suppExcerpt.trim(),
            observedDate: suppDate,
            relatedMissingKey: suppMissingKey,
          },
        },
      );
      if (res.ok) {
        mode = 'live_server';
      } else if (res.status === 401 || res.error.clearClientCache) {
        setRevoked(true);
        setSubmittingSupp(false);
        return;
      }
    } catch {
      mode = 'offline_draft_uncommitted';
    }

    const outcome = applyEvidenceSupplement(detail, {
      sourceTitle: suppTitle,
      excerpt: suppExcerpt,
      observedDate: suppDate,
      relatedMissingKey: suppMissingKey,
      ifMatchVersion: detail.evidenceVersion,
      revoked,
      mode,
    });

    setSubmittingSupp(false);

    if (!outcome.ok) {
      setSuppFeedback({ tone: 'bad', text: outcome.reason });
      return;
    }

    setDetail({
      ...outcome.nextState,
      dataSource:
        mode === 'live_server' ? 'live_server' : 'offline_fixture_fallback',
    });
    setL0Impact(outcome.impact);
    setSuppTitle('');
    setSuppExcerpt('');
    setSuppFeedback({
      tone: mode === 'live_server' ? 'good' : 'warn',
      text:
        mode === 'live_server'
          ? `补证已写入服务端并换版至 v${outcome.nextState.evidenceVersion}；已使 ${outcome.invalidatedReleaseCount} 项旧放行单与 ${outcome.invalidatedArtifactCount} 项旧审批立即失效。`
          : `离线演练换版至 v${outcome.nextState.evidenceVersion}（非服务端批准回执）；旧版可见放行单（${outcome.invalidatedReleaseCount}）与审批（${outcome.invalidatedArtifactCount}）已立即标记失效。`,
    });
  };

  // G05 Uniform 404 Screen (exact same response for unauthorized & nonexistent IDs)
  if (notFoundError || !detail) {
    const err = notFoundError ?? buildUniformNotFoundError();
    return (
      <div className="orbit-shell" data-testid="opportunity-uniform-404">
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
              >
                <Icon size={18} aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <aside className="tree" aria-label="导航树">
          <Link href="/" className="brand">
            OpcOrbit Harness
          </Link>
          <small>V6 工作区入口</small>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav${item.active ? ' on' : ''}`}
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
            <Link href="/opportunities" className="btn ghost">
              <ArrowLeft size={15} aria-hidden="true" />
              <span>返回商机清单</span>
            </Link>
            <div className="grow cut">
              <strong>404 · Resource not found</strong>
            </div>
          </header>

          <div className="body">
            <section
              className={styles.uniform404Card}
              role="alert"
              aria-labelledby="uniform-404-heading"
            >
              <div className="h wrap" style={{ gap: 10 }}>
                <Badge tone="bad">HTTP {err.status}</Badge>
                <code className="mono">{err.code}</code>
              </div>
              <h1 id="uniform-404-heading">{err.message}</h1>
              <p style={{ fontSize: 13.5 }}>
                请求的资源不存在或当前会话无访问权限。系统按 G05
                安全规范返回完全一致的统一 404 响应，不泄露对象是否存在或任何关联信息。
              </p>
              <div className="detail">
                <i>请求编号</i>
                <code className="mono">{err.requestId}</code>
              </div>
              <div className={styles.actionRow}>
                <Link
                  href="/opportunities"
                  className="btn primary"
                  data-testid="uniform-404-back-btn"
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>返回已授权商机清单</span>
                </Link>
                <Link href="/today" className="btn">
                  返回今日工作台
                </Link>
              </div>
            </section>
          </div>
        </StagePane>

        <InspectorPane title="安全响应边界">
          <div className="detail">
            <i>HTTP 状态</i>
            <strong className="mono">404</strong>
          </div>
          <div className="detail">
            <i>错误码</i>
            <code className="mono">{err.code}</code>
          </div>
          <div className="detail">
            <i>存在性泄露</i>
            <span>已阻断（G05）</span>
          </div>
        </InspectorPane>
      </div>
    );
  }

  return (
    <FocusGuard active={focusMode} onEscape={() => setFocusMode(false)}>
      <div
        className={`orbit-shell${focusMode ? ' focus-mode' : ''}`}
        data-testid="opportunity-detail-page"
        data-opportunity-id={detail.opportunityId}
      >
        {/* 1. Desktop Left Icon Rail */}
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

        {/* 2. Desktop Secondary Tree */}
        <aside className="tree" aria-label="商机导航树">
          <Link href="/" className="brand">
            OpcOrbit Harness
          </Link>
          <small>当前企业与商机</small>
          <div className="notice soft" style={{ padding: '10px 11px' }}>
            <div className={styles.breakWord}>
              <strong style={{ display: 'block', fontSize: 13 }}>
                {detail.tenantName}
              </strong>
              <small className="mono">{detail.opportunityId}</small>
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
                data-role-slot={item.roleTag}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="cut grow">{item.label}</span>
              </Link>
            );
          })}

          <div className="rule" />
          <small>已授权合成商机</small>
          <Link
            href="/opportunities/opp_alpha_001"
            className={`nav${detail.opportunityId === 'opp_alpha_001' ? ' on' : ''}`}
          >
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">opp_alpha_001 · 商机 A</span>
          </Link>
          <Link
            href="/opportunities/opp_beta_002"
            className={`nav${detail.opportunityId === 'opp_beta_002' ? ' on' : ''}`}
          >
            <FileCheck2 size={14} aria-hidden="true" />
            <span className="cut grow">opp_beta_002 · 商机 B</span>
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
            <Link href="/opportunities" className="btn ghost" aria-label="返回商机列表">
              <ArrowLeft size={15} aria-hidden="true" />
              <span className={styles.desktopOnlyLabel}>商机列表</span>
            </Link>
            <div className="grow cut">
              <strong>{detail.codeName}</strong>
              <span
                className={styles.desktopOnlyLabel}
                style={{ color: 'var(--mut)', marginLeft: 8 }}
              >
                03 商机查证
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
                  <Minimize2 size={15} aria-hidden="true" />
                ) : (
                  <Maximize2 size={15} aria-hidden="true" />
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
            {/* Revocation Guard Banner */}
            {revoked && (
              <div
                className={styles.revokedCard}
                role="alert"
                data-testid="revoked-banner"
              >
                <div className="between wrap" style={{ gap: 10 }}>
                  <div className="h">
                    <ShieldAlert size={18} aria-hidden="true" />
                    <strong>权限已撤回 · 过期提交按钮已全部禁用</strong>
                  </div>
                  <Link href="/login" className="btn primary">
                    重新验证身份
                  </Link>
                </div>
                <span style={{ fontSize: 13 }}>
                  已清空本商机本地缓存。严禁在撤权后提交补证、核查投影或 03→04
                  放行准备。
                </span>
              </div>
            )}

            {/* Header Metadata */}
            <div className="between wrap" style={{ gap: 8, marginBottom: 8 }}>
              <span className="caps" data-role-slot="X5">
                03 商机查证 · {detail.opportunityId}
              </span>
              <div className="h wrap" style={{ gap: 6 }}>
                <span data-testid="evidence-version-badge">
                  <Badge tone="info">
                    v{detail.evidenceVersion} · If-Match &quot;v
                    {detail.evidenceVersion}&quot;
                  </Badge>
                </span>
                <Badge
                  tone={detail.dataSource === 'live_server' ? 'good' : 'info'}
                >
                  {detail.dataSource === 'live_server'
                    ? '实时服务端回执'
                    : '合成离线回退'}
                </Badge>
                <Badge tone="neutral">policyEpoch v{detail.policyEpoch}</Badge>
              </div>
            </div>

            <h1 className={styles.breakWord} style={{ marginBottom: 12 }}>
              {detail.title}
            </h1>

            {/* Mandatory Source Read-Only Boundary Banner */}
            <div
              className={styles.readonlyBanner}
              data-testid="source-readonly-banner"
            >
              <div className="h">
                <Lock size={15} aria-hidden="true" />
                <strong>{detail.sourceReadOnlyStatement}</strong>
              </div>
              <small style={{ color: 'inherit' }}>
                #02 / #03 硬边界 · 严禁推断未签合同、客户收货或并发吞吐达标
              </small>
            </div>

            {/* Stale Approval Invalidated Banner */}
            {detail.staleApprovalsInvalidated && (
              <div
                className="notice warn"
                role="status"
                data-testid="stale-approval-invalidated-banner"
                style={{ marginBottom: 16 }}
              >
                <AlertTriangle size={16} aria-hidden="true" />
                <div className="grow">
                  <strong>
                    换证触发旧审批立即失效（evidenceVersion → v
                    {detail.evidenceVersion}）
                  </strong>
                  <div style={{ fontSize: 12.5 }}>
                    所有基于旧版本的可见 03→04 放行单与 04
                    单页审批已失效，须按最新证据重新核验并签发。
                  </div>
                </div>
              </div>
            )}

            {/* 4-Section Strictly Separated Evidence Board (#02 / #03) */}
            <section
              aria-label="四分区证据核验面板"
              data-testid="evidence-board"
              className={styles.evidenceGrid}
            >
              {/* Section 1: Facts */}
              <div
                className={styles.sectionCard}
                data-testid="evidence-section-facts"
              >
                <div className={styles.sectionHeader}>
                  <h2>1. 可核验事实 (Facts)</h2>
                  <Badge tone="info">{detail.facts.length} 条依据</Badge>
                </div>
                {detail.facts.map((fact) => (
                  <div key={fact.factId} className={styles.itemBox}>
                    <div className="between wrap" style={{ gap: 6 }}>
                      <strong className={styles.breakWord}>
                        {fact.sourceTitle}
                      </strong>
                      <Badge tone={fact.expired ? 'bad' : 'good'}>
                        {fact.expired ? '已过期' : fact.observedDate}
                      </Badge>
                    </div>
                    <p className={styles.breakWord} style={{ fontSize: 13 }}>
                      {fact.statement}
                    </p>
                    <small className={`mono ${styles.breakWord}`}>
                      {fact.evidenceId} · v{fact.evidenceVersion} ·{' '}
                      {fact.digestPreview}
                    </small>
                  </div>
                ))}
              </div>

              {/* Section 2: Conflicts */}
              <div
                className={styles.sectionCard}
                data-testid="evidence-section-conflicts"
              >
                <div className={styles.sectionHeader}>
                  <h2>2. 冲突点 (Conflicts)</h2>
                  <Badge tone={detail.conflicts.length > 0 ? 'warn' : 'good'}>
                    {detail.conflicts.length} 项冲突
                  </Badge>
                </div>
                {detail.conflicts.length === 0 ? (
                  <div className="notice soft">
                    <span>当前已授权证据中未发现报价或日期冲突。</span>
                  </div>
                ) : (
                  detail.conflicts.map((conf) => (
                    <div
                      key={conf.conflictId}
                      className={`${styles.itemBox} ${styles.itemBoxWarn}`}
                    >
                      <strong className={styles.breakWord}>{conf.topic}</strong>
                      <div style={{ fontSize: 13 }} className={styles.breakWord}>
                        <div>• 依据 A：{conf.claimA}</div>
                        <div>• 依据 B：{conf.claimB}</div>
                      </div>
                      <small className="mono">
                        关联证据：{conf.evidenceIds.join(', ')}
                      </small>
                    </div>
                  ))
                )}
              </div>

              {/* Section 3: Missing Evidence */}
              <div
                className={styles.sectionCard}
                data-testid="evidence-section-missing"
              >
                <div className={styles.sectionHeader}>
                  <h2>3. 缺失证据 (Missing Evidence)</h2>
                  <Badge
                    tone={
                      detail.missingEvidence.some((m) => !m.supplemented)
                        ? 'bad'
                        : 'good'
                    }
                  >
                    {detail.missingEvidence.filter((m) => !m.supplemented).length}{' '}
                    项待补
                  </Badge>
                </div>
                {detail.missingEvidence.map((miss) => (
                  <div
                    key={miss.itemKey}
                    className={`${styles.itemBox}${
                      !miss.supplemented && miss.blocksStage04Release
                        ? ` ${styles.itemBoxBad}`
                        : ''
                    }`}
                  >
                    <div className="between wrap" style={{ gap: 6 }}>
                      <code className="mono">{miss.itemKey}</code>
                      <Badge
                        tone={
                          miss.supplemented
                            ? 'good'
                            : miss.blocksStage04Release
                              ? 'bad'
                              : 'warn'
                        }
                      >
                        {miss.supplemented
                          ? '已提交补证'
                          : miss.blocksStage04Release
                            ? '阻塞 03→04 放行'
                            : '补件项'}
                      </Badge>
                    </div>
                    <p className={styles.breakWord} style={{ fontSize: 13 }}>
                      {miss.description}
                    </p>
                  </div>
                ))}
              </div>

              {/* Section 4: Next Steps */}
              <div
                className={styles.sectionCard}
                data-testid="evidence-section-next-steps"
              >
                <div className={styles.sectionHeader}>
                  <h2>4. 建议下一步 (Next Steps)</h2>
                  <Badge tone="neutral">只读建议</Badge>
                </div>
                <ol
                  style={{
                    margin: 0,
                    paddingLeft: 18,
                    display: 'grid',
                    gap: 8,
                    fontSize: 13,
                    color: 'var(--sub)',
                  }}
                >
                  {detail.nextSteps.map((step, index) => (
                    <li key={index} className={styles.breakWord}>
                      {step}
                    </li>
                  ))}
                </ol>
              </div>
            </section>

            {/* Interactive Evidence Supplement Form & US-038 L0 Impact Check */}
            <Card
              title="补证换版与 US-038 换证影响核查（L0 快速路径）"
              subtitle={`If-Match: "v${detail.evidenceVersion}"`}
            >
              <form
                onSubmit={handleSubmitSupplement}
                data-testid="evidence-supplement-form"
                className={styles.formGrid}
              >
                <label className={styles.fieldLabel}>
                  <span>补证来源标题</span>
                  <input
                    type="text"
                    required
                    disabled={revoked || submittingSupp}
                    value={suppTitle}
                    data-testid="supplement-title-input"
                    placeholder="例如：买单人书面确认函（脱敏扫描件）"
                    className={styles.textInput}
                    onChange={(e) => setSuppTitle(e.target.value)}
                  />
                </label>

                <label className={styles.fieldLabel}>
                  <span>对应缺失证据项</span>
                  <select
                    disabled={revoked || submittingSupp}
                    value={suppMissingKey}
                    data-testid="supplement-key-select"
                    className={styles.selectInput}
                    onChange={(e) => setSuppMissingKey(e.target.value)}
                  >
                    {detail.missingEvidence.map((m) => (
                      <option key={m.itemKey} value={m.itemKey}>
                        {m.itemKey} — {m.description.slice(0, 24)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={`${styles.fieldLabel} ${styles.fieldFull}`}>
                  <span>可核验摘录（源台账只读，不虚构签约或性能承诺）</span>
                  <textarea
                    required
                    disabled={revoked || submittingSupp}
                    value={suppExcerpt}
                    data-testid="supplement-excerpt-input"
                    placeholder="填写新增可核验事实摘录，提交后将携带 If-Match 换版并自动使旧版 03→04 放行失效..."
                    className={styles.textArea}
                    onChange={(e) => setSuppExcerpt(e.target.value)}
                  />
                </label>

                <label className={styles.fieldLabel}>
                  <span>证据观测日期</span>
                  <input
                    type="date"
                    disabled={revoked || submittingSupp}
                    value={suppDate}
                    className={styles.textInput}
                    onChange={(e) => setSuppDate(e.target.value)}
                  />
                </label>

                <div
                  className={styles.actionRow}
                  style={{ alignSelf: 'end', justifyContent: 'flex-end' }}
                >
                  <Button
                    type="button"
                    disabled={revoked}
                    data-testid="l0-impact-check-btn"
                    onClick={handleRunL0Impact}
                  >
                    <Zap size={14} aria-hidden="true" />
                    <span>US-038 换证影响核查 (L0)</span>
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={revoked || submittingSupp}
                    data-testid="supplement-submit-btn"
                  >
                    <FilePlus2 size={14} aria-hidden="true" />
                    <span>
                      {submittingSupp
                        ? '正在提交补证...'
                        : `提交补证 (If-Match v${detail.evidenceVersion})`}
                    </span>
                  </Button>
                </div>
              </form>

              {suppFeedback && (
                <div
                  className={`notice ${suppFeedback.tone === 'good' ? 'soft' : 'warn'}`}
                  role="status"
                  data-testid="supplement-feedback"
                  style={{ marginTop: 12 }}
                >
                  <CheckCircle2 size={15} aria-hidden="true" />
                  <span className="grow">{suppFeedback.text}</span>
                </div>
              )}

              {/* L0 Fast-Path Impact Projection Panel */}
              {l0Impact && (
                <div
                  className={styles.impactPanel}
                  data-testid="l0-impact-check-panel"
                >
                  <div className="between wrap" style={{ gap: 8 }}>
                    <strong>
                      US-038 授权失效投影（L0 Fast-Path ·{' '}
                      {l0Impact.effectiveElapsedMs}ms / hitCap{' '}
                      {l0Impact.hitCapMs}ms）
                    </strong>
                    <span data-testid="opp-beta-unaffected-badge">
                      <Badge tone="good">
                        对照商机 {l0Impact.unaffectedOpportunityId} 未受影响
                      </Badge>
                    </span>
                  </div>

                  <div style={{ fontSize: 13 }} className={styles.breakWord}>
                    <div>
                      • 当前可见受影响放行单（
                      {l0Impact.projection.authorizedInvalidatedReleaseIds.length}
                      ）：
                      <code className="mono">
                        {l0Impact.projection.authorizedInvalidatedReleaseIds.join(
                          ', ',
                        ) || '无'}
                      </code>
                    </div>
                    <div>
                      • 当前可见受影响 04 交付件（
                      {
                        l0Impact.projection.authorizedInvalidatedArtifactIds
                          .length
                      }
                      ）：
                      <code className="mono">
                        {l0Impact.projection.authorizedInvalidatedArtifactIds.join(
                          ', ',
                        ) || '无'}
                      </code>
                    </div>
                    <div>
                      • 授权可见失效总数：
                      <strong data-testid="l0-visible-invalidated-count">
                        {l0Impact.projection.authorizedVisibleInvalidatedCount}
                      </strong>
                      （G05 严格隔离：隐藏依赖零泄露）
                    </div>
                    <div>• 下一步：{l0Impact.projection.nextRecommendedAction}</div>
                  </div>
                  <small>{l0Impact.modeNote}</small>
                </div>
              )}
            </Card>

            {/* Per-Item 3-Field Release Selection Checklist (03 -> 04 Prep) */}
            <div style={{ marginTop: 16 }}>
              <Card
                title="03→04 脱敏放行三字段逐项核对清单"
                subtitle="仅由主控面签发 releaseId · 04 不可自签"
              >
                <div
                  data-testid="release-three-field-checklist"
                  style={{ display: 'grid', gap: 10 }}
                >
                  {detail.threeFieldChecklist.map((field) => (
                    <label
                      key={field.key}
                      className={styles.checklistItem}
                      data-testid={`release-field-${field.key}`}
                    >
                      <input
                        type="checkbox"
                        checked={field.selected}
                        disabled={revoked}
                        onChange={() => handleToggleChecklist(field.key)}
                      />
                      <div className="grow" style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', fontSize: 13 }}>
                          {field.label}
                        </strong>
                        <span
                          className={styles.breakWord}
                          style={{ fontSize: 12.5, color: 'var(--sub)' }}
                        >
                          {field.valuePreview}
                        </span>
                      </div>
                    </label>
                  ))}

                  {prepBlockerReason && (
                    <div
                      className="notice warn"
                      data-testid="release-checklist-blocker"
                    >
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>{prepBlockerReason}</span>
                    </div>
                  )}

                  {preparedTarget && (
                    <div
                      className="notice soft"
                      role="status"
                      data-testid="release-prep-receipt"
                    >
                      <ShieldCheck size={15} aria-hidden="true" />
                      <span>
                        {preparedTarget.detail.dataSource === 'live_server'
                          ? `正式数据 · 三字段核对已在本地准备（证据 v${preparedTarget.evidenceVersion}）。草稿创建和批准须在服务端完成。`
                          : `离线演练 · 三字段核对已在本地准备（证据 v${preparedTarget.evidenceVersion}）。`}
                      </span>
                    </div>
                  )}

                  <div className={styles.actionRow}>
                    <Button
                      variant="primary"
                      disabled={!prepTarget}
                      data-testid="release-prep-submit-btn"
                      onClick={() =>
                        setPreparedDetail(prepTarget?.detail ?? null)
                      }
                    >
                      <span>
                        本地准备 03→04（{checklistReadiness?.selectedCount}/
                        {checklistReadiness?.totalCount}）
                      </span>
                    </Button>
                    {preparedTarget && (
                      <Link
                        className="btn"
                        prefetch={false}
                        href={buildDeliverablesHref(
                          preparedTarget.detail.opportunityId,
                          preparedTarget.evidenceVersion,
                        )}
                      >
                        前往 04 交付物
                      </Link>
                    )}
                  </div>
                </div>
              </Card>
            </div>
          </div>

          {/* Sticky Bottom Action Bar */}
          <BottomBar>
            <Button
              data-testid="opportunity-simulate-revoke-btn"
              onClick={() => defaultScopedCache.clearAllOnRevocation()}
            >
              模拟撤权锁定
            </Button>
            <Button
              disabled={revoked}
              data-testid="bottom-l0-check-btn"
              onClick={handleRunL0Impact}
            >
              运行 L0 影响核查
            </Button>
          </BottomBar>
        </StagePane>

        {/* 4. Desktop Right Inspector Pane */}
        <InspectorPane title="可见放行单与版本状态">
          <div className="detail">
            <i>证据版本</i>
            <strong className="mono">v{detail.evidenceVersion}</strong>
          </div>
          <div className="detail">
            <i>策略纪元</i>
            <span className="mono">v{detail.policyEpoch}</span>
          </div>
          <div className="detail">
            <i>买单人核验</i>
            <Badge tone={detail.buyerVerified ? 'good' : 'warn'}>
              {detail.buyerVerified ? '已核验' : '未确认'}
            </Badge>
          </div>
          <div className="rule" />
          <small style={{ display: 'block', marginBottom: 8 }}>
            当前可见放行单（仅授权投影）
          </small>
          {detail.visibleReleases.map((rel) => (
            <div
              key={rel.releaseId}
              className={styles.itemBox}
              style={{ marginBottom: 8 }}
              data-testid={`visible-release-${rel.releaseId}`}
            >
              <div className="between wrap" style={{ gap: 6 }}>
                <code className="mono">{rel.releaseId}</code>
                <Badge tone={rel.status === 'active' ? 'good' : 'bad'}>
                  {rel.status === 'active' ? '有效' : '已失效'}
                </Badge>
              </div>
              <span style={{ fontSize: 12.5 }}>{rel.serviceName}</span>
            </div>
          ))}
        </InspectorPane>

        {/* Mobile Navigation Drawer */}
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
    </FocusGuard>
  );
}
