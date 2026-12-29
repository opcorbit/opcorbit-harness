'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  GitBranch,
  Lock,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Unlock,
} from 'lucide-react';
import type { Actor } from '@contracts/identity';
import type { ControlRevocationCommand } from '@contracts/authorization';
import type { WorkNode } from '@contracts/commands';
import {
  CONTROL_REVOKE_PATH,
  ControlRevokeResponseSchema,
  type ControlRevokeResponse,
} from '@contracts/http-sse';
import { defaultScopedCache } from '@/client-runtime';
import { Badge, Button, Card } from '@/ui/harness';
import { CollabBlindReviewPanel } from './CollabBlindReviewPanel';
import { DualSlotS2Panel } from './DualSlotS2Panel';
import {
  applyResponsibleManualClose,
  createInitialWorkboardState,
  formatCentsYuan,
  markNodeReadWithoutClosing,
  tightenToPlanOnly,
  type WorkboardState,
} from './model';

const STATUS_META: Record<
  WorkNode['status'],
  { label: string; tone: 'neutral' | 'info' | 'good' | 'warn' | 'bad' | 'ai' }
> = {
  not_dispatched: { label: '未派发', tone: 'neutral' },
  queued: { label: '排队等待', tone: 'info' },
  running: { label: '运行中（单活）', tone: 'ai' },
  waiting_human: { label: '等待人工拍板', tone: 'warn' },
  waiting_dependency: { label: '依赖缺口阻断', tone: 'bad' },
  completed: { label: '已完成', tone: 'good' },
  failed: { label: '执行失败', tone: 'bad' },
  pending_remote_unknown: { label: '远端待核（禁止自动释放）', tone: 'warn' },
  manual_closed: { label: '负责人人工结案（锁预占）', tone: 'warn' },
  invalidated: { label: '已失效', tone: 'bad' },
};

const NODE_KIND_LABEL: Record<WorkNode['kind'], string> = {
  plan_split: '方案拆解',
  branch_execution: '执行分支',
  merge_synthesis: '汇总综合',
  blind_review: '独立盲审',
};

const COLUMNS: Array<{
  id: string;
  title: string;
  subtitle: string;
  statuses: WorkNode['status'][];
}> = [
  {
    id: 'active',
    title: '单活执行 / 方案',
    subtitle: '全局单活 1 槽位',
    statuses: ['running', 'queued', 'not_dispatched'],
  },
  {
    id: 'blocked',
    title: '待核与阻断缺口',
    subtitle: '缺口与人工结案',
    statuses: ['pending_remote_unknown', 'waiting_dependency', 'failed'],
  },
  {
    id: 'review',
    title: '盲审 / 已结案',
    subtitle: '职责分离 / 仅复核',
    statuses: ['waiting_human', 'manual_closed', 'completed', 'invalidated'],
  },
];

export interface ControlPlaneRevokeDispatchOptions {
  controlPlaneBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type ControlPlaneRevokeDispatchResult =
  | {
      ok: true;
      endpoint: string;
      newControlEpoch: number;
      response: ControlRevokeResponse;
    }
  | {
      ok: false;
      endpoint: string;
      status: number | null;
      reason: string;
    };

/**
 * P0-A Hardened Browser Revocation Dispatch:
 * Sends tighten-only revocation directly to same-origin `POST /control/v1/revoke`
 * with `credentials: 'include'` (signed HttpOnly cookie verified at the split proxy,
 * which injects the server-only `x-opcorbit-control-token` strictly server-side).
 * ZERO browser-exposed control tokens (`NEXT_PUBLIC_*` completely removed).
 */
export async function submitControlPlaneRevocation(
  command: ControlRevocationCommand,
  options: ControlPlaneRevokeDispatchOptions = {},
): Promise<ControlPlaneRevokeDispatchResult> {
  const configuredBase = (
    options.controlPlaneBaseUrl ??
    process.env.NEXT_PUBLIC_CONTROL_PLANE_URL ??
    ''
  ).trim();
  const endpoint = configuredBase
    ? `${configuredBase.replace(/\/+$/, '')}${CONTROL_REVOKE_PATH}`
    : CONTROL_REVOKE_PATH;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-opcorbit-control-bypass': 'out-of-event-loop',
  };

  const doFetch = options.fetchImpl ?? globalThis.fetch;
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(command),
    });

    if (!res.ok) {
      return {
        ok: false,
        endpoint,
        status: res.status,
        reason: `控制面返回 HTTP ${res.status}，已按 fail-closed 锁定旧操作按钮`,
      };
    }

    const json = (await res.json()) as unknown;
    const parsed = ControlRevokeResponseSchema.safeParse(json);
    if (!parsed.success) {
      return {
        ok: false,
        endpoint,
        status: res.status,
        reason: '控制面回执格式校验未通过，已按 fail-closed 锁定旧操作按钮',
      };
    }

    return {
      ok: true,
      endpoint,
      newControlEpoch: parsed.data.newControlEpoch,
      response: parsed.data,
    };
  } catch (err) {
    return {
      ok: false,
      endpoint,
      status: null,
      reason:
        err instanceof Error
          ? `控制面连接中断（${err.message}），已按 fail-closed 锁定旧操作按钮`
          : '控制面连接中断，已按 fail-closed 锁定旧操作按钮',
    };
  }
}

export interface WorkboardViewProps {
  onTightenRevoke?: (
    command: ControlRevocationCommand,
  ) => Promise<ControlPlaneRevokeDispatchResult | void> | ControlPlaneRevokeDispatchResult | void;
  controlPlaneBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

type ManualCloseUpperBoundResult =
  | { ok: true; cents: number }
  | { ok: false; error: string };

function formatManualCloseUpperBound(cents: number): string {
  const digits = String(cents).padStart(3, '0');
  return `¥${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function parseManualCloseUpperBound(value: string): ManualCloseUpperBoundResult {
  if (!/^(?:[0-9]+(?:\.[0-9]{1,2})?|\.[0-9]{1,2})$/.test(value)) {
    return { ok: false, error: '请输入非负的十进制金额（元，最多两位小数）。' };
  }

  // Assemble the integer cents before converting to a number.
  const [yuan = '', fraction = ''] = value.split('.');
  const cents = Number(`${yuan}${fraction.padEnd(2, '0')}`);
  if (!Number.isSafeInteger(cents)) {
    return {
      ok: false,
      error: `未知费用上限不能超过 ${formatManualCloseUpperBound(Number.MAX_SAFE_INTEGER)}。`,
    };
  }

  return { ok: true, cents };
}

export function WorkboardView({
  onTightenRevoke,
  controlPlaneBaseUrl,
  fetchImpl,
}: WorkboardViewProps = {}) {
  const [state, setState] = useState<WorkboardState>(() =>
    createInitialWorkboardState(),
  );
  const [revokedCleared, setRevokedCleared] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [controlsLockedByRevoke, setControlsLockedByRevoke] = useState(false);
  const [manualCloseTarget, setManualCloseTarget] = useState<{
    nodeId: string;
    reservationId: string;
  } | null>(null);
  const [actorId, setActorId] = useState<string>('approver_a');
  const [actorRole, setActorRole] = useState<Actor['role']>('opportunity_approver');
  const [riskNote, setRiskNote] = useState<string>(
    '远端供应商超时 15 分钟未返回结果，本人确认承担未知费用风险并冻结原预占待对账核销。',
  );
  const [upperBoundYuan, setUpperBoundYuan] = useState<string>('46.00');
  const [modalError, setModalError] = useState<string | null>(null);
  const [tightenBanner, setTightenBanner] = useState<string | null>(null);

  const modalPanelRef = useRef<HTMLDivElement>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    defaultScopedCache.set(
      { tenantId: state.graph.tenantId, opportunityId: 'opp_alpha_001' },
      'workboard_graph_rev',
      state.graph.graphRev,
    );
    return defaultScopedCache.subscribeRevocation(() => {
      setRevokedCleared(true);
      setManualCloseTarget(null);
    });
  }, [state.graph.graphRev, state.graph.tenantId]);

  useEffect(() => {
    if (!manualCloseTarget) return;
    modalPanelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeManualCloseModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [manualCloseTarget]);

  const closeManualCloseModal = () => {
    setManualCloseTarget(null);
    setModalError(null);
    const trigger = lastTriggerRef.current;
    if (trigger) {
      requestAnimationFrame(() => trigger.focus());
      lastTriggerRef.current = null;
    }
  };

  const openManualCloseModal = (
    nodeId: string,
    reservationId: string,
    triggerEl: HTMLElement,
  ) => {
    if (controlsLockedByRevoke) return;
    lastTriggerRef.current = triggerEl;
    setModalError(null);
    setManualCloseTarget({ nodeId, reservationId });
  };

  const handleTightenRevoke = async () => {
    const next = tightenToPlanOnly(state, 'approver_a');
    setRevoking(true);
    setControlsLockedByRevoke(true);
    setManualCloseTarget(null);

    try {
      const command = next.lastRevocationCommand;
      if (!command) {
        setState(next);
        return;
      }

      const customResult = onTightenRevoke
        ? await onTightenRevoke(command)
        : await submitControlPlaneRevocation(command, {
            controlPlaneBaseUrl,
            fetchImpl,
          });

      if (customResult && customResult.ok) {
        const syncedEpoch = Math.max(
          next.controlEpoch,
          customResult.newControlEpoch,
        );
        setState({
          ...next,
          controlEpoch: syncedEpoch,
        });
        setTightenBanner(
          `独立控制面（${customResult.endpoint}）已确认推进代次至 #${syncedEpoch}（耗时 ${customResult.response.localEffectLatencyMs.toFixed(2)}ms），已收紧为「只规划」模式并锁定全部旧操作按钮。`,
        );
      } else if (customResult && !customResult.ok) {
        setState(next);
        setTightenBanner(
          `已向独立控制面（${customResult.endpoint}）发起撤权；${customResult.reason}，界面已收紧为「只规划」模式（代次 #${next.controlEpoch}）并锁定旧操作按钮。`,
        );
      } else {
        setState(next);
        setTightenBanner(
          `已向独立控制面发起撤权并收紧为「只规划」模式（控制代次 → #${next.controlEpoch}），已停止活动分支派发并锁定旧操作按钮。`,
        );
      }
    } finally {
      setRevoking(false);
    }
  };

  const handleSubmitManualClose = () => {
    if (!manualCloseTarget || controlsLockedByRevoke) return;
    const amount = parseManualCloseUpperBound(upperBoundYuan);
    if (!amount.ok) {
      setModalError(amount.error);
      return;
    }
    const result = applyResponsibleManualClose(state, {
      nodeId: manualCloseTarget.nodeId,
      reservationId: manualCloseTarget.reservationId,
      actorId,
      actorRole,
      riskAcceptanceNote: riskNote,
      unknownCostUpperBoundCents: amount.cents,
    });
    if (!result.ok) {
      setModalError(result.error);
      return;
    }
    setState(result.state);
    closeManualCloseModal();
  };

  if (revokedCleared) {
    return (
      <Card title="工作项视图已按撤权指令清屏" subtitle="缓存已清零">
        <div
          className="notice warn"
          role="alert"
          data-testid="workboard-revoked-screen"
          style={{ marginBottom: 14 }}
        >
          <ShieldAlert size={16} aria-hidden="true" />
          <div className="grow">
            <strong>当前工作项权限已回收，本机受限分支、计量与计数已全部清空。</strong>
            <div>未重新验证前不再显示任何商机分支或隐藏统计。</div>
          </div>
        </div>
        <div className="h wrap" style={{ gap: 10 }}>
          <Link href="/login" className="btn primary">
            重新验证身份
          </Link>
          <Button
            onClick={() => {
              setRevokedCleared(false);
              setControlsLockedByRevoke(false);
              setState(createInitialWorkboardState());
            }}
          >
            恢复合成演示基线
          </Button>
        </div>
      </Card>
    );
  }

  const activeCount = state.graph.nodes.filter(
    (n) => n.status === 'running',
  ).length;
  const queuedCount = state.graph.nodes.filter(
    (n) => n.status === 'queued' || n.status === 'not_dispatched',
  ).length;
  const gapCount = state.graph.nodes.filter(
    (n) => Boolean(state.branchMeta[n.nodeId]?.missingBranchGap),
  ).length;

  return (
    <div
      data-testid="workboard-root"
      style={{
        display: 'grid',
        gap: 16,
        minWidth: 0,
        paddingBottom: 'max(112px, calc(96px + env(safe-area-inset-bottom)))',
      }}
    >
      {/* Top Invariant & Plan Version Summary */}
      <Card
        title="工作图协作看板（唯一权威决定）"
        subtitle={`工作项版本 v${state.graph.workRev} · 方案版本 v${state.graph.planRev} · 图版本 v${state.graph.graphRev}`}
        pretty
      >
        <div
          className="h wrap"
          style={{ gap: 8, marginBottom: 12, fontVariantNumeric: 'tabular-nums' }}
        >
          <Badge tone="info">
            <GitBranch size={13} aria-hidden="true" />
            <span>节点 {state.graph.nodes.length} / 8（单层禁递归）</span>
          </Badge>
          <Badge tone={activeCount <= 1 ? 'good' : 'bad'}>
            <span>
              活动槽位 {activeCount} / {state.graph.maxActiveSlots} · 排队{' '}
              {queuedCount}
            </span>
          </Badge>
          <Badge tone={gapCount > 0 ? 'warn' : 'good'}>
            <span>阻断 / 缺口 {gapCount} 项</span>
          </Badge>
          <Badge tone="extra">
            <Eye size={13} aria-hidden="true" />
            <span>已读不结案（阅读状态永不自动关闭工作项）</span>
          </Badge>
          <Badge tone={state.planOnlyTightened ? 'warn' : 'neutral'}>
            <span data-testid="workboard-control-epoch-badge">
              控制代次 #{state.controlEpoch} ·{' '}
              {state.planOnlyTightened ? '已收紧为只规划' : '正常受控派发'}
            </span>
          </Badge>
        </div>

        <p style={{ fontSize: 13, marginBottom: 14 }}>
          工作项保存唯一权威决定；已读仅记录审阅痕迹，不构成审批或结案。保密商机分支强制锁定内网推理，绝不静默外发。
        </p>

        <div className="h wrap" style={{ gap: 10 }}>
          <Button
            variant="primary"
            data-testid="workboard-tighten-revoke-btn"
            disabled={revoking}
            onClick={() => void handleTightenRevoke()}
            style={{ minHeight: 44 }}
          >
            <ShieldAlert size={15} aria-hidden="true" />
            <span>
              {revoking
                ? '正在经独立控制面撤权...'
                : '临时收紧为只规划 / 立即撤权'}
            </span>
          </Button>
          <Link href="/inbox" className="btn" style={{ minHeight: 44 }}>
            返回收件箱投影
          </Link>
        </div>

        {tightenBanner && (
          <div
            className="notice warn"
            role="status"
            data-testid="workboard-tighten-notice"
            style={{ marginTop: 12 }}
          >
            <Lock size={15} aria-hidden="true" />
            <span>{tightenBanner}</span>
          </div>
        )}
      </Card>

      {/* Responsive Multi-Column Board (Desktop) / Stacked Cards (Mobile) */}
      <div
        data-testid="workboard-columns"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
          gap: 14,
          minWidth: 0,
        }}
      >
        {COLUMNS.map((col) => {
          const colNodes = state.graph.nodes.filter((node) =>
            col.statuses.includes(node.status),
          );
          return (
            <section
              key={col.id}
              className="tile"
              style={{
                padding: '14px',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                minWidth: 0,
              }}
              aria-label={col.title}
            >
              <div className="between" style={{ gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <h2 style={{ fontSize: 15 }}>{col.title}</h2>
                  <small>{col.subtitle}</small>
                </div>
                <Badge tone="neutral">{colNodes.length}</Badge>
              </div>

              {colNodes.length === 0 ? (
                <div className="notice soft" style={{ fontSize: 12.5 }}>
                  当前列无节点。
                </div>
              ) : (
                colNodes.map((node) => {
                  const meta = state.branchMeta[node.nodeId];
                  const st = STATUS_META[node.status];
                  const reservation = meta?.reservationId
                    ? state.reservations.find(
                        (r) => r.reservationId === meta.reservationId,
                      )
                    : undefined;

                  return (
                    <article
                      key={node.nodeId}
                      data-testid={`worknode-${node.nodeId}`}
                      data-node-status={node.status}
                      style={{
                        border: '1px solid var(--line)',
                        borderRadius: 11,
                        padding: 12,
                        background: 'var(--panel)',
                        display: 'grid',
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <div className="h wrap" style={{ gap: 6 }}>
                        <Badge tone={st.tone}>{st.label}</Badge>
                        <Badge tone="neutral">{NODE_KIND_LABEL[node.kind]}</Badge>
                        {meta?.confidentiality === 'confidential_intranet_only' && (
                          <Badge tone="info">
                            <Lock size={11} aria-hidden="true" />
                            <span>保密留内网</span>
                          </Badge>
                        )}
                      </div>

                      <h3 style={{ lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                        {node.title}
                      </h3>

                      <div
                        style={{
                          fontSize: 12,
                          color: 'var(--mut)',
                          display: 'grid',
                          gap: 3,
                        }}
                      >
                        <div>
                          节点：<code className="mono">{node.nodeId}</code> · 预算上限{' '}
                          <strong>{formatCentsYuan(node.budgetCapCents)}</strong>
                        </div>
                        {meta && (
                          <div>
                            路由模型：<span>{meta.assignedModel}</span>
                          </div>
                        )}
                        {node.dependsOnNodeIds.length > 0 && (
                          <div>
                            前置依赖：
                            <code className="mono">
                              {node.dependsOnNodeIds.join(', ')}
                            </code>
                          </div>
                        )}
                      </div>

                      {meta?.missingBranchGap && (
                        <div
                          className="notice warn"
                          style={{ padding: '8px 10px', fontSize: 12 }}
                        >
                          <AlertTriangle
                            size={14}
                            aria-hidden="true"
                            style={{ flexShrink: 0 }}
                          />
                          <span style={{ overflowWrap: 'anywhere' }}>
                            {meta.missingBranchGap}
                          </span>
                        </div>
                      )}

                      {meta?.blindReview && (
                        <div
                          className="notice soft"
                          style={{ padding: '8px 10px', fontSize: 12 }}
                        >
                          <ShieldCheck
                            size={14}
                            aria-hidden="true"
                            style={{ flexShrink: 0 }}
                          />
                          <span>
                            盲审职责分离：审批人 <code>{meta.blindReview.approverActorId}</code> ≠ 复核人{' '}
                            <code>{meta.blindReview.reviewerActorId}</code>（待独立复核）
                          </span>
                        </div>
                      )}

                      {reservation && (
                        <div
                          style={{
                            fontSize: 12,
                            padding: '8px 10px',
                            borderRadius: 8,
                            background: 'var(--bg)',
                            border: '1px solid var(--line)',
                            display: 'grid',
                            gap: 4,
                          }}
                        >
                          <div className="between wrap" style={{ gap: 6 }}>
                            <span>
                              计量状态：<code className="mono">{reservation.status}</code>
                            </span>
                            <strong>预占 {formatCentsYuan(reservation.reservedCents)}</strong>
                          </div>
                          {reservation.autoReleaseForbidden && (
                            <div style={{ color: 'var(--warn)', fontWeight: 500 }}>
                              严禁自动释放预占（须凭供应商账单对账核销后放行）
                            </div>
                          )}
                          {reservation.status === 'manual_closed' && (
                            <div style={{ color: 'var(--sub)' }}>
                              人工结案人：<code>{reservation.manualClosedByActorId}</code> ·
                              风险上限{' '}
                              <strong>
                                {formatManualCloseUpperBound(
                                  reservation.unknownCostUpperBoundCents ?? 0,
                                )}
                              </strong>
                              · 审计号 <code>{reservation.manualCloseAuditEventId}</code>
                              {reservation.partialUnfreezeEligibleBranchIds.length > 0 && (
                                <div>
                                  <Unlock
                                    size={12}
                                    aria-hidden="true"
                                    style={{ verticalAlign: 'middle' }}
                                  />{' '}
                                  已局部解冻独立分支：
                                  <code>
                                    {reservation.partialUnfreezeEligibleBranchIds.join(', ')}
                                  </code>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="h wrap" style={{ gap: 8, marginTop: 2 }}>
                        <Button
                          data-testid={`mark-read-${node.nodeId}`}
                          disabled={controlsLockedByRevoke}
                          onClick={() =>
                            setState((prev) =>
                              markNodeReadWithoutClosing(prev, node.nodeId),
                            )
                          }
                          style={{ minHeight: 44, fontSize: 12 }}
                        >
                          <Eye size={13} aria-hidden="true" />
                          <span>
                            {meta?.readByActor
                              ? '已读（未结案）'
                              : '标记已读（不结案）'}
                          </span>
                        </Button>

                        {node.status === 'pending_remote_unknown' && reservation && (
                          <Button
                            variant="primary"
                            data-testid={`open-manual-close-${node.nodeId}`}
                            disabled={controlsLockedByRevoke}
                            onClick={(e) =>
                              openManualCloseModal(
                                node.nodeId,
                                reservation.reservationId,
                                e.currentTarget,
                              )
                            }
                            style={{ minHeight: 44, fontSize: 12 }}
                          >
                            <SlidersHorizontal size={13} aria-hidden="true" />
                            <span>负责人人工结案</span>
                          </Button>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </section>
          );
        })}
      </div>

      {/* Wave 2 Collaboration, Three-Seat Blind Review & Controlled Device Trust Panel */}
      <CollabBlindReviewPanel
        controlsLocked={controlsLockedByRevoke}
        currentControlEpoch={state.controlEpoch}
        onControlEpochAdvanced={(nextEpoch) =>
          setState((prev) => ({
            ...prev,
            controlEpoch: Math.max(prev.controlEpoch, nextEpoch),
          }))
        }
      />

      {/* Metering & Reconciliation Summary */}
      <Card
        title="计量预占与待核台账"
        subtitle={`总预算上限 ${formatCentsYuan(state.graph.totalBudgetCapCents)}`}
      >
        <div style={{ display: 'grid', gap: 10 }}>
          {state.reservations.map((res) => (
            <div key={res.reservationId} className="rowbox">
              <div className="between wrap" style={{ gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <strong style={{ display: 'block' }}>
                    {res.reservationId} · <code className="mono">{res.operationId}</code>
                  </strong>
                  <small>
                    账户 {res.accountId} · 预占 {formatCentsYuan(res.reservedCents)} ·{' '}
                    {res.autoReleaseForbidden
                      ? '禁止自动释放（待对账）'
                      : '常规预算预占'}
                    {res.excludedFromTicketIssuance
                      ? ' · 永久排除重发执行票据'
                      : ''}
                  </small>
                </div>
                <Badge
                  tone={
                    res.status === 'manual_closed' ||
                    res.status === 'pending_remote_unknown'
                      ? 'warn'
                      : 'info'
                  }
                >
                  {res.status}
                </Badge>
              </div>
            </div>
          ))}
        </div>
      </Card>

      <div data-testid="workboard-dual-slot-s2-mount" style={{ marginTop: 18 }}>
        <DualSlotS2Panel
          workGraphId={state.graph.workItemId}
          projectId={state.graph.projectId}
          controlsLocked={controlsLockedByRevoke}
          currentControlEpoch={state.controlEpoch}
        />
      </div>

      {/* Responsible-Person Manual Close Dialog */}
      {manualCloseTarget && (
        <div
          className="drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="负责人人工结案确认"
          data-testid="manual-close-modal"
          style={{ alignItems: 'center', justifyContent: 'center', padding: 16 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeManualCloseModal();
          }}
        >
          <div
            ref={modalPanelRef}
            tabIndex={-1}
            style={{
              width: 'min(520px, 100%)',
              maxHeight: '90dvh',
              overflow: 'auto',
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              borderRadius: 14,
              padding: 20,
              display: 'grid',
              gap: 12,
            }}
          >
            <div className="between">
              <h2 style={{ fontSize: 17 }}>负责人人工结案确认</h2>
              <Button variant="ghost" onClick={closeManualCloseModal}>
                取消
              </Button>
            </div>

            <div className="notice warn" style={{ fontSize: 12.5 }}>
              <AlertTriangle size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span>
                人工结案<strong>严禁自动释放原费用预占</strong>
                ；原操作编号将永久排除后续票据重发，仅允许无依赖的独立分支局部解冻。
              </span>
            </div>

            <label style={{ display: 'grid', gap: 5, fontSize: 13 }}>
              <span>执行责任人身份（仅限企业负责人或审批负责人）</span>
              <select
                aria-label="人工结案责任人身份"
                data-testid="manual-close-role-select"
                value={`${actorId}|${actorRole}`}
                onChange={(e) => {
                  const [id, role] = e.target.value.split('|');
                  if (id && role) {
                    setActorId(id);
                    setActorRole(role as Actor['role']);
                  }
                }}
                style={{
                  minHeight: 44,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--stroke)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                }}
              >
                <option value="approver_a|opportunity_approver">
                  合成负责人甲 (approver_a · opportunity_approver)
                </option>
                <option value="single_sme_owner|sme_owner">
                  合成小微老板丁 (single_sme_owner · sme_owner)
                </option>
                <option value="reviewer_b|deliverable_reviewer">
                  仅复核人乙 (reviewer_b · deliverable_reviewer — 预期拒绝)
                </option>
              </select>
            </label>

            <label style={{ display: 'grid', gap: 5, fontSize: 13 }}>
              <span>未知费用风险上限（人民币元）</span>
              <input
                type="text"
                inputMode="decimal"
                data-testid="manual-close-upper-bound-input"
                value={upperBoundYuan}
                onChange={(e) => setUpperBoundYuan(e.target.value)}
                style={{
                  minHeight: 44,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--stroke)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                }}
              />
            </label>

            <label style={{ display: 'grid', gap: 5, fontSize: 13 }}>
              <span>显式风险承担说明（至少 10 字，写入不可变审计日志）</span>
              <textarea
                rows={3}
                data-testid="manual-close-risk-note"
                value={riskNote}
                onChange={(e) => setRiskNote(e.target.value)}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--stroke)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  font: 'inherit',
                }}
              />
            </label>

            {modalError && (
              <div
                className="notice warn"
                role="alert"
                data-testid="manual-close-error"
                style={{ fontSize: 12.5 }}
              >
                <span>{modalError}</span>
              </div>
            )}

            <div className="h wrap" style={{ justifyContent: 'flex-end', gap: 10 }}>
              <Button onClick={closeManualCloseModal} style={{ minHeight: 44 }}>
                取消
              </Button>
              <Button
                variant="primary"
                data-testid="manual-close-confirm-btn"
                onClick={handleSubmitManualClose}
                style={{ minHeight: 44 }}
              >
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>确认人工结案并锁定预占</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
