'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Layers,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { defaultScopedCache } from '@/client-runtime';
import { Badge, Button, Card } from '@/ui/harness';
import type {
  BudgetLimitConfig,
  UsagePeriodPreset,
  UsageSummaryResult,
} from '@/ai/metering';
import {
  DEFAULT_INDEPENDENT_SIBLING_BRANCHES,
  USAGE_DRILLDOWN_TABS,
  USAGE_PERIOD_OPTIONS,
  formatCurrencyMap,
  formatDurationSeconds,
  formatMicrosMoney,
  formatTokenLabel,
  getBucketsForTab,
  getCostStatusDisplay,
  type UsageTabId,
  type UsageWorkspaceInitialData,
} from './model';
import styles from './usage.module.css';
import { BillingReconcilePanel } from './BillingReconcilePanel';
import { UsageAudit } from './cross/UsageAudit';

export interface UsageWorkspaceProps {
  initialData: UsageWorkspaceInitialData;
}

type UsageFilters = Readonly<{ period: UsagePeriodPreset; model: string }>;

const INITIAL_USAGE_FILTERS: UsageFilters = { period: 'all', model: '' };

type UsageSnapshot = Readonly<{
  filters: UsageFilters;
  data: UsageWorkspaceInitialData;
}>;

type UsageSummaryResponseData = UsageSummaryResult &
  Omit<UsageWorkspaceInitialData, 'summary'>;

type UsageRefreshScope = {
  filters: UsageFilters;
  request: AbortController | null;
};

type UsageStatusMessage = {
  tone: 'good' | 'warn' | 'bad';
  text: string;
  source?: 'summary';
};

export function UsageWorkspace({ initialData }: UsageWorkspaceProps) {
  const [filters, setFilters] = useState(INITIAL_USAGE_FILTERS);
  const [snapshot, setSnapshot] = useState<UsageSnapshot>({
    filters: INITIAL_USAGE_FILTERS,
    data: initialData,
  });
  const { summary, accounts, limits, reservations, scopeVisibility } = snapshot.data;
  const { period, model: selectedModel } = filters;
  const refreshScope = useRef<UsageRefreshScope | null>(null);

  const [activeTab, setActiveTab] = useState<UsageTabId>('workItem');
  const [selectedBucketKey, setSelectedBucketKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [statusMessage, setStatusMessage] = useState<UsageStatusMessage | null>(null);

  // Responsible-Person Manual Close workflow state
  const [selectedReservationId, setSelectedReservationId] = useState<string>(
    () =>
      initialData.reservations.find(
        (r) =>
          r.reservation.status === 'pending_remote_unknown' ||
          r.reservation.status === 'manual_closed',
      )?.reservation.reservationId ??
      initialData.reservations[0]?.reservation.reservationId ??
      '',
  );
  const [riskAcceptanceNote, setRiskAcceptanceNote] = useState<string>(
    '远端模型通道长时间未返回回执，本人作为项目负责人确认承担最坏情形费用上界风险，同意保持原预占锁定直至正式账单对账核销。',
  );
  const [upperBoundYuan, setUpperBoundYuan] = useState<string>('4.60');
  const [selectedSiblingBranches, setSelectedSiblingBranches] = useState<
    string[]
  >(['branch_compliance_check', 'branch_competitor_scan']);
  const [reconciliationRef, setReconciliationRef] = useState<string>(
    'INV-2026-12-0089',
  );
  const [reconciledCostYuan, setReconciledCostYuan] = useState<string>('3.00');
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);

  // Budget limit inline editor state
  const [editingLimitId, setEditingLimitId] = useState<string | null>(null);
  const [draftPerTurnYuan, setDraftPerTurnYuan] = useState<string>('');
  const [draftMaxTools, setDraftMaxTools] = useState<string>('');

  useLayoutEffect(() => {
    const scope: UsageRefreshScope = { filters: INITIAL_USAGE_FILTERS, request: null };
    refreshScope.current = scope;

    const invalidate = () => {
      refreshScope.current = null;
      scope.request?.abort();
    };
    const unsubscribe = defaultScopedCache.subscribeRevocation(() => {
      invalidate();
      setRevokedCleared(true);
      setSnapshot(({ filters, data }) => ({
        filters,
        data: { ...data, reservations: [], accounts: [], limits: [] },
      }));
    });
    return () => {
      unsubscribe();
      invalidate();
    };
  }, []);

  useEffect(() => {
    if (!refreshScope.current) return;
    defaultScopedCache.set(
      { tenantId: summary.scope.tenantId, opportunityId: 'usage_ledger' },
      'usage_summary_generated_at',
      summary.generatedAt,
    );
  }, [summary.generatedAt, summary.scope.tenantId]);

  const snapshotMatchesFilters = snapshot.filters === filters;
  const canDrillDown = snapshotMatchesFilters && !loading;

  const activeBuckets = useMemo(
    () => getBucketsForTab(summary, activeTab),
    [summary, activeTab],
  );

  const selectedBucket = useMemo(
    () =>
      canDrillDown
        ? activeBuckets.find((b) => b.key === selectedBucketKey) ?? null
        : null,
    [activeBuckets, canDrillDown, selectedBucketKey],
  );

  const drilldownLeaves = useMemo(() => {
    if (!selectedBucket) return [];
    const ids = new Set(selectedBucket.leafRequestIds);
    return summary.leafEvents.filter((ev) => ids.has(ev.leafRequestId));
  }, [selectedBucket, summary.leafEvents]);

  const activeReservation = useMemo(
    () =>
      reservations.find(
        (r) => r.reservation.reservationId === selectedReservationId,
      ) ?? null,
    [reservations, selectedReservationId],
  );

  const distinctModels = useMemo(() => {
    const models = new Set<string>();
    if (selectedModel) models.add(selectedModel);
    for (const ev of summary.leafEvents) {
      models.add(ev.requestedModel);
      if (ev.actualModel) models.add(ev.actualModel);
    }
    return Array.from(models).sort();
  }, [selectedModel, summary.leafEvents]);

  const refreshSummary = async () => {
    const scope = refreshScope.current;
    if (!scope) return;

    const requestedFilters = scope.filters;
    const request = new AbortController();
    const previousRequest = scope.request;
    scope.request = request;
    previousRequest?.abort();

    // A request owns the UI only while both its mount and controller are current.
    const isCurrent = () => refreshScope.current === scope && scope.request === request;
    setLoading(true);
    setSelectedBucketKey(null);
    setStatusMessage((message) => message?.source === 'summary' ? null : message);
    try {
      const qs = new URLSearchParams({ period: requestedFilters.period });
      if (requestedFilters.model) qs.set('model', requestedFilters.model);

      const response = await fetch(`/api/v1/usage/summary?${qs.toString()}`, {
        method: 'GET',
        credentials: 'include',
        signal: request.signal,
        headers: {
          Accept: 'application/json',
        },
      });
      if (!isCurrent()) return;
      if (response.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await response.json()) as {
        ok: boolean;
        data?: UsageSummaryResponseData;
        message?: string;
      };
      if (!isCurrent()) return;
      if (json.ok && json.data) {
        const { accounts, limits, reservations, scopeVisibility, ...summary } = json.data;
        setSnapshot({
          filters: requestedFilters,
          data: { summary, accounts, limits, reservations, scopeVisibility },
        });
      } else {
        setStatusMessage({
          source: 'summary',
          tone: 'bad',
          text: json.message ?? '刷新用量数据失败',
        });
      }
    } catch {
      if (!isCurrent()) return;
      setStatusMessage({
        source: 'summary',
        tone: 'warn',
        text: '网络请求暂未完成，当前继续保留上次已核验快照',
      });
    } finally {
      if (isCurrent()) {
        scope.request = null;
        setLoading(false);
      }
    }
  };

  const changeFilters = (change: Partial<UsageFilters>) => {
    const scope = refreshScope.current;
    if (!scope) return;
    const nextFilters = { ...scope.filters, ...change };
    scope.filters = nextFilters;
    setFilters(nextFilters);
    void refreshSummary();
  };

  const toggleSiblingBranch = (branchId: string) => {
    setSelectedSiblingBranches((prev) =>
      prev.includes(branchId)
        ? prev.filter((id) => id !== branchId)
        : [...prev, branchId],
    );
  };

  const handleExecuteManualClose = async () => {
    if (!activeReservation) return;
    const parsedYuan = Number.parseFloat(upperBoundYuan);
    if (!Number.isFinite(parsedYuan) || parsedYuan <= 0) {
      setStatusMessage({
        tone: 'bad',
        text: '未知费用上界必须大于 0 元（严禁按零估计）',
      });
      return;
    }
    if (riskAcceptanceNote.trim().length < 10) {
      setStatusMessage({
        tone: 'bad',
        text: '请填写不少于 10 字的风险承担说明',
      });
      return;
    }

    const upperBoundMicros = Math.round(parsedYuan * 1_000_000);
    setSubmittingAction('manual_close');
    setStatusMessage(null);

    try {
      const expectedVersion =
        activeReservation.reservation.status === 'pending_remote_unknown'
          ? 1
          : 2;
      const response = await fetch(
        `/api/v1/metering/reservations/${encodeURIComponent(activeReservation.reservation.reservationId)}/manual-close`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'If-Match': `"v${expectedVersion}"`,
            'Idempotency-Key': `mc_${activeReservation.reservation.reservationId}_${Date.now()}`,
          },
          body: JSON.stringify({
            riskAcceptanceNote: riskAcceptanceNote.trim(),
            unknownCostUpperBoundMicros: upperBoundMicros,
            independentBranchIds: selectedSiblingBranches,
            executionMode: 'byok',
          }),
        },
      );
      if (response.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await response.json()) as {
        ok: boolean;
        message?: string;
        data?: {
          permanentlyExcludedOperationId: string;
          unfreezableIndependentBranches: string[];
        };
      };
      if (!json.ok) {
        setStatusMessage({
          tone: 'bad',
          text: json.message ?? '人工结案未获授权或校验失败',
        });
        return;
      }

      const branchCount = json.data?.unfreezableIndependentBranches.length ?? 0;
      setStatusMessage({
        tone: 'good',
        text: `已完成负责人人工结案：原预占继续锁定待正式对账核销，操作号 ${json.data?.permanentlyExcludedOperationId ?? ''} 已永久禁止重发执行票据，已标记 ${branchCount} 条无依赖独立分支可局部解冻。`,
      });
      await refreshSummary();
    } catch {
      setStatusMessage({
        tone: 'bad',
        text: '提交负责人人工结案时网络异常，未释放原预占',
      });
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleExecuteReconcileRelease = async () => {
    if (!activeReservation) return;
    const parsedYuan = Number.parseFloat(reconciledCostYuan);
    if (!Number.isFinite(parsedYuan) || parsedYuan < 0) {
      setStatusMessage({
        tone: 'bad',
        text: '请输入有效的正式对账实结金额（>= 0 元）',
      });
      return;
    }
    if (reconciliationRef.trim().length < 4) {
      setStatusMessage({
        tone: 'bad',
        text: '请填写有效的正式账单对账凭证号（至少 4 位）',
      });
      return;
    }

    const reconciledMicros = Math.round(parsedYuan * 1_000_000);
    setSubmittingAction('reconcile_release');
    setStatusMessage(null);

    try {
      const response = await fetch(
        `/api/v1/metering/reservations/${encodeURIComponent(activeReservation.reservation.reservationId)}/reconcile-release`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Idempotency-Key': `rr_${activeReservation.reservation.reservationId}_${Date.now()}`,
          },
          body: JSON.stringify({
            reconciliationRef: reconciliationRef.trim(),
            reconciledCostMicros: reconciledMicros,
            executionMode: 'byok',
          }),
        },
      );
      if (response.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await response.json()) as {
        ok: boolean;
        message?: string;
        data?: {
          permanentlyExcludedOperationId: string;
        };
      };
      if (!json.ok) {
        setStatusMessage({
          tone: 'bad',
          text: json.message ?? '正式对账核销释放失败',
        });
        return;
      }

      setStatusMessage({
        tone: 'good',
        text: `正式对账核销完成（凭证 ${reconciliationRef.trim()}）：原预占已按实结金额核销释放，操作号 ${json.data?.permanentlyExcludedOperationId ?? ''} 仍永久禁止重发执行票据。`,
      });
      await refreshSummary();
    } catch {
      setStatusMessage({
        tone: 'bad',
        text: '提交正式对账核销时网络异常',
      });
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleSaveLimit = async (limit: BudgetLimitConfig) => {
    const perTurnYuan = Number.parseFloat(draftPerTurnYuan);
    const maxTools = Number.parseInt(draftMaxTools, 10);
    if (!Number.isFinite(perTurnYuan) || perTurnYuan <= 0) {
      setStatusMessage({ tone: 'bad', text: '单轮预算上限必须大于 0 元' });
      return;
    }
    if (!Number.isSafeInteger(maxTools) || maxTools <= 0) {
      setStatusMessage({ tone: 'bad', text: '单轮工具限额必须为正整数' });
      return;
    }

    setSubmittingAction(`limit_${limit.limitId}`);
    setStatusMessage(null);

    try {
      const response = await fetch('/api/v1/metering/limits', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'If-Match': `"v${limit.version}"`,
          'Idempotency-Key': `lim_${limit.limitId}_v${limit.version}_${Date.now()}`,
        },
        body: JSON.stringify({
          limitId: limit.limitId,
          perTurnMaxCostMicros: Math.round(perTurnYuan * 1_000_000),
          maxToolCallsPerTurn: maxTools,
        }),
      });
      if (response.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await response.json()) as { ok: boolean; message?: string };
      if (!json.ok) {
        setStatusMessage({
          tone: 'bad',
          text: json.message ?? '预算限额更新失败（请确认版本与权限）',
        });
        return;
      }
      setEditingLimitId(null);
      setStatusMessage({
        tone: 'good',
        text: `已更新项目预算限额（版本推进至 v${limit.version + 1}），独立计费与禁止静默切户护栏保持生效。`,
      });
      await refreshSummary();
    } catch {
      setStatusMessage({ tone: 'bad', text: '更新预算限额时网络异常' });
    } finally {
      setSubmittingAction(null);
    }
  };

  if (revokedCleared) {
    return (
      <Card title="用量台账已清屏" subtitle="权限或会话已变更">
        <p>
          检测到会话撤销或权限收紧，本端缓存的费用明细与预占视图已立即清空，请重新登录后再查看授权范围内的数据。
        </p>
      </Card>
    );
  }

  const totalUnknownUpper = summary.totals.unknownCostUpperBoundMicros ?? 0;
  const hasUnknownExposure =
    totalUnknownUpper > 0 || summary.totals.pendingUnknownCount > 0;

  return (
    <div className={styles.usageRoot} data-testid="usage-workspace-root">
      {/* Scope & Provenance Header */}
      <div className={styles.filterBar}>
        <div className={styles.filterGroup} role="group" aria-label="统计周期筛选">
          {USAGE_PERIOD_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`${styles.periodBtn}${period === opt.id ? ` ${styles.periodBtnActive}` : ''}`}
              aria-pressed={period === opt.id}
              data-testid={`usage-period-${opt.id}`}
              onClick={() => changeFilters({ period: opt.id })}
            >
              {opt.label}
            </button>
          ))}
          <select
            aria-label="按模型筛选"
            className={styles.selectInput}
            value={selectedModel}
            data-testid="usage-model-filter"
            onChange={(e) => changeFilters({ model: e.target.value })}
          >
            <option value="">全部模型</option>
            {distinctModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.filterGroup}>
          <Badge tone="info">{scopeVisibility.visibilityLabel}</Badge>
          <small className="h" style={{ gap: 4 }}>
            <Clock size={13} aria-hidden="true" />
            <span>
              时区 {summary.timezone} · 更新 {summary.generatedAt.slice(0, 19).replace('T', ' ')}
            </span>
          </small>
          {!snapshotMatchesFilters && <small>显示上次已核验快照</small>}
          <Button
            variant="ghost"
            onClick={() => void refreshSummary()}
            disabled={loading}
            aria-label="刷新用量汇总"
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>{loading ? '同步中' : '刷新'}</span>
          </Button>
        </div>
      </div>

      {/* Status feedback banner */}
      {statusMessage && (
        <div
          className={`notice ${statusMessage.tone === 'good' ? 'soft' : 'warn'}`}
          role="status"
          data-testid="usage-status-banner"
        >
          {statusMessage.tone === 'good' ? (
            <CheckCircle2 size={16} aria-hidden="true" />
          ) : (
            <AlertTriangle size={16} aria-hidden="true" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Mandatory BYOS Disclaimer Metadata if BYOS records are present */}
      {summary.executionModeDisclaimer.containsByosInternalSelfUse && (
        <div
          className="notice warn"
          role="note"
          data-testid="usage-byos-disclaimer"
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <div className="grow">
            <strong>当前台账包含内部自用订阅通道记录</strong>
            <div>{summary.executionModeDisclaimer.internalSelfUseNotice}</div>
          </div>
        </div>
      )}

      {/* 4 Commercial KPI Cards */}
      <section className={styles.kpiGrid} aria-label="核心费用与未知敞口总览">
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>已精确结算费用（按币种）</span>
          <strong className={styles.kpiValue} data-testid="kpi-settled-cost">
            {formatCurrencyMap(
              summary.totals.costsByCurrency,
              'settledCostMicros',
              summary.totals.activeCurrencies,
            )}
          </strong>
          <span className={styles.kpiSub}>
            唯一叶请求 {summary.totals.leafRequestCount} 笔 · 不重复计父级合计
          </span>
        </div>

        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>预占锁定金额</span>
          <strong className={styles.kpiValue} data-testid="kpi-held-reservation">
            {formatCurrencyMap(
              summary.totals.costsByCurrency,
              'heldReservationMicros',
              summary.totals.activeCurrencies,
            )}
          </strong>
          <span className={styles.kpiSub}>
            待核与人工结案预占在正式对账前均保持锁定
          </span>
        </div>

        <div
          className={`${styles.kpiCard}${hasUnknownExposure ? ` ${styles.kpiCardWarn}` : ''}`}
          data-testid="kpi-unknown-exposure-card"
        >
          <span className={styles.kpiLabel}>待核未知费用上界（绝不计零）</span>
          <strong className={styles.kpiValue} data-testid="kpi-unknown-upper-bound">
            {formatCurrencyMap(
              summary.totals.costsByCurrency,
              'unknownCostUpperBoundMicros',
              summary.totals.activeCurrencies,
            )}
          </strong>
          <span className={styles.kpiSub}>
            待核笔数：{summary.totals.pendingUnknownCount} 笔 · 绝不与已结算金额混加或按 0 归并
          </span>
        </div>

        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>订阅与本地算力分列</span>
          <strong className={styles.kpiValue}>
            本地 {formatDurationSeconds(summary.totals.localComputeDurationMs)}
          </strong>
          <span className={styles.kpiSub}>
            订阅 {summary.totals.subscriptionUsage.requestCount} 笔（不折算 API 费）· 本地算力非免费
          </span>
        </div>
      </section>

      {/* Multi-level Drill-down Ledger */}
      <Card
        title="多维叶请求用量与费用明细"
        subtitle="唯一请求号去重累计 · 缓存命中与推理子项不重复加总 · 工具次数与模型调用分列"
      >
        <div
          className={styles.tabBar}
          role="tablist"
          aria-label="用量多维下钻视图"
        >
          {USAGE_DRILLDOWN_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`${styles.tabBtn}${activeTab === tab.id ? ` ${styles.tabBtnActive}` : ''}`}
              data-testid={`usage-tab-${tab.id}`}
              onClick={() => {
                setActiveTab(tab.id);
                setSelectedBucketKey(null);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div style={{ marginTop: 12 }}>
          <div className={styles.tableWrap}>
            <table className={styles.ledgerTable} data-testid="usage-rollup-table">
              <thead>
                <tr>
                  <th>分组维度</th>
                  <th className={styles.numRight}>模型调用 / 工具</th>
                  <th className={styles.numRight}>已核 Token</th>
                  <th className={styles.numRight}>已结算费用</th>
                  <th className={styles.numRight}>预占锁定</th>
                  <th
                    className={`${styles.numRight} ${styles.unknownColHead}`}
                    data-testid="col-unknown-upper-bound"
                  >
                    待核未知费用上界
                  </th>
                  <th className={styles.numRight}>本地算力 / 订阅</th>
                </tr>
              </thead>
              <tbody>
                {activeBuckets.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      当前筛选条件下暂无授权范围内的用量记录（无记录与无权限已严格区分）。
                    </td>
                  </tr>
                ) : (
                  activeBuckets.map((bucket) => {
                    const isSelected = selectedBucketKey === bucket.key;
                    const unknownActive =
                      bucket.pendingUnknownCount > 0 ||
                      (bucket.unknownCostUpperBoundMicros ?? 0) > 0;

                    return (
                      <tr
                        key={bucket.key}
                        className={
                          canDrillDown
                            ? `${styles.ledgerRowInteractive}${isSelected ? ` ${styles.ledgerRowSelected}` : ''}`
                            : undefined
                        }
                        onClick={
                          canDrillDown
                            ? () => setSelectedBucketKey(isSelected ? null : bucket.key)
                            : undefined
                        }
                        data-testid={`usage-row-${bucket.key}`}
                      >
                        <td>
                          <strong>{bucket.label}</strong>
                          <div>
                            <small className="mono">{bucket.key}</small>
                            {bucket.stoppedOrFailedCount > 0 && (
                              <>
                                {' · '}
                                <small>
                                  含失败/停止/重答 {bucket.stoppedOrFailedCount} 笔
                                </small>
                              </>
                            )}
                          </div>
                        </td>
                        <td className={styles.numRight}>
                          <div>{bucket.modelCallCount} 次模型</div>
                          <small>{bucket.toolCallCount} 次工具</small>
                        </td>
                        <td className={styles.numRight}>
                          <div>{formatTokenLabel(bucket)}</div>
                          {bucket.tokens.knownCachedInputTokens > 0 && (
                            <small>
                              含缓存 {bucket.tokens.knownCachedInputTokens.toLocaleString('zh-CN')}（不重加）
                            </small>
                          )}
                        </td>
                        <td className={styles.numRight}>
                          {formatCurrencyMap(
                            bucket.costsByCurrency,
                            'settledCostMicros',
                            bucket.activeCurrencies,
                          )}
                        </td>
                        <td className={styles.numRight}>
                          {formatCurrencyMap(
                            bucket.costsByCurrency,
                            'heldReservationMicros',
                            bucket.activeCurrencies,
                          )}
                        </td>
                        <td
                          className={`${styles.numRight}${unknownActive ? ` ${styles.unknownColCell}` : ''}`}
                          data-testid={`unknown-cell-${bucket.key}`}
                        >
                          {unknownActive ? (
                            <>
                              <div>
                                {formatCurrencyMap(
                                  bucket.costsByCurrency,
                                  'unknownCostUpperBoundMicros',
                                  bucket.activeCurrencies,
                                )}
                              </div>
                              <small>{bucket.pendingUnknownCount} 笔待核</small>
                            </>
                          ) : (
                            <span>—</span>
                          )}
                        </td>
                        <td className={styles.numRight}>
                          {bucket.localComputeUsage.requestCount > 0 && (
                            <div>
                              本地 {formatDurationSeconds(bucket.localComputeUsage.durationMs)}
                            </div>
                          )}
                          {bucket.subscriptionUsage.requestCount > 0 && (
                            <small>
                              订阅 {bucket.subscriptionUsage.requestCount} 笔
                            </small>
                          )}
                          {bucket.localComputeUsage.requestCount === 0 &&
                            bucket.subscriptionUsage.requestCount === 0 && (
                              <small>仅 API 计费</small>
                            )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Drill-down Leaf Requests Drawer/Panel */}
          {selectedBucket && (
            <div
              className={styles.drilldownPanel}
              style={{ marginTop: 12 }}
              data-testid="usage-leaf-drilldown"
            >
              <div className="between">
                <div className="h" style={{ gap: 8 }}>
                  <Layers size={15} aria-hidden="true" />
                  <strong>
                    下钻叶请求明细：{selectedBucket.label}（{drilldownLeaves.length} 笔唯一请求）
                  </strong>
                </div>
                <Button
                  variant="ghost"
                  onClick={() => setSelectedBucketKey(null)}
                >
                  收起明细
                </Button>
              </div>

              <div className={styles.tableWrap}>
                <table className={styles.ledgerTable}>
                  <thead>
                    <tr>
                      <th>唯一请求 / 操作号</th>
                      <th>请求模型 → 实际模型</th>
                      <th>状态与归属</th>
                      <th className={styles.numRight}>输入 / 输出 Token</th>
                      <th className={styles.numRight}>结算 / 预占 / 未知上界</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drilldownLeaves.map((ev) => {
                      const st = getCostStatusDisplay(ev.costStatus);
                      return (
                        <tr key={ev.leafRequestId}>
                          <td>
                            <div className="mono">{ev.leafRequestId}</div>
                            <small className="mono">{ev.operationId}</small>
                          </td>
                          <td>
                            <div>{ev.requestedModel}</div>
                            <small>
                              实测：{ev.actualModelDisplay}
                              {ev.modelBindingAnomaly ? '（绑定异常已阻断）' : ''}
                            </small>
                          </td>
                          <td>
                            <Badge tone={st.tone}>{st.label}</Badge>
                            <div>
                              <small>
                                {ev.botName} · {ev.stopReason} · {formatDurationSeconds(ev.durationMs)}
                              </small>
                            </div>
                          </td>
                          <td className={styles.numRight}>
                            {ev.totalTokens !== null ? (
                              <>
                                <div>
                                  {ev.inputTokens?.toLocaleString('zh-CN')} /{' '}
                                  {ev.outputTokens?.toLocaleString('zh-CN')}
                                </div>
                                <small>总计 {ev.totalTokens.toLocaleString('zh-CN')}</small>
                              </>
                            ) : (
                              <span>未知（不换算）</span>
                            )}
                          </td>
                          <td className={styles.numRight}>
                            {ev.billingBasis === 'currency_api' && ev.currency ? (
                              <>
                                <div>
                                  实结{' '}
                                  {ev.settledCostMicros !== null
                                    ? formatMicrosMoney(ev.settledCostMicros, ev.currency)
                                    : '待核'}
                                </div>
                                {ev.heldReservationMicros > 0 && (
                                  <small>
                                    预占 {formatMicrosMoney(ev.heldReservationMicros, ev.currency)}
                                  </small>
                                )}
                                {ev.unknownCostUpperBoundMicros > 0 && (
                                  <div style={{ color: 'var(--warn)', fontWeight: 600 }}>
                                    上界 {formatMicrosMoney(ev.unknownCostUpperBoundMicros, ev.currency)}
                                  </div>
                                )}
                              </>
                            ) : ev.billingBasis === 'local_compute_time' ? (
                              <span>{ev.computeUnitLabel ?? '本地算力耗时（非免费）'}</span>
                            ) : (
                              <span>订阅额度（不折算 API 费）</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* Four-Channel Breakdown (BYOK / agy / Codex / N1X vLLM) */}
      <Card
        title="通道与算力来源分项"
        subtitle="严格区分企业 API 计费、官方订阅额度与私有化本地算力，不混算币种与计量单位"
      >
        <div className={styles.channelGrid} data-testid="usage-channel-breakdown">
          {summary.channelBreakdown.map((ch) => (
            <div key={ch.channelSource} className={styles.channelCard}>
              <div className="between">
                <strong>{ch.label}</strong>
                <Badge
                  tone={
                    ch.executionPath === 'byos_internal_self_use'
                      ? 'warn'
                      : ch.executionPath === 'byok'
                        ? 'info'
                        : 'good'
                  }
                >
                  {ch.requestCount} 笔请求
                </Badge>
              </div>
              <div className={styles.channelMetaRow}>
                <span>额度 / 费用口径</span>
                <strong>{ch.quotaStatusLabel}</strong>
              </div>
              <div className={styles.channelMetaRow}>
                <span>资格与验证状态</span>
                <span>{ch.eligibilityStatusLabel}</span>
              </div>
              <div className={styles.channelMetaRow}>
                <span>更新时间</span>
                <span className="mono">
                  {ch.updatedAt ? ch.updatedAt.slice(0, 19).replace('T', ' ') : '暂无来源时间'}
                </span>
              </div>
              <small>{ch.pricingDisclaimer}</small>
            </div>
          ))}
        </div>
      </Card>

      {/* Responsible-Person Manual Close & Formal Reconciliation Workflow */}
      <Card
        title="待核未知费用处置 · 负责人人工结案与正式对账核销"
        subtitle="仅项目负责人或企业所有者可执行人工结案；人工结案不释放预占，须待正式账单核销后释放"
      >
        <div className={styles.c02Grid} data-testid="manual-close-workflow-card">
          {reservations.length === 0 ? (
            <p>当前授权项目暂无预占记录。</p>
          ) : (
            <>
              <div className="h wrap" style={{ gap: 8 }}>
                {reservations.map((item) => {
                  const st = getCostStatusDisplay(item.reservation.status);
                  const active =
                    item.reservation.reservationId === selectedReservationId;
                  return (
                    <button
                      key={item.reservation.reservationId}
                      type="button"
                      className={`${styles.periodBtn}${active ? ` ${styles.periodBtnActive}` : ''}`}
                      data-testid={`reservation-select-${item.reservation.reservationId}`}
                      onClick={() =>
                        setSelectedReservationId(item.reservation.reservationId)
                      }
                    >
                      <span>{item.botName ?? item.reservation.reservationId}</span>{' '}
                      <small>· {st.label}</small>
                    </button>
                  );
                })}
              </div>

              {activeReservation && (
                <div
                  className={`${styles.reservationCard}${
                    activeReservation.reservation.status ===
                      'pending_remote_unknown' ||
                    activeReservation.reservation.status === 'manual_closed'
                      ? ` ${styles.reservationCardWarn}`
                      : ''
                  }`}
                  data-testid="active-reservation-panel"
                >
                  <div className="between wrap">
                    <div>
                      <strong>
                        预占单 <span className="mono">{activeReservation.reservation.reservationId}</span>
                      </strong>
                      <div>
                        <small>
                          操作号 <span className="mono">{activeReservation.reservation.operationId}</span> · 所属分支{' '}
                          <span className="mono">{activeReservation.reservation.branchId ?? '主分支'}</span>
                        </small>
                      </div>
                    </div>
                    <Badge
                      tone={
                        getCostStatusDisplay(activeReservation.reservation.status)
                          .tone
                      }
                    >
                      {
                        getCostStatusDisplay(activeReservation.reservation.status)
                          .label
                      }
                    </Badge>
                  </div>

                  <div className={styles.formGrid}>
                    <div className={styles.channelMetaRow}>
                      <span>当前锁定预占</span>
                      <strong data-testid="reservation-held-amount">
                        {formatMicrosMoney(
                          activeReservation.reservation.heldMicros,
                          activeReservation.reservation.currency,
                        )}
                      </strong>
                    </div>
                    <div className={styles.channelMetaRow}>
                      <span>账户剩余可用余额</span>
                      <strong>
                        {formatMicrosMoney(
                          activeReservation.accountSnapshot.availableMicros,
                          activeReservation.accountSnapshot.currency,
                        )}
                      </strong>
                    </div>
                    <div className={styles.channelMetaRow}>
                      <span>已登记未知费用上界</span>
                      <strong style={{ color: 'var(--warn)' }}>
                        {activeReservation.reservation
                          .unknownCostUpperBoundMicros !== null
                          ? formatMicrosMoney(
                              activeReservation.reservation
                                .unknownCostUpperBoundMicros,
                              activeReservation.reservation.currency,
                            )
                          : '待登记（按锁定预占保底）'}
                      </strong>
                    </div>
                    <div className={styles.channelMetaRow}>
                      <span>执行票据重发状态</span>
                      <strong>
                        {activeReservation.reservation.excludedFromTicketIssuance
                          ? '已永久禁止重发执行票据'
                          : '正常'}
                      </strong>
                    </div>
                  </div>

                  {/* Mandatory Warning Banner */}
                  <div className="notice warn" role="alert">
                    <Lock size={16} aria-hidden="true" />
                    <div className="grow">
                      <strong>预占锁定与防重发护栏</strong>
                      <div>
                        人工结案后原预占金额将继续锁定且严禁自动释放，须待正式账单对账核销后方可释放；原操作号将永久排除在恢复重发执行票据之外，仅无依赖的独立分支可在剩余可用预算内局部解冻。
                      </div>
                    </div>
                  </div>

                  {/* Pending -> Manual Close Interactive Form */}
                  {activeReservation.reservation.status ===
                    'pending_remote_unknown' && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 12,
                      }}
                      data-testid="manual-close-form"
                    >
                      <div className={styles.field}>
                        <label
                          className={styles.fieldLabel}
                          htmlFor="usage-risk-note"
                        >
                          负责人风险承担说明（至少 10 字，写入不可变审计日志）
                        </label>
                        <textarea
                          id="usage-risk-note"
                          className={styles.textareaInput}
                          value={riskAcceptanceNote}
                          onChange={(e) => setRiskAcceptanceNote(e.target.value)}
                          data-testid="manual-close-risk-note"
                        />
                      </div>

                      <div className={styles.formGrid}>
                        <div className={styles.field}>
                          <label
                            className={styles.fieldLabel}
                            htmlFor="usage-upper-bound"
                          >
                            未知费用上界（元，必须 &gt; 0，绝不可按 0 估算）
                          </label>
                          <input
                            id="usage-upper-bound"
                            type="number"
                            step="0.01"
                            min="0.01"
                            className={styles.textInput}
                            value={upperBoundYuan}
                            onChange={(e) => setUpperBoundYuan(e.target.value)}
                            data-testid="manual-close-upper-bound"
                          />
                        </div>

                        <div className={styles.field}>
                          <span className={styles.fieldLabel}>
                            可局部解冻的无依赖独立分支（阻塞原分支将保持冻结）
                          </span>
                          <div className={styles.branchList}>
                            {DEFAULT_INDEPENDENT_SIBLING_BRANCHES.map((br) => (
                              <label
                                key={br.branchId}
                                className={styles.branchToggle}
                              >
                                <input
                                  type="checkbox"
                                  checked={selectedSiblingBranches.includes(
                                    br.branchId,
                                  )}
                                  onChange={() =>
                                    toggleSiblingBranch(br.branchId)
                                  }
                                />
                                <span>{br.label}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      </div>

                      <div className="between wrap">
                        <small>
                          当前操作身份：{scopeVisibility.actorId}（
                          {scopeVisibility.actorRole}）
                        </small>
                        <Button
                          variant="primary"
                          disabled={submittingAction !== null}
                          onClick={() => void handleExecuteManualClose()}
                          data-testid="manual-close-submit-btn"
                        >
                          <ShieldAlert size={15} aria-hidden="true" />
                          <span>
                            {submittingAction === 'manual_close'
                              ? '提交人工结案中…'
                              : '确认承担风险并执行人工结案'}
                          </span>
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Manual Closed -> Show partial unfreeze status & Formal Reconciliation Release Form */}
                  {activeReservation.reservation.status === 'manual_closed' && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 12,
                      }}
                      data-testid="reconcile-release-form"
                    >
                      <div className="notice soft">
                        <ShieldCheck size={16} aria-hidden="true" />
                        <div className="grow">
                          <strong>
                            已由 {activeReservation.reservation.manualClosedBy} 完成人工结案（审计号{' '}
                            <span className="mono">
                              {activeReservation.reservation.manualCloseAuditEventId}
                            </span>
                            ）
                          </strong>
                          <div>
                            独立分支局部解冻清单：
                            {activeReservation.reservation
                              .unfreezableIndependentBranches.length > 0
                              ? activeReservation.reservation.unfreezableIndependentBranches.join(
                                  '、',
                                )
                              : '无'}
                            （原阻塞分支{' '}
                            {activeReservation.reservation.branchId ?? '主分支'}{' '}
                            仍冻结）
                          </div>
                        </div>
                      </div>

                      <div className={styles.formGrid}>
                        <div className={styles.field}>
                          <label
                            className={styles.fieldLabel}
                            htmlFor="reconcile-ref"
                          >
                            正式账单对账凭证号（Provider Invoice / Statement Ref）
                          </label>
                          <input
                            id="reconcile-ref"
                            type="text"
                            className={styles.textInput}
                            value={reconciliationRef}
                            onChange={(e) =>
                              setReconciliationRef(e.target.value)
                            }
                            data-testid="reconcile-ref-input"
                          />
                        </div>
                        <div className={styles.field}>
                          <label
                            className={styles.fieldLabel}
                            htmlFor="reconcile-cost"
                          >
                            正式核定实结金额（元）
                          </label>
                          <input
                            id="reconcile-cost"
                            type="number"
                            step="0.01"
                            min="0"
                            className={styles.textInput}
                            value={reconciledCostYuan}
                            onChange={(e) =>
                              setReconciledCostYuan(e.target.value)
                            }
                            data-testid="reconcile-cost-input"
                          />
                        </div>
                      </div>

                      <div className="between wrap">
                        <small>
                          核销后将按实结扣款并释放剩余预占，原操作号保持永久排除重发。
                        </small>
                        <Button
                          variant="primary"
                          disabled={submittingAction !== null}
                          onClick={() => void handleExecuteReconcileRelease()}
                          data-testid="reconcile-release-submit-btn"
                        >
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>
                            {submittingAction === 'reconcile_release'
                              ? '核销释放中…'
                              : '提交正式账单核销并释放预占'}
                          </span>
                        </Button>
                      </div>
                    </div>
                  )}

                  {activeReservation.reservation.status ===
                    'reconciled_after_manual_close' && (
                    <div className="notice soft" data-testid="reconciled-done-banner">
                      <CheckCircle2 size={16} aria-hidden="true" />
                      <div className="grow">
                        <strong>已完成正式对账核销</strong>
                        <div>
                          凭证号{' '}
                          <span className="mono">
                            {activeReservation.reservation.reconciliationRef}
                          </span>
                          ，实结{' '}
                          {formatMicrosMoney(
                            activeReservation.reservation.settledMicros,
                            activeReservation.reservation.currency,
                          )}
                          ，预占已清零，原操作号保持永久禁止重发。
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      {/* Shared Project Budget & Quota Guardrails */}
      <Card
        title="项目共享预算与硬上限护栏"
        subtitle="多个 Bot 与主助手共用项目预算池，原子占用防超支；严禁企业 BYOK 静默切换账户或回落订阅"
      >
        <div className={styles.limitGrid} data-testid="budget-limits-grid">
          {limits.map((lim) => {
            const acc = accounts.find((a) => a.accountId === lim.accountId);
            const isEditing = editingLimitId === lim.limitId;
            return (
              <div key={lim.limitId} className={styles.limitCard}>
                <div className="between">
                  <div>
                    <strong>项目 {lim.projectId}</strong>
                    <div>
                      <small className="mono">
                        账户 {lim.accountId} · 版本 v{lim.version}
                      </small>
                    </div>
                  </div>
                  <Badge tone="info">禁止静默切户</Badge>
                </div>

                <div className={styles.channelMetaRow}>
                  <span>当前可用余额 / 已预占</span>
                  <strong>
                    {acc
                      ? `${formatMicrosMoney(acc.availableMicros, acc.currency)} / 预占 ${formatMicrosMoney(acc.reservedMicros, acc.currency)}`
                      : '—'}
                  </strong>
                </div>
                <div className={styles.channelMetaRow}>
                  <span>项目硬预算上限</span>
                  <strong>
                    {formatMicrosMoney(lim.hardBudgetCapMicros, lim.currency)}
                  </strong>
                </div>
                <div className={styles.channelMetaRow}>
                  <span>单轮预算上限 / 工具与请求限额</span>
                  <strong>
                    {formatMicrosMoney(lim.perTurnMaxCostMicros, lim.currency)} ·{' '}
                    {lim.maxToolCallsPerTurn} 工具 / {lim.maxModelRequestsPerTurn} 请求
                  </strong>
                </div>

                {isEditing ? (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                      marginTop: 4,
                    }}
                  >
                    <div className={styles.formGrid}>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel}>单轮上限（元）</label>
                        <input
                          type="number"
                          step="0.5"
                          min="0.5"
                          className={styles.textInput}
                          value={draftPerTurnYuan}
                          onChange={(e) => setDraftPerTurnYuan(e.target.value)}
                        />
                      </div>
                      <div className={styles.field}>
                        <label className={styles.fieldLabel}>单轮最大工具数</label>
                        <input
                          type="number"
                          min="1"
                          max="100"
                          className={styles.textInput}
                          value={draftMaxTools}
                          onChange={(e) => setDraftMaxTools(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="h" style={{ justifyContent: 'flex-end' }}>
                      <Button onClick={() => setEditingLimitId(null)}>
                        取消
                      </Button>
                      <Button
                        variant="primary"
                        disabled={submittingAction !== null}
                        onClick={() => void handleSaveLimit(lim)}
                      >
                        保存限额（If-Match v{lim.version}）
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="between">
                    <small>所有写操作受版本锁保护</small>
                    <Button
                      onClick={() => {
                        setEditingLimitId(lim.limitId);
                        setDraftPerTurnYuan(
                          (lim.perTurnMaxCostMicros / 1_000_000).toFixed(2),
                        );
                        setDraftMaxTools(String(lim.maxToolCallsPerTurn));
                      }}
                    >
                      <SlidersHorizontal size={14} aria-hidden="true" />
                      <span>调整单轮限额</span>
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      <UsageAudit />
      <div data-testid="usage-billing-reconcile-mount" style={{ marginTop: 18 }}>
        <BillingReconcilePanel
          initialData={{
            tenantId: summary.scope.tenantId,
            executionMode: 'byos_internal_self_use',
            billingVersion: 1,
            capabilityVersion: 1,
            weeklyReport: null,
            splitAccounting: null,
            monthlyReport: null,
            grokSeparation: null,
            inventory: null,
            quotaEvaluation: null,
          }}
        />
      </div>
    </div>
  );
}
