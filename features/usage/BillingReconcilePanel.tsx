'use client';

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Layers,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { ExecutionMode } from '@contracts/identity';
import { defaultScopedCache } from '@/client-runtime';
import type {
  GrokSeparationResult,
  ManualDegradeViewResult,
  MultiToolInventoryResult,
  QuotaDegradeEvaluationResult,
} from '@contracts/capability-degrade';
import type {
  CrossPeriodSplitAccountingResult,
  MonthlyUsageCoverageResult,
  WeeklySubscriptionReconcileResult,
} from '@/domain/reconciliation/billing-p8-l2';
import { Badge, Button, Card, InternalSelfUseBanner } from '@/ui/harness';
import styles from './usage.module.css';

export type BillingReconcileTabId =
  | 'weekly'
  | 'split'
  | 'monthly'
  | 'grok'
  | 'inventory'
  | 'degrade';

export interface BillingReconcilePanelData {
  tenantId: string;
  executionMode: ExecutionMode;
  billingVersion: number;
  capabilityVersion: number;
  weeklyReport: WeeklySubscriptionReconcileResult | null;
  splitAccounting: CrossPeriodSplitAccountingResult | null;
  monthlyReport: MonthlyUsageCoverageResult | null;
  grokSeparation: GrokSeparationResult | null;
  inventory: MultiToolInventoryResult | null;
  quotaEvaluation: QuotaDegradeEvaluationResult | null;
}

export interface BillingReconcilePanelProps {
  initialTab?: BillingReconcileTabId;
  initialData: BillingReconcilePanelData;
}

const TABS: Array<{ id: BillingReconcileTabId; label: string }> = [
  { id: 'weekly', label: '周度订阅核对 (US-155)' },
  { id: 'split', label: '跨期分账核销 (US-156)' },
  { id: 'monthly', label: '30天覆盖与缺口 (US-163)' },
  { id: 'grok', label: 'Grok 通道隔离 (US-161)' },
  { id: 'inventory', label: '多工具能力清单 (US-162)' },
  { id: 'degrade', label: '共享额度降级 (US-157)' },
];

function formatCents(cents: number | null, currency = 'CNY'): string {
  if (cents === null) return '未知（不计入实付）';
  const symbol = currency === 'USD' ? '$' : '¥';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

function makeIdempotencyKey(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function BillingReconcilePanel({
  initialTab = 'weekly',
  initialData,
}: BillingReconcilePanelProps) {
  const [activeTab, setActiveTab] = useState<BillingReconcileTabId>(initialTab);
  const [weeklyReport, setWeeklyReport] =
    useState<WeeklySubscriptionReconcileResult | null>(initialData.weeklyReport);
  const [splitAccounting, setSplitAccounting] =
    useState<CrossPeriodSplitAccountingResult | null>(initialData.splitAccounting);
  const [monthlyReport, setMonthlyReport] =
    useState<MonthlyUsageCoverageResult | null>(initialData.monthlyReport);
  const [grokSeparation, setGrokSeparation] =
    useState<GrokSeparationResult | null>(initialData.grokSeparation);
  const [inventory, setInventory] = useState<MultiToolInventoryResult | null>(
    initialData.inventory,
  );
  const [quotaEvaluation, setQuotaEvaluation] =
    useState<QuotaDegradeEvaluationResult | null>(initialData.quotaEvaluation);
  const [capabilityVersion, setCapabilityVersion] = useState<number>(
    initialData.capabilityVersion,
  );

  const [manualView, setManualView] = useState<ManualDegradeViewResult | null>(
    null,
  );
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [bannerMessage, setBannerMessage] = useState<{
    tone: 'good' | 'warn' | 'bad';
    text: string;
  } | null>(null);

  // Manual source backfill form state (US-162)
  const [backfillToolId, setBackfillToolId] = useState<string>(
    () =>
      initialData.inventory?.entries.find(
        (e) => e.evidenceStatus === 'pending_verification',
      )?.toolId ?? '',
  );
  const [backfillSourceRef, setBackfillSourceRef] = useState<string>('');
  const [backfillCapability, setBackfillCapability] = useState<string>('');

  useEffect(() => {
    defaultScopedCache.set(
      { tenantId: initialData.tenantId, opportunityId: 'billing_audit_p8_l2' },
      'billing_audit_version',
      String(initialData.billingVersion),
    );
    return defaultScopedCache.subscribeRevocation(() => {
      setRevokedCleared(true);
      setWeeklyReport(null);
      setSplitAccounting(null);
      setMonthlyReport(null);
      setGrokSeparation(null);
      setInventory(null);
      setQuotaEvaluation(null);
      setManualView(null);
    });
  }, [initialData.billingVersion, initialData.tenantId]);

  const handleReadOnlyManualInspect = async () => {
    if (!quotaEvaluation) return;
    setLoadingAction('manual_inspect');
    setBannerMessage(null);
    try {
      const qs = new URLSearchParams({
        inspectEvaluationId: quotaEvaluation.evaluationId,
      });
      const res = await fetch(
        `/api/v1/billing-audit/capability-degrade?${qs.toString()}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        },
      );
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        data?: { manualView?: ManualDegradeViewResult | null };
        message?: string;
      };
      if (!res.ok || !json.ok || !json.data?.manualView) {
        setBannerMessage({
          tone: 'bad',
          text: json.message ?? '无法读取只读降级视图',
        });
        return;
      }
      setManualView(json.data.manualView);
      setBannerMessage({
        tone: 'good',
        text: '只读手动查看完成：自动重试 0 次、未静默切路、未发起新模型调用。',
      });
    } catch {
      setBannerMessage({ tone: 'bad', text: '网络异常，只读查看失败' });
    } finally {
      setLoadingAction(null);
    }
  };

  const handleManualToolBackfill = async () => {
    if (!backfillToolId || !backfillSourceRef.trim() || !backfillCapability.trim()) {
      setBannerMessage({
        tone: 'warn',
        text: '请填写待核工具、人工来源引用与可核能力说明',
      });
      return;
    }
    setLoadingAction('backfill_tool');
    setBannerMessage(null);
    try {
      const res = await fetch('/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'If-Match': `"v${capabilityVersion}"`,
          'Idempotency-Key': makeIdempotencyKey('idem_backfill'),
        },
        body: JSON.stringify({
          action: 'backfill_tool_evidence',
          toolId: backfillToolId,
          evidenceDate: new Date().toISOString(),
          sourceRef: backfillSourceRef.trim(),
          verifiableCapabilities: [backfillCapability.trim()],
          remainingGaps: [],
        }),
      });
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        data?: { inventory?: MultiToolInventoryResult };
        meta?: { workRev?: number };
        message?: string;
      };
      if (!res.ok || !json.ok || !json.data?.inventory) {
        setBannerMessage({
          tone: 'bad',
          text: json.message ?? '手动补来源失败',
        });
        return;
      }
      setInventory(json.data.inventory);
      if (json.meta?.workRev) setCapabilityVersion(json.meta.workRev);
      setBackfillSourceRef('');
      setBackfillCapability('');
      setBannerMessage({
        tone: 'good',
        text: `已为 ${backfillToolId} 补齐人工来源证据（激活连接数仍为 0）。`,
      });
    } catch {
      setBannerMessage({ tone: 'bad', text: '网络异常，手动补来源失败' });
    } finally {
      setLoadingAction(null);
    }
  };

  if (revokedCleared) {
    return (
      <Card>
        <div
          role="alert"
          style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12 }}
        >
          <ShieldAlert size={18} />
          <span>会话已撤销或失效，账单与额度对账视图已即时清屏。</span>
        </div>
      </Card>
    );
  }

  return (
    <section className={styles.usageRoot} aria-label="账单对账与额度降级工作台">
      {initialData.executionMode === 'byos_internal_self_use' && (
        <InternalSelfUseBanner executionMode="byos_internal_self_use" />
      )}

      <div className={styles.kpiGrid}>
        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>跨期已知净支出 (US-156)</span>
          <span className={styles.kpiValue}>
            {splitAccounting
              ? formatCents(splitAccounting.knownNetSpendCents)
              : '—'}
          </span>
          <span className={styles.kpiSub}>
            {splitAccounting
              ? `实付 ${formatCents(splitAccounting.totalActualPaidCents)} · 退款 ${formatCents(splitAccounting.totalSettledRefundCents)}`
              : '尚未生成分账对账'}
          </span>
        </div>

        <div className={styles.kpiCard}>
          <span className={styles.kpiLabel}>预占与未配对单列</span>
          <span className={styles.kpiValue}>
            {splitAccounting
              ? formatCents(splitAccounting.totalReservedCents)
              : '—'}
          </span>
          <span className={styles.kpiSub}>
            {splitAccounting
              ? `未配对请求 ${splitAccounting.unmatchedRequestCount} 笔 · 严格不计入实付`
              : '已核与未决严格分列'}
          </span>
        </div>

        <div className={`${styles.kpiCard} ${styles.kpiCardWarn}`}>
          <span className={styles.kpiLabel}>月度覆盖缺口 (US-163)</span>
          <span className={styles.kpiValue}>
            {monthlyReport
              ? `${monthlyReport.missingCoverageDayCount} 天缺失`
              : '—'}
          </span>
          <span className={styles.kpiSub}>
            {monthlyReport
              ? `8天/22天拆分 · 未知费用项 ${monthlyReport.totalUnknownCostEventCount} 笔（已隐藏排行）`
              : '后台健康事件不补用户覆盖'}
          </span>
        </div>

        <div
          className={`${styles.kpiCard} ${
            quotaEvaluation?.mode === 'manual_degraded' ? styles.kpiCardWarn : ''
          }`}
        >
          <span className={styles.kpiLabel}>共享额度状态 (US-157)</span>
          <span className={styles.kpiValue}>
            {quotaEvaluation
              ? quotaEvaluation.mode === 'manual_degraded'
                ? '手动降级中'
                : '正常派发'
              : '—'}
          </span>
          <span className={styles.kpiSub}>
            {quotaEvaluation
              ? `未发派发 ${quotaEvaluation.unsentActionsDispatched} · 在途锁定 ${formatCents(quotaEvaluation.inFlightExposureLockedCents, quotaEvaluation.currency)}`
              : '同主体同周期别名合并占用'}
          </span>
        </div>
      </div>

      {bannerMessage && (
        <Card>
          <div
            role="status"
            style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 10 }}
          >
            {bannerMessage.tone === 'good' ? (
              <CheckCircle2 size={16} />
            ) : (
              <AlertTriangle size={16} />
            )}
            <span>{bannerMessage.text}</span>
          </div>
        </Card>
      )}

      <div className={styles.tabBar} role="tablist" aria-label="账单审计分区">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`${styles.tabBtn} ${
              activeTab === tab.id ? styles.tabBtnActive : ''
            }`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'weekly' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>每周订阅、扣款与续费日核对</strong>
                <div className={styles.kpiSub}>
                  仅合成对照 · 自动续费关闭 · 失败扣款不计实付 · 到期不视作已续费
                </div>
              </div>
              {weeklyReport && (
                <Badge
                  tone={
                    weeklyReport.closureStatus === 'quiet_closed'
                      ? 'good'
                      : 'warn'
                  }
                >
                  {weeklyReport.closureStatus === 'quiet_closed'
                    ? '来源齐全无变化 · 安静收尾'
                    : `待核处理 (${weeklyReport.todos.length} 项待办)`}
                </Badge>
              )}
            </div>

            {weeklyReport ? (
              <>
                <div className={styles.channelMetaRow}>
                  <span>
                    原始凭证 {weeklyReport.rawReceiptCount} 条 → 去重后{' '}
                    {weeklyReport.dedupedReceiptCount} 条（跨月去重合并{' '}
                    {weeklyReport.crossMonthDuplicatesCollapsed} 条）
                  </span>
                  <span>
                    已知实付 {formatCents(weeklyReport.totalActualPaidCents)} · 失败扣款（未计实付）
                    {formatCents(weeklyReport.totalFailedChargeCents)}
                  </span>
                </div>

                <div className={styles.tableWrap}>
                  <table className={styles.ledgerTable}>
                    <thead>
                      <tr>
                        <th>订阅计划</th>
                        <th>付款主体 / 币种</th>
                        <th>续费日期 (独立列)</th>
                        <th>实际扣款日期</th>
                        <th className={styles.numRight}>实扣金额</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {weeklyReport.subscriptionItems.map((sub) => (
                        <tr key={sub.subscriptionId}>
                          <td>
                            {sub.providerName} · {sub.planName}
                          </td>
                          <td>
                            {sub.payerEntity} ({sub.currency})
                          </td>
                          <td>{sub.renewalDueAt}</td>
                          <td>{sub.actualChargedAt ?? '无实扣回执'}</td>
                          <td className={styles.numRight}>
                            {formatCents(sub.actualChargedCents, sub.currency)}
                          </td>
                          <td>
                            <Badge
                              tone={
                                sub.chargeStatus === 'charged_verified'
                                  ? 'good'
                                  : 'warn'
                              }
                            >
                              {sub.chargeStatus === 'charged_verified'
                                ? '已实扣核对'
                                : sub.chargeStatus === 'renewal_due_unpaid'
                                  ? '已到续费日未扣款（未续费）'
                                  : sub.chargeStatus === 'failed_charge_only'
                                    ? '扣款失败（不计实付）'
                                    : '未到实扣'}
                            </Badge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className={styles.kpiSub}>暂无周度订阅对账记录。</div>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'split' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <strong>订阅费 / 按量账单 / 模型用量分账核销</strong>
              <div className={styles.kpiSub}>
                账期与原交易身份分离 · 乱序回执与部分退款不重复冲账 · 已核与未决严格分列
              </div>
            </div>

            {splitAccounting ? (
              <>
                <div className={styles.channelGrid}>
                  <div className={styles.channelCard}>
                    <strong>订阅费 (Subscription)</strong>
                    <div className={styles.channelMetaRow}>
                      <span>实付 {formatCents(splitAccounting.subscriptionBucket.actualPaidCents)}</span>
                      <span>退款 {formatCents(splitAccounting.subscriptionBucket.refundCents)}</span>
                      <span>净支出 {formatCents(splitAccounting.subscriptionBucket.knownNetSpendCents)}</span>
                    </div>
                  </div>
                  <div className={styles.channelCard}>
                    <strong>按量账单 (PAYG)</strong>
                    <div className={styles.channelMetaRow}>
                      <span>实付 {formatCents(splitAccounting.paygBucket.actualPaidCents)}</span>
                      <span>退款 {formatCents(splitAccounting.paygBucket.refundCents)}</span>
                      <span>预占单列 {formatCents(splitAccounting.paygBucket.reservedCents)}</span>
                    </div>
                  </div>
                </div>

                <div className={styles.tableWrap}>
                  <table className={styles.ledgerTable}>
                    <thead>
                      <tr>
                        <th>已核原交易</th>
                        <th>类别</th>
                        <th>原账期 / 出现账期</th>
                        <th className={styles.numRight}>已付</th>
                        <th className={styles.numRight}>退款</th>
                        <th className={styles.numRight}>已知净支出</th>
                      </tr>
                    </thead>
                    <tbody>
                      {splitAccounting.reconciledEntries.map((entry) => (
                        <tr key={entry.originalTransactionId}>
                          <td>{entry.originalTransactionId}</td>
                          <td>{entry.category}</td>
                          <td>
                            {entry.originalBillingPeriod} → [
                            {entry.observedInPeriods.join(', ')}]
                          </td>
                          <td className={styles.numRight}>
                            {formatCents(entry.settledPaidCents, entry.currency)}
                          </td>
                          <td className={styles.numRight}>
                            {formatCents(entry.settledRefundCents, entry.currency)}
                          </td>
                          <td className={styles.numRight}>
                            {formatCents(entry.knownNetCents, entry.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className={styles.tableWrap}>
                  <table className={styles.ledgerTable}>
                    <thead>
                      <tr>
                        <th className={styles.unknownColHead}>未决项（单列不入实付）</th>
                        <th className={styles.unknownColHead}>状态</th>
                        <th className={`${styles.unknownColHead} ${styles.numRight}`}>金额</th>
                        <th className={styles.unknownColHead}>待核原因</th>
                      </tr>
                    </thead>
                    <tbody>
                      {splitAccounting.pendingEntries.map((p) => (
                        <tr key={p.entryKey}>
                          <td className={styles.unknownColCell}>
                            {p.originalTransactionId}
                          </td>
                          <td>{p.status}</td>
                          <td className={styles.numRight}>
                            {formatCents(p.amountCents, p.currency)}
                          </td>
                          <td>{p.pendingReason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className={styles.kpiSub}>暂无跨期分账核销记录。</div>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'monthly' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>近 30 天使用情况与覆盖缺口（8 天 / 22 天拆分）</strong>
                <div className={styles.kpiSub}>
                  未知费用严禁按 0 元或低价排行 · 后台健康事件绝不充当用户使用覆盖
                </div>
              </div>
              <Badge tone="warn">未知费用排行已隐藏</Badge>
            </div>

            {monthlyReport ? (
              <>
                <div className={styles.channelGrid}>
                  <div className={styles.channelCard}>
                    <strong>
                      前期窗口（{monthlyReport.earlyWindow.dayCount} 天：
                      {monthlyReport.earlyWindow.startDate} ~{' '}
                      {monthlyReport.earlyWindow.endDate}）
                    </strong>
                    <div className={styles.channelMetaRow}>
                      <span>有活动 {monthlyReport.earlyWindow.coveredWithActivityDays} 天</span>
                      <span>覆盖无活动 {monthlyReport.earlyWindow.coveredNoActivityDays} 天</span>
                      <span>缺口 {monthlyReport.earlyWindow.missingCoverageDays} 天</span>
                    </div>
                  </div>
                  <div className={styles.channelCard}>
                    <strong>
                      后期窗口（{monthlyReport.lateWindow.dayCount} 天：
                      {monthlyReport.lateWindow.startDate} ~{' '}
                      {monthlyReport.lateWindow.endDate}）
                    </strong>
                    <div className={styles.channelMetaRow}>
                      <span>有活动 {monthlyReport.lateWindow.coveredWithActivityDays} 天</span>
                      <span>覆盖无活动 {monthlyReport.lateWindow.coveredNoActivityDays} 天</span>
                      <span>缺口 {monthlyReport.lateWindow.missingCoverageDays} 天</span>
                    </div>
                  </div>
                </div>

                {monthlyReport.hiddenUnknownCostModels.length > 0 && (
                  <div className={styles.tableWrap}>
                    <table className={styles.ledgerTable}>
                      <thead>
                        <tr>
                          <th className={styles.unknownColHead}>已隐藏排行模型</th>
                          <th className={styles.unknownColHead}>未知笔数</th>
                          <th className={styles.unknownColHead}>隐藏原因</th>
                        </tr>
                      </thead>
                      <tbody>
                        {monthlyReport.hiddenUnknownCostModels.map((m) => (
                          <tr key={m.modelName}>
                            <td className={styles.unknownColCell}>{m.modelName}</td>
                            <td>{m.unknownCostEventCount}</td>
                            <td>{m.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            ) : (
              <div className={styles.kpiSub}>暂无月度覆盖报表。</div>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'grok' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>Grok Bot / Grok CLI / 模型调用与连接事件分离</strong>
                <div className={styles.kpiSub}>
                  与 BYOK / BYOS / N1X 严格隔离 · 仅凭可核关联号归并 · 禁止按名称或时间交叉推算
                </div>
              </div>
              <Badge tone="info">
                <Layers size={13} /> 独立计量域
              </Badge>
            </div>

            {grokSeparation ? (
              <div className={styles.channelGrid}>
                <div className={styles.channelCard}>
                  <strong>操作通道计数（镜像不增计）</strong>
                  <div className={styles.channelMetaRow}>
                    <span>Grok Bot: {grokSeparation.botChatCount}</span>
                    <span>Grok CLI: {grokSeparation.cliInvocationCount}</span>
                    <span>Grok API: {grokSeparation.apiCallCount}</span>
                  </div>
                </div>
                <div className={styles.channelCard}>
                  <strong>服务连接事件（不计聊天/计费）</strong>
                  <div className={styles.channelMetaRow}>
                    <span>连接事件: {grokSeparation.serviceStatusEventCount}</span>
                    <span>可核关联组: {grokSeparation.correlatedGroups.length}</span>
                    <span>未关联独立记录: {grokSeparation.uncorrelatedEvents.length}</span>
                  </div>
                </div>
              </div>
            ) : (
              <div className={styles.kpiSub}>暂无 Grok 通道分离记录。</div>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'inventory' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>多 AI 工具统一能力清单（仅清单与人工补来源）</strong>
                <div className={styles.kpiSub}>
                  已激活连接：0 · 新增执行能力：0 · 外部审阅与代码变更不计入用户发言
                </div>
              </div>
              <Badge tone="good">
                <ShieldCheck size={13} /> 零自动激活
              </Badge>
            </div>

            {inventory ? (
              <>
                <div className={styles.tableWrap}>
                  <table className={styles.ledgerTable}>
                    <thead>
                      <tr>
                        <th>工具</th>
                        <th>证据状态</th>
                        <th>证据日期</th>
                        <th>可核能力</th>
                        <th>缺口 / 允许下一步</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inventory.entries.map((item) => (
                        <tr key={item.toolId}>
                          <td>
                            <strong>{item.toolName}</strong> ({item.vendor})
                          </td>
                          <td>
                            <Badge
                              tone={
                                item.evidenceStatus === 'verified'
                                  ? 'good'
                                  : 'warn'
                              }
                            >
                              {item.evidenceStatus === 'verified'
                                ? '已核来源'
                                : '缺证待核'}
                            </Badge>
                          </td>
                          <td>{item.evidenceDate ?? '待补来源'}</td>
                          <td>
                            {item.verifiableCapabilities.length > 0
                              ? item.verifiableCapabilities.join('、')
                              : '无'}
                          </td>
                          <td>
                            {item.knownGaps.join('；')} · 下一步：
                            {item.allowedNextSteps.join(', ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className={styles.filterBar}>
                  <div className={styles.filterGroup}>
                    <select
                      aria-label="选择待补来源工具"
                      className={styles.selectInput}
                      value={backfillToolId}
                      onChange={(e) => setBackfillToolId(e.target.value)}
                    >
                      <option value="">选择工具补来源</option>
                      {inventory.entries.map((e) => (
                        <option key={e.toolId} value={e.toolId}>
                          {e.toolName} ({e.evidenceStatus})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      aria-label="人工来源引用"
                      className={styles.textInput}
                      placeholder="来源引用（如 PR#42 / 本地纪要）"
                      value={backfillSourceRef}
                      onChange={(e) => setBackfillSourceRef(e.target.value)}
                    />
                    <input
                      type="text"
                      aria-label="可核能力说明"
                      className={styles.textInput}
                      placeholder="可核能力说明"
                      value={backfillCapability}
                      onChange={(e) => setBackfillCapability(e.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={loadingAction === 'backfill_tool'}
                    onClick={() => void handleManualToolBackfill()}
                  >
                    <RefreshCw size={14} /> 人工补齐来源（不激活连接）
                  </Button>
                </div>
              </>
            ) : (
              <div className={styles.kpiSub}>暂无多工具能力清单。</div>
            )}
          </div>
        </Card>
      )}

      {activeTab === 'degrade' && (
        <Card>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>共享额度近阈降级与只读手动模式</strong>
                <div className={styles.kpiSub}>
                  收紧后未发动作 = 0 · 已发在途敞口保持锁定 · 手动查看不触发自动重试或静默切路
                </div>
              </div>
              {quotaEvaluation && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={loadingAction === 'manual_inspect'}
                  onClick={() => void handleReadOnlyManualInspect()}
                >
                  <Eye size={14} /> 只读手动查看
                </Button>
              )}
            </div>

            {quotaEvaluation ? (
              <>
                <div className={styles.channelMetaRow}>
                  <span>阈值来源：{quotaEvaluation.thresholdSource}</span>
                  <span>
                    已知余额：
                    {formatCents(
                      quotaEvaluation.knownRemainingCents,
                      quotaEvaluation.currency,
                    )}
                  </span>
                  <span>更新时间：{quotaEvaluation.quotaUpdatedAt}</span>
                </div>
                <div className={styles.channelMetaRow}>
                  <span>
                    共享桶合并别名：{quotaEvaluation.mergedAliasIds.join(', ')}
                  </span>
                  <span>
                    <Lock size={12} /> 在途锁定敞口：
                    {formatCents(
                      quotaEvaluation.inFlightExposureLockedCents,
                      quotaEvaluation.currency,
                    )}
                  </span>
                </div>

                {manualView && (
                  <div className={styles.channelCard}>
                    <strong>只读手动查看回执</strong>
                    <div className={styles.channelMetaRow}>
                      <span>自动重试：{manualView.autoRetriesTriggered}</span>
                      <span>
                        静默切路：{manualView.silentPathSwitchTriggered ? '是' : '否'}
                      </span>
                      <span>新发调用：{manualView.newCallsInitiated}</span>
                    </div>
                  </div>
                )}

                <div className={styles.tableWrap}>
                  <table className={styles.ledgerTable}>
                    <thead>
                      <tr>
                        <th>受影响工作</th>
                        <th>处置状态</th>
                        <th>是否自动派发</th>
                        <th>原因（手动仍需原权限）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quotaEvaluation.affectedWorkItems.map((w) => (
                        <tr key={w.actionId}>
                          <td>{w.title}</td>
                          <td>
                            <Badge tone={w.dispatched ? 'good' : 'warn'}>
                              {w.disposition}
                            </Badge>
                          </td>
                          <td>{w.dispatched ? '已派发' : '0（未发）'}</td>
                          <td>{w.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className={styles.kpiSub}>暂无共享额度降级评估记录。</div>
            )}
          </div>
        </Card>
      )}
    </section>
  );
}
