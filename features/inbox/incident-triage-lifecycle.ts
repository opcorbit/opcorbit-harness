interface Evidence {
  at: number;
  summary: string;
}

interface OperatorRecord {
  at: number;
  operatorLabel: string;
}

export interface TriageIncidentCard {
  incidentCycleId: string;
  cycleNumber: number;
  linkedPriorCycleId: string | null;
  title: string;
  subsystemLabel: string;
  status: 'open' | 'investigating' | 'closure_blocked_by_new_failure' | 'closed_verified';
  mergedAlertCount: number;
  foldedDuplicateCount: number;
  firstObservedAt: number;
  latestFailureAt: number;
  executionReceipt: (Evidence & { id: string }) | null;
  recoveryVerification: Evidence | null;
  acknowledgedAt: number | null;
  assignment: OperatorRecord | null;
  closure: OperatorRecord | null;
  diagnosticsSummary: string;
}

interface Feedback {
  incidentCycleId: string;
  tone: 'warn' | 'bad' | 'good';
  message: string;
}

export interface IncidentTriageState {
  incidents: TriageIncidentCard[];
  clock: number;
  feedback: Feedback | null;
}

type IncidentAction = { incidentCycleId: string } & (
  | { type: 'acknowledge' | 'new_failure' | 'recur' }
  | { type: 'assign' | 'close'; operatorLabel: string }
);

const demoTime = (hour: number, minute: number) => hour * 3600 + minute * 60;

export function formatIncidentTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(11, 19);
}

export function createIncidentTriageState(): IncidentTriageState {
  return {
    clock: demoTime(9, 20),
    feedback: null,
    incidents: [
      {
        incidentCycleId: 'inc_pg_pool_cycle_1',
        cycleNumber: 1,
        linkedPriorCycleId: null,
        title: '合成数据库连接池耗尽',
        subsystemLabel: 'pg_pool',
        status: 'investigating',
        mergedAlertCount: 12,
        foldedDuplicateCount: 9,
        firstObservedAt: demoTime(9, 0),
        latestFailureAt: demoTime(9, 12),
        executionReceipt: {
          id: 'exec_rcpt_pg_001',
          at: demoTime(9, 16),
          summary: '完成连接回收',
        },
        recoveryVerification: {
          at: demoTime(9, 20),
          summary: '同环境复检通过，连接等待恢复正常',
        },
        acknowledgedAt: null,
        assignment: null,
        closure: null,
        diagnosticsSummary: '只读诊断摘要：本周期曾录得连接池峰值等待 142ms。',
      },
      {
        incidentCycleId: 'inc_sse_stream_cycle_1',
        cycleNumber: 1,
        linkedPriorCycleId: null,
        title: '合成事件流心跳短暂抖动',
        subsystemLabel: 'sse_stream',
        status: 'open',
        mergedAlertCount: 1,
        foldedDuplicateCount: 0,
        firstObservedAt: demoTime(9, 5),
        latestFailureAt: demoTime(9, 5),
        executionReceipt: null,
        recoveryVerification: null,
        acknowledgedAt: null,
        assignment: null,
        closure: null,
        diagnosticsSummary: '只读诊断摘要：单次心跳超时 1.2s，仅有处置建议，仍待处置。',
      },
    ],
  };
}

export function getCurrentIncidentEvidence(incident: TriageIncidentCard) {
  const { executionReceipt, recoveryVerification, latestFailureAt } = incident;
  return {
    executionReceipt: executionReceipt?.id.trim() && executionReceipt.at > latestFailureAt
      ? executionReceipt
      : null,
    recoveryVerification: recoveryVerification && recoveryVerification.at > latestFailureAt
      ? recoveryVerification
      : null,
  };
}

export function canSimulateIncidentRecurrence(
  incident: TriageIncidentCard,
  incidents: readonly TriageIncidentCard[],
): boolean {
  return incident.status === 'closed_verified' && incident.closure !== null &&
    !incidents.some((item) => item.linkedPriorCycleId === incident.incidentCycleId);
}

export function reduceIncidentTriage(
  state: IncidentTriageState,
  action: IncidentAction,
): IncidentTriageState {
  const incident = state.incidents.find((item) => item.incidentCycleId === action.incidentCycleId);
  if (!incident) return state;

  // One tick per recorded event keeps the synthetic timeline ordered even within a React batch.
  const at = state.clock + 1;
  const feedback = (tone: Feedback['tone'], message: string): Feedback => ({
    incidentCycleId: incident.incidentCycleId,
    tone,
    message,
  });

  if (action.type === 'recur') {
    if (!canSimulateIncidentRecurrence(incident, state.incidents)) return state;

    const cycleNumber = incident.cycleNumber + 1;
    const next: TriageIncidentCard = {
      incidentCycleId: `${incident.incidentCycleId}_c${cycleNumber}`,
      cycleNumber,
      linkedPriorCycleId: incident.incidentCycleId,
      title: incident.title,
      subsystemLabel: incident.subsystemLabel,
      status: 'open',
      mergedAlertCount: 1,
      foldedDuplicateCount: 0,
      firstObservedAt: at,
      latestFailureAt: at,
      executionReceipt: null,
      recoveryVerification: null,
      acknowledgedAt: null,
      assignment: null,
      closure: null,
      diagnosticsSummary: '复发告警在原周期结案后到达。请为本周期单独补充处置与恢复证据。',
    };
    return {
      clock: at,
      incidents: [...state.incidents, next],
      feedback: feedback('warn', `结案后收到复发告警，已另开关联周期 ${next.incidentCycleId}。`),
    };
  }

  if (incident.status === 'closed_verified') return state;

  const update = (
    changes: Partial<TriageIncidentCard>,
    tone: Feedback['tone'],
    message: string,
  ): IncidentTriageState => ({
    clock: at,
    incidents: state.incidents.map((item) => item === incident ? { ...item, ...changes } : item),
    feedback: feedback(tone, message),
  });

  switch (action.type) {
    case 'acknowledge':
      if (incident.acknowledgedAt !== null) return state;
      return update({ acknowledgedAt: at }, 'good', '已确认收到。');
    case 'assign':
      if (incident.assignment?.operatorLabel === action.operatorLabel) return state;
      return update(
        {
          assignment: { at, operatorLabel: action.operatorLabel },
          status: incident.status === 'open' ? 'investigating' : incident.status,
        },
        'good',
        `已指定负责人「${action.operatorLabel}」，复查时间未设置。`,
      );
    case 'new_failure':
      if (incident.status === 'closure_blocked_by_new_failure') return state;
      return update(
        {
          status: 'closure_blocked_by_new_failure',
          latestFailureAt: at,
          mergedAlertCount: incident.mergedAlertCount + 1,
        },
        'bad',
        '演练新故障已提交。请补充当前周期的有效执行回执和恢复核验。',
      );
    case 'close': {
      const { executionReceipt, recoveryVerification } = getCurrentIncidentEvidence(incident);
      if (!executionReceipt || !recoveryVerification) {
        if (incident.status === 'closure_blocked_by_new_failure') {
          return {
            ...state,
            feedback: feedback('bad', '结案冲突（409 NEW_FAILURE_BLOCKS_CLOSE）：新故障先提交，已拒绝旧结案。'),
          };
        }
        const missing = [
          !executionReceipt && '有效执行回执',
          !recoveryVerification && '晚于最近故障的恢复核验',
        ].filter(Boolean).join('和');
        return { ...state, feedback: feedback('warn', `未结案，缺少${missing}。`) };
      }
      return update(
        { status: 'closed_verified', closure: { at, operatorLabel: action.operatorLabel } },
        'good',
        `已凭执行回执 ${executionReceipt.id} 和恢复核验完成人工结案。`,
      );
    }
  }
}
