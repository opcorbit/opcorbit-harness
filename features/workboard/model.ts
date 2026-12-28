import {
  MeteringReservationSchema,
  WorkGraphSchema,
  type MeteringReservation,
  type WorkGraph,
  type WorkNode,
} from '@contracts/commands';
import {
  ControlRevocationCommandSchema,
  type ControlRevocationCommand,
} from '@contracts/authorization';
import type { Actor, ExecutionMode } from '@contracts/identity';

export type WorkboardActorRole = Actor['role'];

export type BranchConfidentiality = 'confidential_intranet_only' | 'internal_standard';

export interface WorkboardBranchMeta {
  nodeId: string;
  assignedModel: string;
  executionMode: ExecutionMode;
  confidentiality: BranchConfidentiality;
  missingBranchGap?: string;
  blindReview?: {
    required: boolean;
    approverActorId: string;
    reviewerActorId: string;
    status: 'pending_blind_review' | 'approved_by_independent_reviewer';
  };
  readByActor: boolean;
  readAt: string | null;
  reservationId?: string;
}

export interface WorkboardState {
  graph: WorkGraph;
  controlEpoch: number;
  policyEpoch: number;
  planOnlyTightened: boolean;
  lastRevocationCommand: ControlRevocationCommand | null;
  branchMeta: Record<string, WorkboardBranchMeta>;
  reservations: MeteringReservation[];
}

export const INITIAL_WORKBOARD_GRAPH: WorkGraph = WorkGraphSchema.parse({
  workItemId: 'wi_alpha_q1_001',
  tenantId: 'tenant_synth_001',
  projectId: 'proj_synth_pilot_a',
  workRev: 3,
  planRev: 2,
  graphRev: 4,
  maxActiveSlots: 1,
  allowRecursion: false,
  totalBudgetCapCents: 18500,
  nodes: [
    {
      nodeId: 'node_plan_01',
      kind: 'plan_split',
      title: '拆解合成商机 A 核对方案（先出方案再决定 · US-076）',
      dependsOnNodeIds: [],
      requiredForClosure: true,
      budgetCapCents: 1200,
      status: 'completed',
      executionId: 'exec_alpha_001',
    },
    {
      nodeId: 'node_branch_02',
      kind: 'branch_execution',
      title: '核对报价草案 V1/V2 冲突与买单人签认（保密资料留内网）',
      dependsOnNodeIds: ['node_plan_01'],
      requiredForClosure: true,
      budgetCapCents: 5200,
      status: 'running',
      executionId: 'exec_alpha_002',
    },
    {
      nodeId: 'node_branch_03',
      kind: 'branch_execution',
      title: '外部模型调用超时挂起（待核费用 / 可人工结案）',
      dependsOnNodeIds: ['node_plan_01'],
      requiredForClosure: false,
      budgetCapCents: 4600,
      status: 'pending_remote_unknown',
      executionId: 'exec_alpha_003',
    },
    {
      nodeId: 'node_branch_04',
      kind: 'branch_execution',
      title: '客户设备签收与吞吐补件核查（缺口待补分支）',
      dependsOnNodeIds: ['node_plan_01'],
      requiredForClosure: true,
      budgetCapCents: 3100,
      status: 'waiting_dependency',
      executionId: null,
    },
    {
      nodeId: 'node_merge_05',
      kind: 'merge_synthesis',
      title: '汇总 03→04 三字段摘要放行草案（独立分支可局部解冻）',
      dependsOnNodeIds: ['node_branch_02'],
      requiredForClosure: true,
      budgetCapCents: 2400,
      status: 'queued',
      executionId: null,
    },
    {
      nodeId: 'node_review_06',
      kind: 'blind_review',
      title: '独立复核人盲审 04 内部单页（approver_a ≠ reviewer_b）',
      dependsOnNodeIds: ['node_merge_05', 'node_branch_04'],
      requiredForClosure: true,
      budgetCapCents: 2000,
      status: 'waiting_human',
      executionId: null,
    },
  ],
});

export const INITIAL_RESERVATIONS: MeteringReservation[] = [
  MeteringReservationSchema.parse({
    reservationId: 'res_alpha_active_002',
    accountId: 'acct_n1x_internal',
    tenantId: 'tenant_synth_001',
    operationId: 'op_alpha_branch_002',
    leafOperationId: 'leaf_alpha_branch_002',
    reservedCents: 2400,
    settledCents: null,
    currency: 'CNY',
    status: 'reserved',
    autoReleaseForbidden: false,
    excludedFromTicketIssuance: false,
    manualClosedByActorId: null,
    manualClosedByRole: null,
    manualClosedAt: null,
    riskAcceptanceNote: null,
    unknownCostUpperBoundCents: null,
    manualCloseAuditEventId: null,
    reconciledAt: null,
    reconciliationRef: null,
    partialUnfreezeEligibleBranchIds: [],
  }),
  MeteringReservationSchema.parse({
    reservationId: 'res_alpha_unknown_003',
    accountId: 'acct_byok_enterprise',
    tenantId: 'tenant_synth_001',
    operationId: 'op_alpha_remote_003',
    leafOperationId: 'leaf_alpha_remote_003',
    reservedCents: 4600,
    settledCents: null,
    currency: 'CNY',
    status: 'pending_remote_unknown',
    autoReleaseForbidden: true,
    excludedFromTicketIssuance: true,
    manualClosedByActorId: null,
    manualClosedByRole: null,
    manualClosedAt: null,
    riskAcceptanceNote: null,
    unknownCostUpperBoundCents: null,
    manualCloseAuditEventId: null,
    reconciledAt: null,
    reconciliationRef: null,
    partialUnfreezeEligibleBranchIds: ['node_merge_05'],
  }),
];

export function createInitialWorkboardState(): WorkboardState {
  return {
    graph: INITIAL_WORKBOARD_GRAPH,
    controlEpoch: 4,
    policyEpoch: 2,
    planOnlyTightened: false,
    lastRevocationCommand: null,
    branchMeta: {
      node_plan_01: {
        nodeId: 'node_plan_01',
        assignedModel: 'N1X Qwen3-72B（内网只规划）',
        executionMode: 'n1x_vllm',
        confidentiality: 'confidential_intranet_only',
        readByActor: true,
        readAt: '2026-12-27T08:15:00.000Z',
      },
      node_branch_02: {
        nodeId: 'node_branch_02',
        assignedModel: 'N1X vLLM（保密商机锁内网）',
        executionMode: 'n1x_vllm',
        confidentiality: 'confidential_intranet_only',
        readByActor: false,
        readAt: null,
        reservationId: 'res_alpha_active_002',
      },
      node_branch_03: {
        nodeId: 'node_branch_03',
        assignedModel: '企业 BYOK · 公开市场对照',
        executionMode: 'byok',
        confidentiality: 'internal_standard',
        missingBranchGap: '远端超时未回执：禁止自动释放预占，须负责人人工结案（C02）',
        readByActor: false,
        readAt: null,
        reservationId: 'res_alpha_unknown_003',
      },
      node_branch_04: {
        nodeId: 'node_branch_04',
        assignedModel: 'N1X vLLM（内网待补件）',
        executionMode: 'n1x_vllm',
        confidentiality: 'confidential_intranet_only',
        missingBranchGap: '缺失证据缺口：客户设备签收凭证与并发实测报告未到位',
        readByActor: false,
        readAt: null,
      },
      node_merge_05: {
        nodeId: 'node_merge_05',
        assignedModel: '内部自用 agy / Codex（脱敏草案）',
        executionMode: 'byos_internal_self_use',
        confidentiality: 'internal_standard',
        readByActor: false,
        readAt: null,
      },
      node_review_06: {
        nodeId: 'node_review_06',
        assignedModel: '人工独立盲审（零自动放行）',
        executionMode: 'n1x_vllm',
        confidentiality: 'confidential_intranet_only',
        blindReview: {
          required: true,
          approverActorId: 'approver_a',
          reviewerActorId: 'reviewer_b',
          status: 'pending_blind_review',
        },
        readByActor: false,
        readAt: null,
      },
    },
    reservations: INITIAL_RESERVATIONS,
  };
}

/**
 * Invariant: Reading a work item node NEVER closes or changes its execution status.
 */
export function markNodeReadWithoutClosing(
  state: WorkboardState,
  nodeId: string,
  nowIso: string = new Date().toISOString(),
): WorkboardState {
  const existing = state.branchMeta[nodeId];
  if (!existing) return state;
  return {
    ...state,
    branchMeta: {
      ...state.branchMeta,
      [nodeId]: {
        ...existing,
        readByActor: true,
        readAt: nowIso,
      },
    },
  };
}

/**
 * US-098 / C01: Immediately tighten to plan-only and bump controlEpoch.
 */
export function tightenToPlanOnly(
  state: WorkboardState,
  actorId: string,
  nowIso: string = new Date().toISOString(),
): WorkboardState {
  const nextEpoch = state.controlEpoch + 1;
  const cmd = ControlRevocationCommandSchema.parse({
    commandId: `cmd_tighten_${nextEpoch}_${Date.now()}`,
    tenantId: state.graph.tenantId,
    opportunityId: 'opp_alpha_001',
    partitionKey: `${state.graph.tenantId}:opp_alpha_001`,
    actorId,
    reason: 'user_stop_or_plan_only',
    tightenOnly: true,
    requestedAt: nowIso,
  });

  const nextNodes: WorkNode[] = state.graph.nodes.map((node) =>
    node.status === 'running'
      ? { ...node, status: 'waiting_human' }
      : node,
  );

  return {
    ...state,
    controlEpoch: nextEpoch,
    planOnlyTightened: true,
    lastRevocationCommand: cmd,
    graph: WorkGraphSchema.parse({
      ...state.graph,
      graphRev: state.graph.graphRev + 1,
      nodes: nextNodes,
    }),
  };
}

export interface ManualCloseInput {
  reservationId: string;
  nodeId: string;
  actorId: string;
  actorRole: WorkboardActorRole;
  riskAcceptanceNote: string;
  unknownCostUpperBoundCents: number;
  nowIso?: string;
}

export type ManualCloseResult =
  | { ok: true; state: WorkboardState; updatedReservation: MeteringReservation }
  | { ok: false; error: string };

/**
 * C02 / P0-03: Responsible-person manual_closed transition.
 * Strictly validates via MeteringReservationSchema:
 * - Only sme_owner or opportunity_approver allowed
 * - Requires riskAcceptanceNote (>=10 chars) & unknownCostUpperBoundCents
 * - Forbids autoRelease (autoReleaseForbidden=true) & permanently excludes operationId
 */
export function applyResponsibleManualClose(
  state: WorkboardState,
  input: ManualCloseInput,
): ManualCloseResult {
  const existing = state.reservations.find(
    (r) => r.reservationId === input.reservationId,
  );
  if (!existing) {
    return { ok: false, error: '未找到对应的待核预占记录。' };
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const auditId = `audit_mc_${Date.now()}`;

  const parsed = MeteringReservationSchema.safeParse({
    ...existing,
    status: 'manual_closed',
    autoReleaseForbidden: true,
    excludedFromTicketIssuance: true,
    manualClosedByActorId: input.actorId,
    manualClosedByRole: input.actorRole,
    manualClosedAt: nowIso,
    riskAcceptanceNote: input.riskAcceptanceNote.trim(),
    unknownCostUpperBoundCents: input.unknownCostUpperBoundCents,
    manualCloseAuditEventId: auditId,
    reconciledAt: null,
    reconciliationRef: null,
  });

  if (!parsed.success) {
    const firstMsg = parsed.error.issues[0]?.message ?? '人工结案参数校验失败';
    return { ok: false, error: firstMsg };
  }

  const updatedReservation = parsed.data;
  const nextNodes: WorkNode[] = state.graph.nodes.map((node) => {
    if (node.nodeId === input.nodeId) {
      return { ...node, status: 'manual_closed' };
    }
    return node;
  });

  return {
    ok: true,
    updatedReservation,
    state: {
      ...state,
      graph: WorkGraphSchema.parse({
        ...state.graph,
        workRev: state.graph.workRev + 1,
        graphRev: state.graph.graphRev + 1,
        nodes: nextNodes,
      }),
      reservations: state.reservations.map((r) =>
        r.reservationId === input.reservationId ? updatedReservation : r,
      ),
    },
  };
}

export function formatCentsYuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}
