'use client';

import { useReducer } from 'react';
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
import {
  canSimulateIncidentRecurrence,
  createIncidentTriageState,
  formatIncidentTime,
  getCurrentIncidentEvidence,
  reduceIncidentTriage,
} from './incident-triage-lifecycle';

export interface IncidentTriagePanelProps {
  operatorLabel?: string;
}

const actionStyle = { minHeight: 44, maxWidth: '100%' } as const;

export function IncidentTriagePanel({
  operatorLabel = '值守负责人',
}: IncidentTriagePanelProps) {
  const [{ incidents, feedback }, dispatch] = useReducer(
    reduceIncidentTriage,
    undefined,
    createIncidentTriageState,
  );
  const totalRawAlerts = incidents.reduce((sum, incident) => sum + incident.mergedAlertCount, 0);

  return (
    <div
      data-testid="incident-triage-panel"
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0, overflowWrap: 'anywhere' }}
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
          合成演示。所有记录与时间仅用于本页演练。同一租户内按故障指纹折叠重复告警。
          人工结案须同时具备当前有效的执行回执和晚于最近故障的恢复核验。
        </p>

        {feedback && (
          <div
            className={`notice ${feedback.tone === 'good' ? 'soft' : 'warn'}`}
            role="status"
            data-testid="incident-conflict-banner"
            style={{ marginTop: 12 }}
          >
            {feedback.tone === 'bad' ? (
              <ShieldAlert size={16} aria-hidden="true" />
            ) : (
              <AlertTriangle size={16} aria-hidden="true" />
            )}
            <div className="grow">
              <strong>{feedback.incidentCycleId}</strong> · {feedback.message}
            </div>
          </div>
        )}
      </Card>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
        {incidents.map((inc) => {
          const { incidentCycleId } = inc;
          const closed = inc.status === 'closed_verified';
          const blocked = inc.status === 'closure_blocked_by_new_failure';
          const { executionReceipt, recoveryVerification } = getCurrentIncidentEvidence(inc);
          const historicalReceipt = !executionReceipt && inc.executionReceipt;
          const historicalVerification = !recoveryVerification && inc.recoveryVerification;

          return (
            <Card
              key={incidentCycleId}
              title={inc.linkedPriorCycleId ? `${inc.title}（复发新周期 #${inc.cycleNumber}）` : inc.title}
              subtitle={`${incidentCycleId} · 周期 #${inc.cycleNumber}`}
            >
              <div
                data-testid={`incident-card-${incidentCycleId}`}
                style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }}
              >
                <div className="h wrap" style={{ gap: 6 }}>
                  <Badge tone={closed ? 'good' : blocked ? 'bad' : 'warn'}>
                    {inc.status === 'open' && '待分诊'}
                    {inc.status === 'investigating' && (
                      executionReceipt && recoveryVerification ? '待人工结案' : '调查中 · 待补证'
                    )}
                    {blocked && '新故障阻断结案 (409)'}
                    {closed && '已核验结案'}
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

                <div className="mono">
                  <div>
                    首次观测 {formatIncidentTime(inc.firstObservedAt)} · 最近故障 {formatIncidentTime(inc.latestFailureAt)}
                  </div>
                  <div>
                    {inc.acknowledgedAt !== null
                      ? `确认收到 ${formatIncidentTime(inc.acknowledgedAt)}`
                      : '待确认收到'}
                    {inc.assignment
                      ? ` · 指派 ${formatIncidentTime(inc.assignment.at)}（负责人：${inc.assignment.operatorLabel}） · 复查时间未设置`
                      : ' · 待指派负责人'}
                  </div>
                  <div>
                    {executionReceipt
                      ? `执行回执 ${executionReceipt.id} · ${formatIncidentTime(executionReceipt.at)} · ${executionReceipt.summary}`
                      : '缺少有效执行回执'}
                  </div>
                  <div>
                    {recoveryVerification
                      ? `恢复核验 ${formatIncidentTime(recoveryVerification.at)} · ${recoveryVerification.summary}`
                      : '恢复待核验'}
                  </div>
                  {inc.closure && (
                    <div>人工结案 {formatIncidentTime(inc.closure.at)} · {inc.closure.operatorLabel}</div>
                  )}
                  {(historicalReceipt || historicalVerification) && (
                    <div>
                      历史证据（已失效）
                      {historicalReceipt && ` · 执行回执 ${historicalReceipt.id} · ${formatIncidentTime(historicalReceipt.at)}`}
                      {historicalVerification && ` · 恢复核验 ${formatIncidentTime(historicalVerification.at)}`}
                    </div>
                  )}
                </div>

                <div className="notice soft">{inc.diagnosticsSummary}</div>

                <div className="h wrap" style={{ gap: 8 }}>
                  {!closed && (
                    <>
                      <Button
                        style={actionStyle}
                        disabled={inc.acknowledgedAt !== null}
                        onClick={() => dispatch({ type: 'acknowledge', incidentCycleId })}
                      >
                        <CheckCheck size={14} aria-hidden="true" />
                        <span>{inc.acknowledgedAt !== null ? '已确认收到' : '确认收到（不执行处置）'}</span>
                      </Button>
                      <Button
                        style={actionStyle}
                        onClick={() => dispatch({ type: 'assign', incidentCycleId, operatorLabel })}
                      >
                        <UserCheck size={14} aria-hidden="true" />
                        <span>{inc.assignment ? `负责人：${inc.assignment.operatorLabel}` : '指派负责人'}</span>
                      </Button>
                      <Button
                        variant="primary"
                        style={actionStyle}
                        onClick={() => dispatch({ type: 'close', incidentCycleId, operatorLabel })}
                      >
                        <CheckCircle2 size={14} aria-hidden="true" />
                        <span>核验后人工结案</span>
                      </Button>
                      <Button
                        data-testid={`incident-block-close-${incidentCycleId}`}
                        style={actionStyle}
                        disabled={blocked}
                        onClick={() => dispatch({ type: 'new_failure', incidentCycleId })}
                      >
                        模拟新故障先提交（拦截结案）
                      </Button>
                    </>
                  )}
                  <Button
                    data-testid={`incident-recurrence-${incidentCycleId}`}
                    style={actionStyle}
                    disabled={!canSimulateIncidentRecurrence(inc, incidents)}
                    onClick={() => dispatch({ type: 'recur', incidentCycleId })}
                  >
                    模拟结案后复发（开新关联周期）
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
