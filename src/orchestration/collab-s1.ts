import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  WorkGraphSchema,
  WorkNodeSchema,
  type WorkGraph,
  type WorkNode,
} from '@contracts/commands';
import {
  GraphInvalidTransitionError,
  GraphLimitError,
  GraphNodeNotFoundError,
  S1_MAX_ACTIVE_SLOTS,
  S1_MAX_WORK_NODES,
  SingleActiveSlotError,
  WorkGraphError,
  areDependenciesCompleted,
  assertValidS1WorkGraph,
  completeWorkNode,
  computeTopologicalOrder,
  createManagedWorkGraph,
  dispatchWorkNode,
  getActiveExecutionNodes,
  getTransitiveDependentIds,
  retryFailedBranches,
  tightenWorkGraphToPlanOnly,
  type ManagedWorkGraph,
  type RetryBranchesResult,
} from './work-graph';

/**
 * Wave 2 Slot 4 — S1 Multi-Assistant Collaboration Engine
 * Covers:
 * - US-072: Branch split, cross-day steering timeline, in-flight honesty, cancel without erasing history
 * - US-077: Main-bot -> specialist-bot delegation & Plan-Only mode with ZERO execution side effects
 * - US-079: Urgent task insertion queuing cleanly under S1 single-active slot
 * - US-091: Partial failure retry (ONLY missing/failed branches; completed preserved) + design version gate (D3->D4)
 * - US-092: Mid-flight prerequisite insertion ("先补 US") superseding stale reviews while preserving unrelated branches
 * - US-093: User-assembled temporary multi-bot team preview & scoped material isolation
 * - US-096: Single-branch follow-up & scope change without disturbing sibling branches A/C
 * - US-101: Post-revocation / post-tighten human arbitration & merge governance
 * - US-151: Read-only multi-assistant incident triage with escalation decision linkage
 */

export class CollabS1Error extends WorkGraphError {
  readonly httpStatus: 403 | 409 | 412 | 422;

  constructor(
    code: string,
    message: string,
    httpStatus: 403 | 409 | 412 | 422 = 422,
  ) {
    super(code, message);
    this.name = 'CollabS1Error';
    this.httpStatus = httpStatus;
  }
}

export interface SteeringConstraint {
  constraintId: string;
  actorId: string;
  instruction: string;
  planOnlyEnforced: boolean;
  confirmedByActorId: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface DelegationProposal {
  delegationId: string;
  parentBotId: string;
  targetBotId: string;
  nodeId: string;
  goal: string;
  allowedFields: string[];
  budgetCapCents: number;
  deliverableFormat: string;
  destination: string;
  requiredForClosure: boolean;
  inheritsCreatorPrivileges: false;
  sharesRawLoginState: false;
  status: 'proposed' | 'approved' | 'rejected' | 'completed';
  approvedByActorId: string | null;
  approvedAt: string | null;
  rejectionReason: string | null;
}

export interface UrgentQueueEntry {
  nodeId: string;
  insertedByActorId: string;
  reason: string;
  priority: 'urgent';
  insertedAt: string;
  supersededNodeIds: string[];
}

export interface DesignPrerequisiteGate {
  gateId: string;
  designThreadId: string;
  requiredVersionLabel: string;
  previousVersionLabel: string | null;
  status: 'waiting_approval' | 'satisfied';
  waitingForActorId: string;
  approvedVersionLabel: string | null;
  approvedArtifactSha8: string | null;
  diffSummary: {
    changedOperations: string[];
    affectedUsIds: string[];
    gaps: string[];
    unaffectedBranchIds: string[];
  } | null;
  adoptedItems: string[];
  openedAt: string;
  satisfiedAt: string | null;
  autoPaidExecutionTriggered: false;
}

export interface BranchScopeRevision {
  revisionId: string;
  nodeId: string;
  branchVersion: number;
  previousRequirement: string;
  newRequirement: string;
  revisedByActorId: string;
  unaffectedSiblingNodeIds: string[];
  invalidatedSynthesisNodeIds: string[];
  revisedAt: string;
}

export interface ArbitrationDecisionRecord {
  arbitrationId: string;
  actorId: string;
  action:
    | 'adopt_branch'
    | 'reject_with_reason'
    | 'request_evidence'
    | 'resume_authorized_scope';
  targetNodeIds: string[];
  rationale: string;
  controlEpochAtDecision: number;
  workRevAtDecision: number;
  autoExecutionTriggered: false;
  decidedAt: string;
}

export interface IncidentTriageLinkage {
  incidentCycleId: string;
  diagnosticsReadOnly: true;
  autoRemediationForbidden: true;
  externalContactForbidden: true;
  allowedReadOnlyTools: string[];
  branchNodeIds: string[];
  blockedBranchReasons: Record<string, string>;
  escalatedToRole: 'sme_owner' | 'opportunity_approver' | null;
  escalationDecisionNote: string | null;
  linkedAt: string;
}

export interface CollabTimelineEvent {
  eventId: string;
  kind:
    | 'plan_only_toggled'
    | 'branches_split'
    | 'constraint_added'
    | 'constraint_confirmed'
    | 'delegation_proposed'
    | 'delegation_approved'
    | 'urgent_inserted'
    | 'partial_retry'
    | 'design_gate_updated'
    | 'team_committed'
    | 'branch_scope_revised'
    | 'arbitration_recorded'
    | 'incident_triage_linked'
    | 'work_cancelled'
    | 'node_dispatched';
  actorId: string;
  summary: string;
  at: string;
}

export interface CollabS1Session {
  managed: ManagedWorkGraph;
  /** US-077: Plan-only mode strictly guarantees ZERO execution side effects */
  planOnlyMode: boolean;
  executionSideEffectsCount: number;
  cancelled: boolean;
  cancelledAt: string | null;
  cancelledByActorId: string | null;
  cancelReason: string | null;
  /** Monotonic per-branch version fences (US-096) preventing stale receipts overwriting newer branch scope */
  branchVersions: Record<string, number>;
  /** Per-branch material scope isolation (US-093 / US-077) */
  branchScopedMaterials: Record<string, string[]>;
  /** Explicit per-branch labels for superseded in-flight work (US-092) */
  branchResultTags: Record<
    string,
    'current' | 'in_flight_superseded' | 'stale_version' | 'blocked_missing_permission'
  >;
  steeringConstraints: SteeringConstraint[];
  delegations: DelegationProposal[];
  urgentQueue: UrgentQueueEntry[];
  designGates: DesignPrerequisiteGate[];
  branchRevisions: BranchScopeRevision[];
  arbitrations: ArbitrationDecisionRecord[];
  incidentLinkage: IncidentTriageLinkage | null;
  timeline: CollabTimelineEvent[];
}

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// Preserve the saved base through in-process operations without adding fields to session payloads.
const savedSessionBases = new WeakMap<CollabS1Session, CollabS1Session>();

function cloneSession(session: CollabS1Session): CollabS1Session {
  const copy = structuredClone(session);
  const base = savedSessionBases.get(session);
  if (base) savedSessionBases.set(copy, base);
  return copy;
}

function readCollabSnapshot(stored: CollabS1Session): CollabS1Session {
  const copy = structuredClone(stored);
  savedSessionBases.set(copy, stored);
  return copy;
}

export function createCollabS1Session(
  managed: ManagedWorkGraph,
  options: { planOnlyMode?: boolean } = {},
): CollabS1Session {
  const branchVersions: Record<string, number> = {};
  const branchResultTags: CollabS1Session['branchResultTags'] = {};
  for (const node of managed.graph.nodes) {
    branchVersions[node.nodeId] = 1;
    branchResultTags[node.nodeId] = 'current';
  }
  return {
    managed: structuredClone(managed),
    planOnlyMode: options.planOnlyMode ?? managed.tightenedPlanOnly,
    executionSideEffectsCount: 0,
    cancelled: false,
    cancelledAt: null,
    cancelledByActorId: null,
    cancelReason: null,
    branchVersions,
    branchScopedMaterials: {},
    branchResultTags,
    steeringConstraints: [],
    delegations: [],
    urgentQueue: [],
    designGates: [],
    branchRevisions: [],
    arbitrations: [],
    incidentLinkage: null,
    timeline: [],
  };
}

/**
 * US-077: Toggle plan-only mode. When enabled, ZERO execution side effects can occur.
 */
export function setPlanOnlyMode(
  session: CollabS1Session,
  params: { enabled: boolean; actorId: string; reason: string; now?: string },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  next.planOnlyMode = params.enabled;
  if (params.enabled) {
    next.managed = tightenWorkGraphToPlanOnly(next.managed, params.reason, ts);
  } else {
    next.managed = {
      ...next.managed,
      tightenedPlanOnly: false,
      graph: WorkGraphSchema.parse({
        ...next.managed.graph,
        workRev: next.managed.graph.workRev + 1,
        graphRev: next.managed.graph.graphRev + 1,
      }),
      updatedAt: ts,
    };
  }
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'plan_only_toggled',
    actorId: params.actorId,
    summary: params.enabled
      ? `切换为只规划模式（零执行副作用）：${params.reason}`
      : `退出只规划模式：${params.reason}`,
    at: ts,
  });
  return next;
}

/**
 * US-072: Record a steering constraint (e.g. "只做比较，不要执行") with timeline;
 * downstream dispatch requires explicit confirmation before resuming.
 */
export function recordSteeringConstraint(
  session: CollabS1Session,
  params: {
    actorId: string;
    instruction: string;
    enforcePlanOnly?: boolean;
    now?: string;
  },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const enforcePlanOnly = params.enforcePlanOnly ?? true;

  const constraint: SteeringConstraint = {
    constraintId: makeId('cst'),
    actorId: params.actorId,
    instruction: params.instruction.trim(),
    planOnlyEnforced: enforcePlanOnly,
    confirmedByActorId: null,
    confirmedAt: null,
    createdAt: ts,
  };
  next.steeringConstraints.push(constraint);

  // Never pretend to undo an already-running in-flight action; keep truthful status
  if (enforcePlanOnly) {
    next.planOnlyMode = true;
    next.managed.tightenedPlanOnly = true;
    next.managed.graph = WorkGraphSchema.parse({
      ...next.managed.graph,
      workRev: next.managed.graph.workRev + 1,
      graphRev: next.managed.graph.graphRev + 1,
    });
  }

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'constraint_added',
    actorId: params.actorId,
    summary: `新增纠偏约束「${constraint.instruction}」（待接收方确认后继续）`,
    at: ts,
  });
  return next;
}

export function confirmSteeringConstraint(
  session: CollabS1Session,
  params: { constraintId: string; confirmerActorId: string; now?: string },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const target = next.steeringConstraints.find(
    (c) => c.constraintId === params.constraintId,
  );
  if (!target) {
    throw new CollabS1Error(
      'CONSTRAINT_NOT_FOUND',
      `Steering constraint not found: ${params.constraintId}`,
      422,
    );
  }
  target.confirmedByActorId = params.confirmerActorId;
  target.confirmedAt = ts;
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'constraint_confirmed',
    actorId: params.confirmerActorId,
    summary: `已确认约束「${target.instruction}」`,
    at: ts,
  });
  return next;
}

/**
 * US-072: Cancel work item without erasing history or pretending to undo in-flight actions.
 */
export function cancelWorkPreservingHistory(
  session: CollabS1Session,
  params: { actorId: string; reason: string; now?: string },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  next.cancelled = true;
  next.cancelledAt = ts;
  next.cancelledByActorId = params.actorId;
  next.cancelReason = params.reason;
  next.planOnlyMode = true;
  next.managed.tightenedPlanOnly = true;

  // Cancel unstarted/queued nodes, but keep already-completed or in-flight results truthful
  for (const node of next.managed.graph.nodes) {
    if (node.status === 'queued' || node.status === 'not_dispatched') {
      node.status = 'invalidated';
    }
  }
  next.managed.graph = WorkGraphSchema.parse({
    ...next.managed.graph,
    workRev: next.managed.graph.workRev + 1,
    graphRev: next.managed.graph.graphRev + 1,
  });
  next.managed.updatedAt = ts;

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'work_cancelled',
    actorId: params.actorId,
    summary: `已取消工作项（保留全部历史与在途记录）：${params.reason}`,
    at: ts,
  });
  return next;
}

/**
 * US-072: Split a plan into new sibling branches respecting S1 limits (max 8 nodes, acyclic, no recursion).
 */
export function splitWorkBranches(
  session: CollabS1Session,
  params: {
    actorId: string;
    parentNodeId: string;
    branches: Array<{
      nodeId: string;
      title: string;
      budgetCapCents: number;
      requiredForClosure?: boolean;
      allowedMaterials?: string[];
    }>;
    now?: string;
  },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);

  if (!next.managed.graph.nodes.some((n) => n.nodeId === params.parentNodeId)) {
    throw new GraphNodeNotFoundError(params.parentNodeId);
  }
  if (
    next.managed.graph.nodes.length + params.branches.length >
    S1_MAX_WORK_NODES
  ) {
    throw new GraphLimitError(
      `Splitting ${params.branches.length} branches would exceed S1 max ${S1_MAX_WORK_NODES} nodes`,
    );
  }

  const newNodes: WorkNode[] = params.branches.map((b) =>
    WorkNodeSchema.parse({
      nodeId: b.nodeId,
      kind: 'branch_execution',
      title: b.title,
      dependsOnNodeIds: [params.parentNodeId],
      requiredForClosure: b.requiredForClosure ?? true,
      budgetCapCents: b.budgetCapCents,
      status: 'queued',
      executionId: null,
    }),
  );

  const combinedNodes = [...next.managed.graph.nodes, ...newNodes];
  assertValidS1WorkGraph({
    nodes: combinedNodes,
    maxActiveSlots: S1_MAX_ACTIVE_SLOTS,
    allowRecursion: false,
  });

  const addedBudget = newNodes.reduce((sum, n) => sum + n.budgetCapCents, 0);
  const existingBudget = next.managed.graph.nodes.reduce(
    (sum, n) => sum + n.budgetCapCents,
    0,
  );
  if (existingBudget + addedBudget > next.managed.graph.totalBudgetCapCents) {
    throw new CollabS1Error(
      'BUDGET_CAP_EXCEEDED',
      `Split branches budget (${existingBudget + addedBudget}) exceeds work graph cap (${next.managed.graph.totalBudgetCapCents})`,
      422,
    );
  }

  next.managed.graph = WorkGraphSchema.parse({
    ...next.managed.graph,
    planRev: next.managed.graph.planRev + 1,
    graphRev: next.managed.graph.graphRev + 1,
    nodes: combinedNodes,
  });
  for (const b of params.branches) {
    next.branchVersions[b.nodeId] = 1;
    next.branchResultTags[b.nodeId] = 'current';
    if (b.allowedMaterials) {
      next.branchScopedMaterials[b.nodeId] = [...b.allowedMaterials];
    }
  }
  next.managed.updatedAt = ts;
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'branches_split',
    actorId: params.actorId,
    summary: `基于 ${params.parentNodeId} 拆分 ${newNodes.length} 个执行分支`,
    at: ts,
  });
  return next;
}

/**
 * US-077: Propose and approve Main Bot -> Specialist Bot delegation.
 * Strictly blocks circular delegation, over-budget, unavailable bots,
 * creator privilege inheritance, or raw login state sharing.
 */
export function proposeSpecialistDelegation(
  session: CollabS1Session,
  params: {
    actorId: string;
    parentBotId: string;
    targetBotId: string;
    nodeId: string;
    goal: string;
    allowedFields: string[];
    budgetCapCents: number;
    deliverableFormat: string;
    destination: string;
    requiredForClosure?: boolean;
    botAvailable?: boolean;
    inheritsCreatorPrivileges?: boolean;
    sharesRawLoginState?: boolean;
    now?: string;
  },
): { session: CollabS1Session; proposal: DelegationProposal } {
  const ts = nowIso(params.now);

  if (params.inheritsCreatorPrivileges === true) {
    throw new CollabS1Error(
      'BOT_PRIVILEGE_INHERITANCE_FORBIDDEN',
      'Specialist bots MUST NEVER inherit creator privileges',
      403,
    );
  }
  if (params.sharesRawLoginState === true) {
    throw new CollabS1Error(
      'RAW_LOGIN_STATE_SHARING_FORBIDDEN',
      'Delegation MUST NEVER share raw login cookies or credentials',
      403,
    );
  }
  if (params.botAvailable === false) {
    throw new CollabS1Error(
      'TARGET_BOT_UNAVAILABLE',
      `Target specialist bot "${params.targetBotId}" is unavailable; report gap instead of silent fallback`,
      422,
    );
  }
  if (params.parentBotId === params.targetBotId) {
    throw new CollabS1Error(
      'CIRCULAR_DELEGATION_FORBIDDEN',
      `Circular delegation rejected: "${params.parentBotId}" cannot delegate to itself`,
      422,
    );
  }

  // Detect multi-hop cycle in existing delegations (target -> ... -> parent)
  const adjacency = new Map<string, string[]>();
  for (const d of session.delegations) {
    if (d.status === 'rejected') continue;
    const list = adjacency.get(d.parentBotId) ?? [];
    list.push(d.targetBotId);
    adjacency.set(d.parentBotId, list);
  }
  const visited = new Set<string>();
  const stack = [params.targetBotId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === params.parentBotId) {
      throw new CollabS1Error(
        'CIRCULAR_DELEGATION_FORBIDDEN',
        `Circular delegation cycle detected between "${params.parentBotId}" and "${params.targetBotId}"`,
        422,
      );
    }
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adjacency.get(cur) ?? []) {
      stack.push(nxt);
    }
  }

  if (params.budgetCapCents > session.managed.graph.totalBudgetCapCents) {
    throw new CollabS1Error(
      'DELEGATION_BUDGET_EXCEEDED',
      `Delegation budget ${params.budgetCapCents} exceeds total graph budget ${session.managed.graph.totalBudgetCapCents}`,
      422,
    );
  }

  const next = cloneSession(session);
  const proposal: DelegationProposal = {
    delegationId: makeId('dlg'),
    parentBotId: params.parentBotId,
    targetBotId: params.targetBotId,
    nodeId: params.nodeId,
    goal: params.goal,
    allowedFields: [...params.allowedFields],
    budgetCapCents: params.budgetCapCents,
    deliverableFormat: params.deliverableFormat,
    destination: params.destination,
    requiredForClosure: params.requiredForClosure ?? true,
    inheritsCreatorPrivileges: false,
    sharesRawLoginState: false,
    status: 'proposed',
    approvedByActorId: null,
    approvedAt: null,
    rejectionReason: null,
  };

  next.delegations.push(proposal);
  next.branchScopedMaterials[params.nodeId] = [...params.allowedFields];
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'delegation_proposed',
    actorId: params.actorId,
    summary: `主助手 ${params.parentBotId} 提议委派 ${params.targetBotId}（字段 ${params.allowedFields.length} 项）`,
    at: ts,
  });

  return { session: next, proposal };
}

export function approveSpecialistDelegation(
  session: CollabS1Session,
  params: { delegationId: string; approverActorId: string; now?: string },
): CollabS1Session {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const proposal = next.delegations.find(
    (d) => d.delegationId === params.delegationId,
  );
  if (!proposal) {
    throw new CollabS1Error(
      'DELEGATION_NOT_FOUND',
      `Delegation proposal not found: ${params.delegationId}`,
      422,
    );
  }
  proposal.status = 'approved';
  proposal.approvedByActorId = params.approverActorId;
  proposal.approvedAt = ts;
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'delegation_approved',
    actorId: params.approverActorId,
    summary: `已批准委派 ${proposal.targetBotId} 执行节点 ${proposal.nodeId}`,
    at: ts,
  });
  return next;
}

/**
 * US-079 & US-092: Insert an urgent task / prerequisite node cleanly under S1 single-active slot.
 * - NEVER breaks maxActiveSlots = 1: if another node is currently running, the urgent task is queued at head.
 * - When `blocksDownstreamNodeIds` is provided (US-092 "先补 US"), rewires those nodes to depend on the
 *   urgent node, marks any currently in-flight downstream review truthfully as `in_flight_superseded`
 *   (old version, cannot sign off new version), leaves unrelated read-only branches intact, and incurs
 *   ZERO execution side effects during insertion.
 */
export function insertUrgentTaskS1(
  session: CollabS1Session,
  params: {
    actorId: string;
    nodeId: string;
    title: string;
    kind?: WorkNode['kind'];
    dependsOnNodeIds?: string[];
    blocksDownstreamNodeIds?: string[];
    budgetCapCents: number;
    reason: string;
    now?: string;
  },
): {
  session: CollabS1Session;
  queuedBehindActiveNodeId: string | null;
  supersededInFlightNodeIds: string[];
  unaffectedNodeIds: string[];
} {
  const ts = nowIso(params.now);
  const next = cloneSession(session);

  if (next.managed.graph.nodes.length + 1 > S1_MAX_WORK_NODES) {
    throw new GraphLimitError(
      `Cannot insert urgent node "${params.nodeId}": already at S1 max ${S1_MAX_WORK_NODES} nodes`,
    );
  }

  const urgentNode = WorkNodeSchema.parse({
    nodeId: params.nodeId,
    kind: params.kind ?? 'branch_execution',
    title: params.title,
    dependsOnNodeIds: [...(params.dependsOnNodeIds ?? [])],
    requiredForClosure: true,
    budgetCapCents: params.budgetCapCents,
    status: 'queued',
    executionId: null,
  });

  const blocksSet = new Set(params.blocksDownstreamNodeIds ?? []);
  const supersededInFlightNodeIds: string[] = [];
  const unaffectedNodeIds: string[] = [];

  for (const node of next.managed.graph.nodes) {
    if (blocksSet.has(node.nodeId)) {
      if (!node.dependsOnNodeIds.includes(params.nodeId)) {
        node.dependsOnNodeIds = [...node.dependsOnNodeIds, params.nodeId];
      }
      if (node.status === 'running') {
        // US-092: Keep in-flight action truthful, tag it as superseded old version
        next.branchResultTags[node.nodeId] = 'in_flight_superseded';
        supersededInFlightNodeIds.push(node.nodeId);
      } else if (node.status === 'queued' || node.status === 'not_dispatched') {
        node.status = 'waiting_dependency';
        next.branchResultTags[node.nodeId] = 'stale_version';
      }
    } else {
      unaffectedNodeIds.push(node.nodeId);
    }
  }

  const combinedNodes = [...next.managed.graph.nodes, urgentNode];
  assertValidS1WorkGraph({
    nodes: combinedNodes,
    maxActiveSlots: S1_MAX_ACTIVE_SLOTS,
    allowRecursion: false,
  });

  const activeNodes = getActiveExecutionNodes(next.managed.graph);
  const queuedBehindActiveNodeId = activeNodes[0]?.nodeId ?? null;

  next.managed.graph = WorkGraphSchema.parse({
    ...next.managed.graph,
    workRev: next.managed.graph.workRev + 1,
    planRev: next.managed.graph.planRev + 1,
    graphRev: next.managed.graph.graphRev + 1,
    nodes: combinedNodes,
  });
  next.branchVersions[params.nodeId] = 1;
  next.branchResultTags[params.nodeId] = 'current';
  next.urgentQueue.unshift({
    nodeId: params.nodeId,
    insertedByActorId: params.actorId,
    reason: params.reason,
    priority: 'urgent',
    insertedAt: ts,
    supersededNodeIds: [...blocksSet],
  });
  next.managed.updatedAt = ts;

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'urgent_inserted',
    actorId: params.actorId,
    summary: queuedBehindActiveNodeId
      ? `紧急任务 ${params.nodeId} 已排入单活队首（等待当前活动节点 ${queuedBehindActiveNodeId} 释放）`
      : `紧急任务 ${params.nodeId} 已排入单活队首待派发`,
    at: ts,
  });

  return {
    session: next,
    queuedBehindActiveNodeId,
    supersededInFlightNodeIds: supersededInFlightNodeIds.sort((a, b) =>
      a.localeCompare(b),
    ),
    unaffectedNodeIds: unaffectedNodeIds.sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * S1 Priority-Aware Dispatch:
 * - Enforces planOnlyMode = ZERO execution side effects (US-077).
 * - Enforces unconfirmed steering constraints block dispatch (US-072).
 * - Enforces cancelled work items cannot dispatch.
 * - Enforces S1 single-active slot (maxActiveSlots = 1).
 * - Picks urgent queued tasks ahead of normal topological queue (US-079).
 */
export function dispatchNextInS1(
  session: CollabS1Session,
  params: { actorId: string; executionId: string; preferredNodeId?: string; now?: string },
): { session: CollabS1Session; dispatchedNodeId: string } {
  const ts = nowIso(params.now);

  if (session.cancelled) {
    throw new CollabS1Error(
      'WORK_ITEM_CANCELLED',
      'Cannot dispatch node on a cancelled work item',
      409,
    );
  }
  if (session.planOnlyMode || session.managed.tightenedPlanOnly) {
    throw new CollabS1Error(
      'PLAN_ONLY_ZERO_SIDE_EFFECTS',
      'Plan-only mode is active; execution dispatch is blocked to guarantee zero side effects',
      409,
    );
  }

  const unconfirmed = session.steeringConstraints.find(
    (c) => c.confirmedAt === null,
  );
  if (unconfirmed) {
    throw new CollabS1Error(
      'STEERING_CONSTRAINT_UNCONFIRMED',
      `Cannot dispatch before confirming steering constraint "${unconfirmed.instruction}"`,
      409,
    );
  }

  const active = getActiveExecutionNodes(session.managed.graph);
  if (active.length >= S1_MAX_ACTIVE_SLOTS) {
    throw new SingleActiveSlotError(
      active[0]!.nodeId,
      params.preferredNodeId ?? 'next_queued',
    );
  }

  const byId = new Map(session.managed.graph.nodes.map((n) => [n.nodeId, n]));
  let selectedNodeId: string | null = null;

  if (params.preferredNodeId) {
    const candidate = byId.get(params.preferredNodeId);
    if (!candidate) {
      throw new GraphNodeNotFoundError(params.preferredNodeId);
    }
    selectedNodeId = candidate.nodeId;
  } else {
    // 1. Urgent priority queue first (US-079)
    for (const urgent of session.urgentQueue) {
      const node = byId.get(urgent.nodeId);
      if (
        node &&
        (node.status === 'queued' || node.status === 'not_dispatched') &&
        areDependenciesCompleted(session.managed.graph, node)
      ) {
        selectedNodeId = node.nodeId;
        break;
      }
    }
    // 2. Fallback to deterministic topological order
    if (!selectedNodeId) {
      const topo = computeTopologicalOrder(session.managed.graph);
      for (const id of topo) {
        const node = byId.get(id)!;
        if (
          (node.status === 'queued' || node.status === 'not_dispatched') &&
          areDependenciesCompleted(session.managed.graph, node)
        ) {
          selectedNodeId = node.nodeId;
          break;
        }
      }
    }
  }

  if (!selectedNodeId) {
    throw new GraphInvalidTransitionError(
      'No schedulable node ready for S1 dispatch',
    );
  }

  const next = cloneSession(session);
  next.managed = dispatchWorkNode(
    next.managed,
    selectedNodeId,
    params.executionId,
    ts,
  );
  next.executionSideEffectsCount += 1;
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'node_dispatched',
    actorId: params.actorId,
    summary: `单活槽位派发节点 ${selectedNodeId}（执行号 ${params.executionId}）`,
    at: ts,
  });
  return { session: next, dispatchedNodeId: selectedNodeId };
}

/**
 * US-091: Partial failure retry — retries ONLY missing/failed/invalidated branches
 * while strictly preserving all already-completed branches and their artifacts.
 */
export function retryMissingOrFailedBranchesS1(
  session: CollabS1Session,
  params: { actorId: string; targetNodeIds?: string[]; now?: string },
): { session: CollabS1Session; result: RetryBranchesResult } {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const result = retryFailedBranches(next.managed, params.targetNodeIds, ts);
  next.managed = result.managed;

  for (const nodeId of result.retriedNodeIds) {
    next.branchVersions[nodeId] = (next.branchVersions[nodeId] ?? 1) + 1;
    next.branchResultTags[nodeId] = 'current';
    if (next.incidentLinkage) {
      delete next.incidentLinkage.blockedBranchReasons[nodeId];
    }
  }

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'partial_retry',
    actorId: params.actorId,
    summary: `仅重试缺失/失败分支 [${result.retriedNodeIds.join(', ')}]，完整保留已通过分支 [${result.preservedCompletedNodeIds.join(', ')}]`,
    at: ts,
  });

  return { session: next, result };
}

/**
 * US-091: Design-finalization prerequisite gate (e.g. wait for D4 vs preview / D3).
 * Rejects unversioned "ready" reminders and never auto-triggers paid execution.
 */
export function registerDesignPrerequisiteGate(
  session: CollabS1Session,
  params: {
    actorId: string;
    designThreadId: string;
    requiredVersionLabel: string;
    previousVersionLabel?: string | null;
    waitingForActorId: string;
    now?: string;
  },
): { session: CollabS1Session; gate: DesignPrerequisiteGate } {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const gate: DesignPrerequisiteGate = {
    gateId: makeId('dgate'),
    designThreadId: params.designThreadId,
    requiredVersionLabel: params.requiredVersionLabel,
    previousVersionLabel: params.previousVersionLabel ?? null,
    status: 'waiting_approval',
    waitingForActorId: params.waitingForActorId,
    approvedVersionLabel: null,
    approvedArtifactSha8: null,
    diffSummary: null,
    adoptedItems: [],
    openedAt: ts,
    satisfiedAt: null,
    autoPaidExecutionTriggered: false,
  };
  next.designGates.push(gate);
  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'design_gate_updated',
    actorId: params.actorId,
    summary: `等待设计定稿 ${params.requiredVersionLabel}（责任人 ${params.waitingForActorId}）`,
    at: ts,
  });
  return { session: next, gate };
}

export function resolveDesignPrerequisiteGate(
  session: CollabS1Session,
  params: {
    gateId: string;
    actorId: string;
    approvedVersionLabel: string | null;
    approvedArtifactSha8: string | null;
    authorityValid: boolean;
    supersededByNewerVersion?: boolean;
    diffSummary?: DesignPrerequisiteGate['diffSummary'];
    adoptedItems?: string[];
    now?: string;
  },
): { session: CollabS1Session; satisfied: boolean; waitingReason: string | null } {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const gate = next.designGates.find((g) => g.gateId === params.gateId);
  if (!gate) {
    throw new CollabS1Error(
      'DESIGN_GATE_NOT_FOUND',
      `Design prerequisite gate not found: ${params.gateId}`,
      422,
    );
  }

  // US-091: Reject vague "好了" without concrete version, revoked authority, or superseded version
  if (
    !params.approvedVersionLabel ||
    !params.approvedArtifactSha8 ||
    !params.authorityValid ||
    params.supersededByNewerVersion === true ||
    params.approvedVersionLabel !== gate.requiredVersionLabel
  ) {
    const waitingReason = !params.approvedVersionLabel || !params.approvedArtifactSha8
      ? '缺少明确批准版本号或指纹，保持等待且不自动启动付费任务'
      : !params.authorityValid
        ? '设计批准权限已失效，保持等待'
        : params.supersededByNewerVersion
          ? '所提供版本已被替代，保持等待'
          : `版本不匹配：需要 ${gate.requiredVersionLabel}，收到 ${params.approvedVersionLabel}`;

    return { session: next, satisfied: false, waitingReason };
  }

  gate.status = 'satisfied';
  gate.approvedVersionLabel = params.approvedVersionLabel;
  gate.approvedArtifactSha8 = params.approvedArtifactSha8;
  gate.diffSummary = params.diffSummary ?? null;
  gate.adoptedItems = [...(params.adoptedItems ?? [])];
  gate.satisfiedAt = ts;
  gate.autoPaidExecutionTriggered = false;

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'design_gate_updated',
    actorId: params.actorId,
    summary: `前置设计版本 ${gate.approvedVersionLabel}（${gate.approvedArtifactSha8}）已确认到位，等待人工按项采纳`,
    at: ts,
  });

  return { session: next, satisfied: true, waitingReason: null };
}

/**
 * US-093: Preview & commit a user-assembled temporary multi-bot team.
 * Enforces authorized bot list, no silent extra bots, no circular delegation,
 * and strictly isolated per-branch material lists.
 */
export interface TeamMemberSpec {
  nodeId: string;
  botId: string;
  title: string;
  authorized: boolean;
  allowedMaterials: string[];
  question: string;
  deliverableFormat: string;
  modelLabel: string;
  destination: string;
  requiredForClosure: boolean;
  budgetCapCents: number;
  spawnsUnauthorizedSubBot?: boolean;
}

export function commitTemporaryTeamS1(
  session: CollabS1Session,
  params: {
    actorId: string;
    parentNodeId: string;
    members: TeamMemberSpec[];
    now?: string;
  },
): {
  session: CollabS1Session;
  teamPreview: {
    totalBudgetCapCents: number;
    requiredNodeIds: string[];
    optionalNodeIds: string[];
    scopedMaterialsByNode: Record<string, string[]>;
  };
} {
  if (params.members.length === 0) {
    throw new CollabS1Error(
      'EMPTY_TEAM_SPEC',
      'Temporary team requires at least 1 bot assignment',
      422,
    );
  }
  const seenBots = new Set<string>();
  for (const m of params.members) {
    if (!m.authorized) {
      throw new CollabS1Error(
        'UNAUTHORIZED_BOT_ASSIGNMENT',
        `Bot "${m.botId}" is not authorized for this work item`,
        403,
      );
    }
    if (m.spawnsUnauthorizedSubBot) {
      throw new CollabS1Error(
        'UNAUTHORIZED_SUB_DELEGATION',
        `Bot "${m.botId}" attempted unauthorized sub-bot spawning`,
        403,
      );
    }
    if (seenBots.has(m.botId)) {
      throw new CollabS1Error(
        'DUPLICATE_TEAM_BOT',
        `Duplicate bot "${m.botId}" in temporary team specification`,
        422,
      );
    }
    seenBots.add(m.botId);
  }

  const ts = nowIso(params.now);
  const split = splitWorkBranches(session, {
    actorId: params.actorId,
    parentNodeId: params.parentNodeId,
    branches: params.members.map((m) => ({
      nodeId: m.nodeId,
      title: m.title,
      budgetCapCents: m.budgetCapCents,
      requiredForClosure: m.requiredForClosure,
      allowedMaterials: m.allowedMaterials,
    })),
    now: ts,
  });

  const scopedMaterialsByNode: Record<string, string[]> = {};
  for (const m of params.members) {
    scopedMaterialsByNode[m.nodeId] = [...m.allowedMaterials];
    split.managed.nodeMeta[m.nodeId] = {
      ...split.managed.nodeMeta[m.nodeId],
      authorBotId: m.botId,
    };
  }

  split.timeline.push({
    eventId: makeId('evt'),
    kind: 'team_committed',
    actorId: params.actorId,
    summary: `已确认临时团队分工（${params.members.length} 位助手，材料按分支严格隔离）`,
    at: ts,
  });

  return {
    session: split,
    teamPreview: {
      totalBudgetCapCents: params.members.reduce(
        (sum, m) => sum + m.budgetCapCents,
        0,
      ),
      requiredNodeIds: params.members
        .filter((m) => m.requiredForClosure)
        .map((m) => m.nodeId),
      optionalNodeIds: params.members
        .filter((m) => !m.requiredForClosure)
        .map((m) => m.nodeId),
      scopedMaterialsByNode,
    },
  };
}

/**
 * US-096: Single-branch follow-up & requirement change without disturbing sibling branches A/C.
 * - Increments target branch version fence (`branchVersions[nodeId] += 1`).
 * - Invalidates downstream merge/synthesis nodes that depended on the old branch output.
 * - Rejects stale old-branch receipts via `completeBranchWithVersionFence`.
 */
export function reviseSingleBranchScope(
  session: CollabS1Session,
  params: {
    actorId: string;
    nodeId: string;
    previousRequirement: string;
    newRequirement: string;
    now?: string;
  },
): {
  session: CollabS1Session;
  revision: BranchScopeRevision;
} {
  const ts = nowIso(params.now);
  const next = cloneSession(session);
  const target = next.managed.graph.nodes.find(
    (n) => n.nodeId === params.nodeId,
  );
  if (!target) {
    throw new GraphNodeNotFoundError(params.nodeId);
  }

  const newBranchVersion = (next.branchVersions[params.nodeId] ?? 1) + 1;
  next.branchVersions[params.nodeId] = newBranchVersion;
  next.branchResultTags[params.nodeId] = 'current';

  // Pause & re-queue ONLY the revised branch
  target.status = 'queued';
  target.executionId = null;

  const dependentIds = getTransitiveDependentIds(
    next.managed.graph,
    params.nodeId,
  );
  const invalidatedSynthesisNodeIds: string[] = [];
  const unaffectedSiblingNodeIds: string[] = [];

  for (const node of next.managed.graph.nodes) {
    if (node.nodeId === params.nodeId) continue;
    if (dependentIds.has(node.nodeId)) {
      if (node.status === 'completed' || node.status === 'waiting_human') {
        node.status = 'invalidated';
        invalidatedSynthesisNodeIds.push(node.nodeId);
      } else if (
        node.status === 'queued' ||
        node.status === 'not_dispatched' ||
        node.status === 'waiting_dependency'
      ) {
        node.status = 'waiting_dependency';
        invalidatedSynthesisNodeIds.push(node.nodeId);
      }
    } else {
      unaffectedSiblingNodeIds.push(node.nodeId);
    }
  }

  next.managed.graph = WorkGraphSchema.parse({
    ...next.managed.graph,
    planRev: next.managed.graph.planRev + 1,
    graphRev: next.managed.graph.graphRev + 1,
  });
  next.managed.updatedAt = ts;

  const revision: BranchScopeRevision = {
    revisionId: makeId('brev'),
    nodeId: params.nodeId,
    branchVersion: newBranchVersion,
    previousRequirement: params.previousRequirement,
    newRequirement: params.newRequirement,
    revisedByActorId: params.actorId,
    unaffectedSiblingNodeIds: unaffectedSiblingNodeIds.sort((a, b) =>
      a.localeCompare(b),
    ),
    invalidatedSynthesisNodeIds: invalidatedSynthesisNodeIds.sort((a, b) =>
      a.localeCompare(b),
    ),
    revisedAt: ts,
  };
  next.branchRevisions.push(revision);

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'branch_scope_revised',
    actorId: params.actorId,
    summary: `分支 ${params.nodeId} 口径修订至 v${newBranchVersion}（同级分支不受影响，已失效旧汇总 ${invalidatedSynthesisNodeIds.length} 项）`,
    at: ts,
  });

  return { session: next, revision };
}

/**
 * US-096: Complete a branch with branchVersion fence — rejects stale receipts from old branch version.
 */
export function completeBranchWithVersionFence(
  session: CollabS1Session,
  params: {
    nodeId: string;
    branchVersion: number;
    deliverableDigest?: string;
    sanitizedSummary?: string;
    now?: string;
  },
): CollabS1Session {
  const currentVersion = session.branchVersions[params.nodeId];
  if (currentVersion === undefined) {
    throw new GraphNodeNotFoundError(params.nodeId);
  }
  if (params.branchVersion !== currentVersion) {
    throw new CollabS1Error(
      'STALE_BRANCH_RECEIPT_REJECTED',
      `Stale receipt for branch "${params.nodeId}" (got v${params.branchVersion}, current v${currentVersion}) cannot overwrite newer scope`,
      409,
    );
  }
  const next = cloneSession(session);
  next.managed = completeWorkNode(
    next.managed,
    params.nodeId,
    {
      deliverableDigest: params.deliverableDigest,
      sanitizedSummary: params.sanitizedSummary,
    },
    params.now,
  );
  return next;
}

/**
 * US-101: Post-revocation / post-tighten human arbitration record.
 * Recording arbitration NEVER auto-executes paid actions.
 */
export function recordPostRevokeArbitration(
  session: CollabS1Session,
  params: {
    actorId: string;
    action: ArbitrationDecisionRecord['action'];
    targetNodeIds: string[];
    rationale: string;
    now?: string;
  },
): { session: CollabS1Session; decision: ArbitrationDecisionRecord } {
  if (!params.rationale.trim()) {
    throw new CollabS1Error(
      'ARBITRATION_RATIONALE_REQUIRED',
      'Human arbitration requires a non-empty rationale',
      422,
    );
  }
  const ts = nowIso(params.now);
  const next = cloneSession(session);

  const decision: ArbitrationDecisionRecord = {
    arbitrationId: makeId('arb'),
    actorId: params.actorId,
    action: params.action,
    targetNodeIds: [...params.targetNodeIds],
    rationale: params.rationale.trim(),
    controlEpochAtDecision: next.managed.controlEpoch,
    workRevAtDecision: next.managed.graph.workRev,
    autoExecutionTriggered: false,
    decidedAt: ts,
  };
  next.arbitrations.push(decision);

  if (params.action === 'resume_authorized_scope') {
    next.planOnlyMode = false;
    next.managed.tightenedPlanOnly = false;
    for (const nodeId of params.targetNodeIds) {
      const node = next.managed.graph.nodes.find((n) => n.nodeId === nodeId);
      if (node && node.status === 'waiting_human') {
        node.status = 'queued';
      }
    }
    next.managed.pausedBeforeHumanApproval = next.managed.graph.nodes.some(
      (n) => n.status === 'waiting_human',
    );
  }

  next.managed.graph = WorkGraphSchema.parse({
    ...next.managed.graph,
    workRev: next.managed.graph.workRev + 1,
    graphRev: next.managed.graph.graphRev + 1,
  });
  next.managed.updatedAt = ts;

  next.timeline.push({
    eventId: makeId('evt'),
    kind: 'arbitration_recorded',
    actorId: params.actorId,
    summary: `负责人裁决（${params.action}）：${decision.rationale}`,
    at: ts,
  });

  return { session: next, decision };
}

/**
 * US-151: Multi-assistant read-only incident triage & escalation linkage.
 * - Spawns 3 read-only diagnostic branches under S1 single-active slot (strictly queued).
 * - Enforces diagnosticsReadOnly = true, autoRemediationForbidden = true, externalContactForbidden = true.
 * - Supports marking one branch blocked by missing permission while preserving the other 2 valid receipts.
 * - Refuses to claim root cause located when required diagnostic branches are missing/blocked.
 */
export function createIncidentTriageCollab(params: {
  workItemId: string;
  tenantId: string;
  projectId: string;
  incidentCycleId: string;
  actorId: string;
  totalBudgetCapCents: number;
  checks: Array<{
    nodeId: string;
    title: string;
    budgetCapCents: number;
    allowedMaterials: string[];
    missingPermissionReason?: string;
  }>;
  allowedReadOnlyTools: string[];
  escalatedToRole?: 'sme_owner' | 'opportunity_approver' | null;
  escalationDecisionNote?: string | null;
  now?: string;
}): CollabS1Session {
  const ts = nowIso(params.now);
  const forbiddenToolPattern = /(restart|reboot|modify|write|deploy|publish|email|webhook|send_external|grant_expand)/i;
  for (const tool of params.allowedReadOnlyTools) {
    if (forbiddenToolPattern.test(tool)) {
      throw new CollabS1Error(
        'READ_ONLY_DIAGNOSTICS_VIOLATION',
        `Incident triage forbids mutating or external tool "${tool}" (US-151)`,
        403,
      );
    }
  }

  const nodes: WorkNode[] = params.checks.map((c) =>
    WorkNodeSchema.parse({
      nodeId: c.nodeId,
      kind: 'branch_execution',
      title: c.title,
      dependsOnNodeIds: [],
      requiredForClosure: true,
      budgetCapCents: c.budgetCapCents,
      status: c.missingPermissionReason ? 'failed' : 'queued',
      executionId: null,
    }),
  );

  const managed = createManagedWorkGraph({
    workItemId: params.workItemId,
    tenantId: params.tenantId,
    projectId: params.projectId,
    totalBudgetCapCents: params.totalBudgetCapCents,
    nodes,
    now: ts,
  });

  const session = createCollabS1Session(managed, { planOnlyMode: false });
  const blockedBranchReasons: Record<string, string> = {};

  for (const c of params.checks) {
    session.branchScopedMaterials[c.nodeId] = [...c.allowedMaterials];
    if (c.missingPermissionReason) {
      blockedBranchReasons[c.nodeId] = c.missingPermissionReason;
      session.branchResultTags[c.nodeId] = 'blocked_missing_permission';
      session.managed.nodeMeta[c.nodeId] = {
        ...session.managed.nodeMeta[c.nodeId],
        blockedReason: c.missingPermissionReason,
      };
    }
  }

  session.incidentLinkage = {
    incidentCycleId: params.incidentCycleId,
    diagnosticsReadOnly: true,
    autoRemediationForbidden: true,
    externalContactForbidden: true,
    allowedReadOnlyTools: [...params.allowedReadOnlyTools],
    branchNodeIds: params.checks.map((c) => c.nodeId),
    blockedBranchReasons,
    escalatedToRole: params.escalatedToRole ?? null,
    escalationDecisionNote: params.escalationDecisionNote ?? null,
    linkedAt: ts,
  };

  session.timeline.push({
    eventId: makeId('evt'),
    kind: 'incident_triage_linked',
    actorId: params.actorId,
    summary: `已关联告警事件 ${params.incidentCycleId} 发起 ${params.checks.length} 项只读排查（S1 串行排队，零自动修复）`,
    at: ts,
  });

  return session;
}

export function evaluateIncidentTriageReadiness(session: CollabS1Session): {
  incidentCycleId: string | null;
  completedBranchIds: string[];
  blockedBranchIds: string[];
  pendingBranchIds: string[];
  canDeclareRootCauseLocated: boolean;
  blockingReasons: string[];
} {
  const completedBranchIds: string[] = [];
  const blockedBranchIds: string[] = [];
  const pendingBranchIds: string[] = [];
  const blockingReasons: string[] = [];

  for (const node of session.managed.graph.nodes) {
    if (node.status === 'completed') {
      completedBranchIds.push(node.nodeId);
    } else if (
      node.status === 'failed' ||
      session.branchResultTags[node.nodeId] === 'blocked_missing_permission'
    ) {
      blockedBranchIds.push(node.nodeId);
      const reason =
        session.incidentLinkage?.blockedBranchReasons[node.nodeId] ??
        session.managed.nodeMeta[node.nodeId]?.blockedReason ??
        '必需排查分支受阻';
      blockingReasons.push(`${node.nodeId}: ${reason}`);
    } else {
      pendingBranchIds.push(node.nodeId);
      if (node.requiredForClosure) {
        blockingReasons.push(`${node.nodeId}: 尚未完成只读排查`);
      }
    }
  }

  const requiredAllDone = session.managed.graph.nodes
    .filter((n) => n.requiredForClosure)
    .every((n) => n.status === 'completed');

  return {
    incidentCycleId: session.incidentLinkage?.incidentCycleId ?? null,
    completedBranchIds: completedBranchIds.sort((a, b) => a.localeCompare(b)),
    blockedBranchIds: blockedBranchIds.sort((a, b) => a.localeCompare(b)),
    pendingBranchIds: pendingBranchIds.sort((a, b) => a.localeCompare(b)),
    canDeclareRootCauseLocated: requiredAllDone && blockedBranchIds.length === 0,
    blockingReasons,
  };
}

function collabScopeKey(graph: WorkGraph): string {
  return JSON.stringify([graph.tenantId, graph.projectId]);
}

function assertFreshCollabWrite(
  current: CollabS1Session,
  next: CollabS1Session,
  base: CollabS1Session | undefined,
): void {
  const before = current.managed;
  const after = next.managed;
  const sameGraphRev = after.graph.graphRev === before.graph.graphRev;
  // The route creates the first incident graph from scratch at v1.
  const initialIncidentLink =
    sameGraphRev &&
    before.graph.graphRev === 1 &&
    current.timeline.length === 0 &&
    !current.planOnlyMode &&
    !before.tightenedPlanOnly &&
    next.incidentLinkage !== null &&
    next.timeline.length === 1 &&
    next.timeline[0]?.kind === 'incident_triage_linked' &&
    before.graph.nodes.every((node) =>
      node.status !== 'running' &&
      node.status !== 'pending_remote_unknown' &&
      node.status !== 'manual_closed',
    );

  const versionRegressed =
    after.graph.graphRev < before.graph.graphRev ||
    after.graph.workRev < before.graph.workRev ||
    after.graph.planRev < before.graph.planRev ||
    after.policyEpoch < before.policyEpoch ||
    after.controlEpoch < before.controlEpoch ||
    next.executionSideEffectsCount < current.executionSideEffectsCount;
  const branchVersionRegressed = !initialIncidentLink &&
    Object.entries(current.branchVersions).some(([nodeId, version]) =>
      !Object.hasOwn(next.branchVersions, nodeId) || (next.branchVersions[nodeId] ?? 0) < version,
    );
  const graphChangedWithoutRevision =
    !initialIncidentLink && sameGraphRev && !isDeepStrictEqual(after.graph, before.graph);
  const hasNoNewVersionOrEvent =
    sameGraphRev &&
    next.timeline.length === current.timeline.length &&
    after.policyEpoch === before.policyEpoch &&
    after.controlEpoch === before.controlEpoch;

  if (
    (base && base !== current) ||
    versionRegressed ||
    branchVersionRegressed ||
    graphChangedWithoutRevision ||
    hasNoNewVersionOrEvent ||
    (current.cancelled && !next.cancelled) ||
    !isDeepStrictEqual(next.timeline.slice(0, current.timeline.length), current.timeline)
  ) {
    throw new CollabS1Error(
      'STALE_COLLAB_SESSION',
      'Collaboration snapshot conflicts with the current session',
      409,
    );
  }
}

/**
 * Stateful S1 Collaboration Service used by API routes.
 */
export class CollabS1Service {
  private readonly sessions = new Map<string, Map<string, CollabS1Session>>();

  getOrCreateFromGraph(managed: ManagedWorkGraph): CollabS1Session {
    const graph = managed.graph;
    const scopeKey = collabScopeKey(graph);
    const scopes = this.sessions.get(graph.workItemId) ?? new Map<string, CollabS1Session>();
    const existing = scopes.get(scopeKey);
    if (existing) {
      return readCollabSnapshot(existing);
    }
    const created = createCollabS1Session(managed);
    scopes.set(scopeKey, created);
    this.sessions.set(graph.workItemId, scopes);
    return readCollabSnapshot(created);
  }

  save(session: CollabS1Session): CollabS1Session {
    const graph = session.managed.graph;
    const scopeKey = collabScopeKey(graph);
    const scopes = this.sessions.get(graph.workItemId) ?? new Map<string, CollabS1Session>();
    const existing = scopes.get(scopeKey);
    const base = savedSessionBases.get(session);
    const baseGraph = base?.managed.graph;
    if (
      (baseGraph && (baseGraph.workItemId !== graph.workItemId || collabScopeKey(baseGraph) !== scopeKey)) ||
      (!existing && scopes.size > 0)
    ) {
      throw new CollabS1Error(
        'COLLAB_SESSION_SCOPE_MISMATCH',
        'Collaboration snapshot does not match a registered work item scope',
        409,
      );
    }
    if (existing && isDeepStrictEqual(session, existing)) {
      savedSessionBases.set(session, existing);
      return readCollabSnapshot(existing);
    }
    if (existing) {
      assertFreshCollabWrite(existing, session, base);
    }
    const stored = structuredClone(session);
    scopes.set(scopeKey, stored);
    this.sessions.set(graph.workItemId, scopes);
    savedSessionBases.set(session, stored);
    return readCollabSnapshot(stored);
  }

  get(workItemId: string): CollabS1Session | null {
    const scopes = this.sessions.get(workItemId);
    // Callers without a scope cannot disambiguate a reused work item ID.
    if (scopes?.size !== 1) return null;
    const [existing] = scopes.values();
    return existing ? readCollabSnapshot(existing) : null;
  }

  clear(): void {
    this.sessions.clear();
  }
}

declare global {
  var __opcorbitCollabS1Service: CollabS1Service | undefined;
}

export function getCollabS1Service(): CollabS1Service {
  if (!globalThis.__opcorbitCollabS1Service) {
    globalThis.__opcorbitCollabS1Service = new CollabS1Service();
  }
  return globalThis.__opcorbitCollabS1Service;
}

export function resetCollabS1Service(): CollabS1Service {
  globalThis.__opcorbitCollabS1Service = new CollabS1Service();
  return globalThis.__opcorbitCollabS1Service;
}
