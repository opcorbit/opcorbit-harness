'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  CheckCheck,
  CheckCircle2,
  GitBranch,
  Layers,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import { Badge, Button, Card } from '@/ui/harness';

export interface IncidentTriagePanelProps {
  operatorLabel?: string;
}

interface TriageIncidentCard {
  incidentCycleId: string;
  cycleNumber: number;
  linkedPriorCycleId: string | null;
  title: string;
  subsystemLabel: string;
  status:
    | 'open'
    | 'investigating'
    | 'escalated'
    | 'closure_blocked_by_new_failure'
    | 'closed_verified';
  mergedAlertCount: number;
  foldedDuplicateCount: number;
  firstObservedAt: string;
  latestFailureAt: string;
  recoveryVerifiedAt: string | null;
  closedAt: string | null;
  acknowledged: boolean;
  assigneeLabel: string | null;
  executionReceiptId: string | null;
  diagnosticsSummary: string;
}

const INITIAL_CLUSTERED_INCIDENTS: TriageIncidentCard[] = [
  {
    incidentCycleId: 'inc_pg_pool_cycle_1',
    cycleNumber: 1,
    linkedPriorCycleId: null,
    title: '合成数据库连接池耗尽（10 次重复 + 1 次升级 + 1 次恢复）',
    subsystemLabel: 'pg_pool',
    status: 'investigating',
    mergedAlertCount: 12,
    foldedDuplicateCount: 9,
    firstObservedAt: '09:00:00',
    latestFailureAt: '09:12:00',
    recoveryVerifiedAt: '09:20:00',
    closedAt: null,
    acknowledged: false,
    assigneeLabel: null,
    executionReceiptId: 'exec_rcpt_pg_001',
    diagnosticsSummary:
      '只读诊断摘要：连接池峰值等待 142ms，已观测到恢复信号（待人工核验后方可结案，未执行任何自动处置）。',
  },
  {
    incidentCycleId: 'inc_sse_stream_cycle_1',
    cycleNumber: 1,
    linkedPriorCycleId: null,
    title: '合成事件流心跳短暂抖动（独立告警）',
    subsystemLabel: 'sse_stream',
    status: 'open',
    mergedAlertCount: 1,
    foldedDuplicateCount: 0,
    firstObservedAt: '09:05:00',
    latestFailureAt: '09:05:00',
    recoveryVerifiedAt: null,
    closedAt: null,
    acknowledged: false,
    assigneeLabel: null,
    executionReceiptId: null,
    diagnosticsSummary:
      '只读诊断摘要：单次心跳超时 1.2s，仅有建议方案，未执行处置且不可自动结案。',
  },
];

export function IncidentTriagePanel({
  operatorLabel = '值守负责人',
}: IncidentTriagePanelProps) {
  const [incidents, setIncidents] = useState<TriageIncidentCard[]>(
    INITIAL_CLUSTERED_INCIDENTS,
  );
  const [conflictBanner, setConflictBanner] = useState<{
    tone: 'warn' | 'bad' | 'good';
    message: string;
  } | null>(null);

  const totalRawAlerts = incidents.reduce((sum, i) => sum + i.mergedAlertCount, 0);

  const handleAcknowledge = (id: string) => {
    setIncidents((prev) =>
      prev.map((item) =>
        item.incidentCycleId === id ? { ...item, acknowledged: true } : item,
      ),
    );
    setConflictBanner({
      tone: 'warn',
      message:
        '已在移动端/桌面端确认收到（已读与方案批准均不会自动执行任何处置操作）。',
    });
  };

  const handleAssignAndReview = (id: string) => {
    setIncidents((prev) =>
      prev.map((item) =>
        item.incidentCycleId === id
          ? {
              ...item,
              assigneeLabel: operatorLabel,
              status: item.status === 'open' ? 'investigating' : item.status,
            }
          : item,
      ),
    );
    setConflictBanner({
      tone: 'good',
      message: `已指定负责人「${operatorLabel}」并记录复查时间，继续等待恢复核验依据。`,
    });
  };

  const handleManualClose = (id: string) => {
    const target = incidents.find((i) => i.incidentCycleId === id);
    if (!target) return;
    if (!target.recoveryVerifiedAt || !target.executionReceiptId) {
      setConflictBanner({
        tone: 'warn',
        message: '仅有处置建议或缺少恢复验证依据时，禁止人工或自动结案。',
      });
      return;
    }

    setIncidents((prev) =>
      prev.map((item) =>
        item.incidentCycleId === id
          ? {
              ...item,
              status: 'closed_verified',
              closedAt: '09:25:00',
            }
          : item,
      ),
    );
    setConflictBanner({
      tone: 'good',
      message: `周期 ${id} 已凭恢复核验依据完成人工结案（后续若复发将另开新关联周期）。`,
    });
  };

  const handleSimulateNewFailureBeforeClose = (id: string) => {
    setIncidents((prev) =>
      prev.map((item) =>
        item.incidentCycleId === id
          ? {
              ...item,
              status: 'closure_blocked_by_new_failure',
              latestFailureAt: '09:24:30',
              mergedAlertCount: item.mergedAlertCount + 1,
              closedAt: null,
            }
          : item,
      ),
    );
    setConflictBanner({
      tone: 'bad',
      message:
        '结案冲突拦截（409 NEW_FAILURE_BLOCKS_CLOSE）：新故障在旧结案指令前已提交，旧结案已拒绝并标记为新故障阻断结案。',
    });
  };

  const handleSimulateRecurrenceAfterClose = (id: string) => {
    const prior = incidents.find((i) => i.incidentCycleId === id);
    if (!prior) return;
    const nextCycleNumber = prior.cycleNumber + 1;
    const newCycleId = `${prior.incidentCycleId}_c${nextCycleNumber}`;

    setIncidents((prev) => {
      const updated = prev.map((item) =>
        item.incidentCycleId === id
          ? {
              ...item,
              status: 'closed_verified' as const,
              recoveryVerifiedAt: item.recoveryVerifiedAt ?? '09:20:00',
              closedAt: item.closedAt ?? '09:25:00',
            }
          : item,
      );
      if (updated.some((i) => i.incidentCycleId === newCycleId)) {
        return updated;
      }
      return [
        ...updated,
        {
          incidentCycleId: newCycleId,
          cycleNumber: nextCycleNumber,
          linkedPriorCycleId: prior.incidentCycleId,
          title: `${prior.title}（复发新周期 #${nextCycleNumber}）`,
          subsystemLabel: prior.subsystemLabel,
          status: 'open',
          mergedAlertCount: 1,
          foldedDuplicateCount: 0,
          firstObservedAt: '09:40:00',
          latestFailureAt: '09:40:00',
          recoveryVerifiedAt: null,
          closedAt: null,
          acknowledged: false,
          assigneeLabel: null,
          executionReceiptId: null,
          diagnosticsSummary: `复发告警到达于结案之后：原结案记录 ${prior.incidentCycleId} 保持不可变，已另开新关联周期。`,
        },
      ];
    });

    setConflictBanner({
      tone: 'warn',
      message: `结案先提交、复发后到达：已保留原结案周期 ${prior.incidentCycleId}，并另开新关联周期 ${newCycleId}。`,
    });
  };

  return (
    <div
      data-testid="incident-triage-panel"
      style={{ display: 'grid', gap: 16, minWidth: 0 }}
    >
      <Card
        title="合成告警去重与事件分诊"
        subtitle={`原始上报 ${totalRawAlerts} 条 → 归并 ${incidents.length} 个独立事件周期`}
        pretty
      >
        <div className="h wrap" style={{ gap: 8, marginBottom: 12 }}>
          <Badge tone="good">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>仅只读诊断 · 零自动处置 · 零外部触发</span>
          </Badge>
          <Badge tone="info">
            <Layers size={13} aria-hidden="true" />
            <span data-testid="incident-dedup-summary">
              {totalRawAlerts} 条原始告警归并为 {incidents.length} 张事件卡
            </span>
          </Badge>
        </div>

        <p style={{ fontSize: 13 }}>
          同一租户下相同故障指纹自动折叠重复提醒并保留升级与恢复记录；不同租户永不跨户合并。已读、认领与方案批准均不会自动执行处置，结案前必须具备恢复核验依据。
        </p>

        {conflictBanner && (
          <div
            className={`notice ${conflictBanner.tone === 'good' ? 'soft' : 'warn'}`}
            role="status"
            data-testid="incident-conflict-banner"
            style={{ marginTop: 12 }}
          >
            {conflictBanner.tone === 'bad' ? (
              <ShieldAlert size={16} aria-hidden="true" />
            ) : (
              <AlertTriangle size={16} aria-hidden="true" />
            )}
            <div className="grow">{conflictBanner.message}</div>
          </div>
        )}
      </Card>

      <div style={{ display: 'grid', gap: 12 }}>
        {incidents.map((inc) => (
          <Card
            key={inc.incidentCycleId}
            title={inc.title}
            subtitle={`${inc.incidentCycleId} · 周期 #${inc.cycleNumber}`}
          >
            <div
              data-testid={`incident-card-${inc.incidentCycleId}`}
              style={{ display: 'grid', gap: 10 }}
            >
              <div className="h wrap" style={{ gap: 6 }}>
                <Badge
                  tone={
                    inc.status === 'closed_verified'
                      ? 'good'
                      : inc.status === 'closure_blocked_by_new_failure' ||
                          inc.status === 'escalated'
                        ? 'bad'
                        : 'warn'
                  }
                >
                  {inc.status === 'open' && '待分诊'}
                  {inc.status === 'investigating' && '核验中（待人工结案）'}
                  {inc.status === 'escalated' && '已升级'}
                  {inc.status === 'closure_blocked_by_new_failure' &&
                    '新故障阻断结案 (409)'}
                  {inc.status === 'closed_verified' && '已核验结案'}
                </Badge>
                <Badge tone="neutral">
                  归并 {inc.mergedAlertCount} 次（折叠重复 {inc.foldedDuplicateCount}）
                </Badge>
                <Badge tone="info">子系统：{inc.subsystemLabel}</Badge>
                {inc.linkedPriorCycleId && (
                  <Badge tone="ai">
                    <GitBranch size={12} aria-hidden="true" />
                    <span>关联旧结案周期：{inc.linkedPriorCycleId}</span>
                  </Badge>
                )}
              </div>

              <div className="mono" style={{ fontSize: 12 }}>
                首次观测 {inc.firstObservedAt} · 最近故障 {inc.latestFailureAt}
                {inc.recoveryVerifiedAt
                  ? ` · 恢复核验 ${inc.recoveryVerifiedAt}`
                  : ' · 恢复待核验'}
                {inc.closedAt ? ` · 结案 ${inc.closedAt}` : ''}
              </div>

              <div className="notice soft">{inc.diagnosticsSummary}</div>

              <div className="h wrap" style={{ gap: 8 }}>
                <Button
                  style={{ minHeight: 44 }}
                  disabled={inc.acknowledged}
                  onClick={() => handleAcknowledge(inc.incidentCycleId)}
                >
                  <CheckCheck size={14} aria-hidden="true" />
                  <span>
                    {inc.acknowledged ? '已确认收到' : '确认收到（不执行处置）'}
                  </span>
                </Button>
                <Button
                  style={{ minHeight: 44 }}
                  onClick={() => handleAssignAndReview(inc.incidentCycleId)}
                >
                  <UserCheck size={14} aria-hidden="true" />
                  <span>
                    {inc.assigneeLabel
                      ? `负责人：${inc.assigneeLabel}`
                      : '指派负责人'}
                  </span>
                </Button>
                {inc.status !== 'closed_verified' && (
                  <Button
                    variant="primary"
                    style={{ minHeight: 44 }}
                    onClick={() => handleManualClose(inc.incidentCycleId)}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                    <span>核验后人工结案</span>
                  </Button>
                )}
                {inc.cycleNumber === 1 && inc.status !== 'closed_verified' && (
                  <Button
                    data-testid={`incident-block-close-${inc.incidentCycleId}`}
                    style={{ minHeight: 44 }}
                    onClick={() =>
                      handleSimulateNewFailureBeforeClose(inc.incidentCycleId)
                    }
                  >
                    模拟新故障先提交（拦截结案）
                  </Button>
                )}
                {inc.cycleNumber === 1 && (
                  <Button
                    data-testid={`incident-recurrence-${inc.incidentCycleId}`}
                    style={{ minHeight: 44 }}
                    onClick={() =>
                      handleSimulateRecurrenceAfterClose(inc.incidentCycleId)
                    }
                  >
                    模拟结案后复发（开新关联周期）
                  </Button>
                )}
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
