import {
  WorkGraphSchema,
  WorkNodeSchema,
  type WorkGraph,
  type WorkNode,
} from '@contracts/commands';

export const S1_MAX_WORK_NODES = 8 as const;
export const S1_MAX_ACTIVE_SLOTS = 1 as const;

export class WorkGraphError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkGraphError';
    this.code = code;
  }
}

export class GraphCycleError extends WorkGraphError {
  readonly cyclePath: string[];

  constructor(cyclePath: string[]) {
    super(
      'GRAPH_CYCLE_DETECTED',
      `Work graph contains a cycle or recursion: ${cyclePath.join(' -> ')}`,
    );
    this.name = 'GraphCycleError';
    this.cyclePath = cyclePath;
  }
}

export class GraphLimitError extends WorkGraphError {
  constructor(message: string) {
    super('GRAPH_LIMIT_EXCEEDED', message);
    this.name = 'GraphLimitError';
  }
}

export class SingleActiveSlotError extends WorkGraphError {
  readonly activeNodeId: string;

  constructor(activeNodeId: string, requestedNodeId: string) {
    super(
      'SINGLE_ACTIVE_SLOT_OCCUPIED',
      `S1 single-active slot is already occupied by node "${activeNodeId}"; cannot dispatch "${requestedNodeId}"`,
    );
    this.name = 'SingleActiveSlotError';
    this.activeNodeId = activeNodeId;
  }
}

export class GraphNodeNotFoundError extends WorkGraphError {
  readonly nodeId: string;

  constructor(nodeId: string) {
    super('GRAPH_NODE_NOT_FOUND', `Work graph node not found: "${nodeId}"`);
    this.name = 'GraphNodeNotFoundError';
    this.nodeId = nodeId;
  }
}

export class GraphInvalidTransitionError extends WorkGraphError {
  constructor(message: string) {
    super('GRAPH_INVALID_TRANSITION', message);
    this.name = 'GraphInvalidTransitionError';
  }
}

export interface NodeRuntimeMetadata {
  authorActorId?: string;
  authorBotId?: string;
  deliverableDigest?: string;
  sanitizedSummary?: string;
  humanApprovalReason?: string;
  approvedByActorId?: string;
  approvedAt?: string;
  blockedReason?: string;
  pendingReconcile?: boolean;
}

export interface ManagedWorkGraph {
  graph: WorkGraph;
  pausedBeforeHumanApproval: boolean;
  tightenedPlanOnly: boolean;
  controlEpoch: number;
  policyEpoch: number;
  nodeMeta: Record<string, NodeRuntimeMetadata>;
  lastDispatch?: {
    nodeId: string;
    executionId: string;
    planRev: number;
    dependsOnNodeIds: string[];
  };
  updatedAt: string;
}

export interface CreateWorkGraphInput {
  workItemId: string;
  tenantId: string;
  projectId: string;
  nodes: WorkNode[];
  totalBudgetCapCents: number;
  maxActiveSlots?: number;
  allowRecursion?: boolean;
  policyEpoch?: number;
  controlEpoch?: number;
  nodeMeta?: Record<string, NodeRuntimeMetadata>;
  now?: string;
}

export interface RetryBranchesResult {
  managed: ManagedWorkGraph;
  retriedNodeIds: string[];
  preservedCompletedNodeIds: string[];
  resetDependentNodeIds: string[];
}

export interface PartialUnfreezeResult {
  managed: ManagedWorkGraph;
  blockedNodeId: string;
  blockedStatus: 'pending_remote_unknown' | 'manual_closed';
  frozenDependentNodeIds: string[];
  unfrozenIndependentNodeIds: string[];
  closureBlockedByPendingNode: boolean;
}

export interface BlindReviewIsolatedContext {
  reviewNodeId: string;
  upstreamNodeIds: string[];
  sanitizedInputs: Array<{
    nodeId: string;
    kind: WorkNode['kind'];
    title: string;
    deliverableDigest: string | null;
    sanitizedSummary: string | null;
  }>;
  authorIdentityStripped: true;
  upstreamChatHistoryExcluded: true;
}

/**
 * Deterministic lexicographic lock ordering (prevents deadlock across multi-node locks).
 */
export function computeLockOrder(nodes: ReadonlyArray<Pick<WorkNode, 'nodeId'>>): string[] {
  return [...nodes.map((n) => n.nodeId)].sort((a, b) => a.localeCompare(b));
}

/**
 * Validates S1 invariants (1..8 nodes, no recursion, single active slot, no duplicate IDs,
 * valid dependency refs, strict acyclicity) and throws typed errors.
 */
export function assertValidS1WorkGraph(
  input: {
    nodes: WorkNode[];
    maxActiveSlots?: number;
    allowRecursion?: boolean;
  },
): void {
  if (input.allowRecursion === true) {
    throw new GraphLimitError('S1 work graph forbids recursion (allowRecursion must be false)');
  }
  if (input.maxActiveSlots !== undefined && input.maxActiveSlots !== S1_MAX_ACTIVE_SLOTS) {
    throw new GraphLimitError(
      `S1 work graph enforces maxActiveSlots=${S1_MAX_ACTIVE_SLOTS}, got ${input.maxActiveSlots}`,
    );
  }
  if (input.nodes.length === 0) {
    throw new GraphLimitError('S1 work graph requires at least 1 execution node');
  }
  if (input.nodes.length > S1_MAX_WORK_NODES) {
    throw new GraphLimitError(
      `S1 work graph allows at most ${S1_MAX_WORK_NODES} execution nodes, got ${input.nodes.length}`,
    );
  }

  const nodeMap = new Map<string, WorkNode>();
  for (const node of input.nodes) {
    WorkNodeSchema.parse(node);
    if (nodeMap.has(node.nodeId)) {
      throw new WorkGraphError('DUPLICATE_NODE_ID', `Duplicate nodeId: "${node.nodeId}"`);
    }
    nodeMap.set(node.nodeId, node);
  }

  for (const node of input.nodes) {
    for (const dep of node.dependsOnNodeIds) {
      if (dep === node.nodeId) {
        throw new GraphCycleError([node.nodeId, dep]);
      }
      if (!nodeMap.has(dep)) {
        throw new WorkGraphError(
          'UNKNOWN_DEPENDENCY',
          `Node "${node.nodeId}" depends on unknown node "${dep}"`,
        );
      }
    }
  }

  // Deterministic DFS cycle detection (lexicographic traversal order)
  const sortedIds = computeLockOrder(input.nodes);
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const dfs = (nodeId: string): void => {
    state.set(nodeId, 'visiting');
    stack.push(nodeId);
    const node = nodeMap.get(nodeId)!;
    const deps = [...node.dependsOnNodeIds].sort((a, b) => a.localeCompare(b));
    for (const dep of deps) {
      const depState = state.get(dep);
      if (depState === 'visiting') {
        const cycleStart = stack.indexOf(dep);
        throw new GraphCycleError([...stack.slice(cycleStart), dep]);
      }
      if (!depState) {
        dfs(dep);
      }
    }
    stack.pop();
    state.set(nodeId, 'visited');
  };

  for (const id of sortedIds) {
    if (!state.has(id)) {
      dfs(id);
    }
  }

  // Enforce S1 single-active slot invariant
  const runningNodes = input.nodes.filter((n) => n.status === 'running');
  if (runningNodes.length > S1_MAX_ACTIVE_SLOTS) {
    throw new SingleActiveSlotError(
      runningNodes[0]!.nodeId,
      runningNodes[1]!.nodeId,
    );
  }
}

/**
 * Deterministic Kahn topological ordering with lexicographic nodeId tie-breaking.
 * Dependencies always appear before dependents.
 */
export function computeTopologicalOrder(graph: Pick<WorkGraph, 'nodes'>): string[] {
  assertValidS1WorkGraph({ nodes: graph.nodes });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const node of graph.nodes) {
    inDegree.set(node.nodeId, node.dependsOnNodeIds.length);
    dependents.set(node.nodeId, []);
  }

  for (const node of graph.nodes) {
    for (const dep of node.dependsOnNodeIds) {
      dependents.get(dep)!.push(node.nodeId);
    }
  }

  const ready: string[] = [];
  for (const [nodeId, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(nodeId);
    }
  }
  ready.sort((a, b) => a.localeCompare(b));

  const order: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    order.push(current);
    const children = [...(dependents.get(current) ?? [])].sort((a, b) =>
      a.localeCompare(b),
    );
    for (const child of children) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        ready.push(child);
        ready.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  if (order.length !== graph.nodes.length) {
    throw new GraphCycleError(
      graph.nodes
        .filter((n) => !order.includes(n.nodeId))
        .map((n) => n.nodeId),
    );
  }

  return order;
}

export function createManagedWorkGraph(input: CreateWorkGraphInput): ManagedWorkGraph {
  assertValidS1WorkGraph({
    nodes: input.nodes,
    maxActiveSlots: input.maxActiveSlots,
    allowRecursion: input.allowRecursion,
  });

  const graph = WorkGraphSchema.parse({
    workItemId: input.workItemId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    workRev: 1,
    planRev: 1,
    graphRev: 1,
    maxActiveSlots: S1_MAX_ACTIVE_SLOTS,
    allowRecursion: false,
    nodes: input.nodes.map((n) => ({ ...n, dependsOnNodeIds: [...n.dependsOnNodeIds] })),
    totalBudgetCapCents: input.totalBudgetCapCents,
  });

  return {
    graph,
    pausedBeforeHumanApproval: graph.nodes.some((n) => n.status === 'waiting_human'),
    tightenedPlanOnly: false,
    policyEpoch: input.policyEpoch ?? 1,
    controlEpoch: input.controlEpoch ?? 1,
    nodeMeta: structuredClone(input.nodeMeta ?? {}),
    updatedAt: input.now ?? new Date().toISOString(),
  };
}

function cloneManaged(managed: ManagedWorkGraph, now?: string): ManagedWorkGraph {
  return {
    ...managed,
    graph: {
      ...managed.graph,
      nodes: managed.graph.nodes.map((n) => ({
        ...n,
        dependsOnNodeIds: [...n.dependsOnNodeIds],
      })),
    },
    nodeMeta: structuredClone(managed.nodeMeta),
    ...(managed.lastDispatch && { lastDispatch: structuredClone(managed.lastDispatch) }),
    updatedAt: now ?? new Date().toISOString(),
  };
}

function getNodeOrThrow(graph: WorkGraph, nodeId: string): WorkNode {
  const node = graph.nodes.find((n) => n.nodeId === nodeId);
  if (!node) {
    throw new GraphNodeNotFoundError(nodeId);
  }
  return node;
}

export function isPendingNode(node: WorkNode): boolean {
  return node.status === 'not_dispatched' || node.status === 'queued' || node.status === 'waiting_dependency';
}

export function getActiveExecutionNodes(graph: WorkGraph): WorkNode[] {
  return graph.nodes.filter((n) => n.status === 'running');
}

export function areDependenciesCompleted(graph: WorkGraph, node: WorkNode): boolean {
  const byId = new Map(graph.nodes.map((n) => [n.nodeId, n]));
  return node.dependsOnNodeIds.every((depId) => byId.get(depId)?.status === 'completed');
}

export function isWorkNodeSchedulable(graph: WorkGraph, node: WorkNode): boolean {
  return isPendingNode(node) && areDependenciesCompleted(graph, node);
}

/**
 * Selects the next deterministic schedulable node obeying S1 single-active slot,
 * topological order, and human-approval / tighten-only pauses.
 */
export function getNextSchedulableNode(managed: ManagedWorkGraph): WorkNode | null {
  if (managed.tightenedPlanOnly || managed.pausedBeforeHumanApproval) {
    return null;
  }
  if (getActiveExecutionNodes(managed.graph).length >= S1_MAX_ACTIVE_SLOTS) {
    return null;
  }

  const topo = computeTopologicalOrder(managed.graph);
  const byId = new Map(managed.graph.nodes.map((n) => [n.nodeId, n]));

  for (const nodeId of topo) {
    const node = byId.get(nodeId)!;
    if (isWorkNodeSchedulable(managed.graph, node)) {
      return node;
    }
  }

  return null;
}

/**
 * Dispatches a node into the S1 single-active execution slot.
 */
export function dispatchWorkNode(
  managed: ManagedWorkGraph,
  nodeId: string,
  executionId: string,
  now?: string,
): ManagedWorkGraph {
  if (managed.tightenedPlanOnly) {
    throw new GraphInvalidTransitionError(
      'Work graph is tightened to plan-only mode; automatic dispatch is blocked',
    );
  }
  if (managed.pausedBeforeHumanApproval) {
    throw new GraphInvalidTransitionError(
      'Work graph is paused awaiting human approval before dispatch',
    );
  }

  const active = getActiveExecutionNodes(managed.graph);
  if (active.length >= S1_MAX_ACTIVE_SLOTS) {
    throw new SingleActiveSlotError(active[0]!.nodeId, nodeId);
  }

  const next = cloneManaged(managed, now);
  const node = getNodeOrThrow(next.graph, nodeId);

  if (node.status === 'completed') {
    throw new GraphInvalidTransitionError(
      `Cannot re-dispatch already completed node "${nodeId}"`,
    );
  }
  if (!isPendingNode(node)) {
    throw new GraphInvalidTransitionError(
      `Cannot dispatch node "${nodeId}" in status "${node.status}"`,
    );
  }
  if (!areDependenciesCompleted(next.graph, node)) {
    throw new GraphInvalidTransitionError(
      `Cannot dispatch node "${nodeId}": upstream dependencies are not all completed`,
    );
  }

  node.status = 'running';
  node.executionId = executionId;
  next.lastDispatch = {
    nodeId,
    executionId,
    planRev: next.graph.planRev,
    dependsOnNodeIds: [...node.dependsOnNodeIds],
  };
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

function markWorkNodeCompleted(graph: WorkGraph, node: WorkNode): void {
  if (!areDependenciesCompleted(graph, node)) {
    throw new GraphInvalidTransitionError(
      `Cannot complete node "${node.nodeId}": upstream dependencies are not all completed`,
    );
  }
  node.status = 'completed';
}

function hasSupersededRunningExecution(managed: ManagedWorkGraph, node: WorkNode): boolean {
  const dispatch = managed.lastDispatch;
  if (
    node.status !== 'running' ||
    !dispatch ||
    dispatch.nodeId !== node.nodeId ||
    dispatch.executionId !== node.executionId ||
    dispatch.planRev >= managed.graph.planRev
  ) {
    return false;
  }

  return (
    dispatch.dependsOnNodeIds.every((id) => node.dependsOnNodeIds.includes(id)) &&
    node.dependsOnNodeIds.some((id) => !dispatch.dependsOnNodeIds.includes(id)) &&
    areDependenciesCompleted(managed.graph, { ...node, dependsOnNodeIds: dispatch.dependsOnNodeIds })
  );
}

export function completeWorkNode(
  managed: ManagedWorkGraph,
  nodeId: string,
  meta?: { deliverableDigest?: string; sanitizedSummary?: string },
  now?: string,
): ManagedWorkGraph {
  const next = cloneManaged(managed, now);
  const node = getNodeOrThrow(next.graph, nodeId);
  if (node.status !== 'running' && node.status !== 'waiting_human') {
    throw new GraphInvalidTransitionError(
      `Cannot complete node "${nodeId}" from status "${node.status}"`,
    );
  }

  if (hasSupersededRunningExecution(next, node)) {
    // Release the single active slot after a prerequisite was inserted mid-flight.
    // The old receipt cannot satisfy the current plan or publish its deliverable.
    node.status = 'waiting_dependency';
    node.executionId = null;
  } else {
    markWorkNodeCompleted(next.graph, node);
    if (meta) {
      next.nodeMeta[nodeId] = {
        ...next.nodeMeta[nodeId],
        ...meta,
      };
    }
  }
  if (next.lastDispatch?.nodeId === nodeId) {
    delete next.lastDispatch;
  }
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

export function failWorkNode(
  managed: ManagedWorkGraph,
  nodeId: string,
  reason?: string,
  now?: string,
): ManagedWorkGraph {
  const current = getNodeOrThrow(managed.graph, nodeId);
  if (current.status === 'failed') return managed;
  if (current.status !== 'running') {
    throw new GraphInvalidTransitionError(
      `Cannot fail node "${nodeId}" from status "${current.status}"`,
    );
  }

  const next = cloneManaged(managed, now);
  const node = getNodeOrThrow(next.graph, nodeId);
  node.status = 'failed';
  if (next.lastDispatch?.nodeId === nodeId) delete next.lastDispatch;
  const dependents = getTransitiveDependentIds(next.graph, nodeId);
  for (const downstream of next.graph.nodes) {
    if (dependents.has(downstream.nodeId) && isPendingNode(downstream)) {
      downstream.status = 'waiting_dependency';
    }
  }
  next.nodeMeta[nodeId] = {
    ...next.nodeMeta[nodeId],
    blockedReason: reason ?? 'execution_failed',
  };
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

/**
 * Pauses the graph before a human approval gate node.
 */
export function pauseBeforeHumanApproval(
  managed: ManagedWorkGraph,
  nodeId: string,
  reason: string,
  now?: string,
): ManagedWorkGraph {
  const next = cloneManaged(managed, now);
  const node = getNodeOrThrow(next.graph, nodeId);
  if (node.status === 'completed') {
    throw new GraphInvalidTransitionError(
      `Node "${nodeId}" is already completed and cannot be paused for human approval`,
    );
  }

  node.status = 'waiting_human';
  next.pausedBeforeHumanApproval = true;
  next.nodeMeta[nodeId] = {
    ...next.nodeMeta[nodeId],
    humanApprovalReason: reason,
  };
  next.graph.graphRev += 1;
  next.graph.workRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

/**
 * Approves a waiting_human gate and unpauses the work graph for S1 scheduling.
 */
export function approveHumanGate(
  managed: ManagedWorkGraph,
  nodeId: string,
  approverActorId: string,
  mode: 'queue_for_execution' | 'mark_completed' = 'queue_for_execution',
  now?: string,
): ManagedWorkGraph {
  const timestamp = now ?? new Date().toISOString();
  const next = cloneManaged(managed, timestamp);
  const node = getNodeOrThrow(next.graph, nodeId);
  if (node.status !== 'waiting_human') {
    throw new GraphInvalidTransitionError(
      `Node "${nodeId}" is not waiting_human (current status: "${node.status}")`,
    );
  }

  if (mode === 'mark_completed') {
    markWorkNodeCompleted(next.graph, node);
  } else {
    node.status = 'queued';
  }
  next.nodeMeta[nodeId] = {
    ...next.nodeMeta[nodeId],
    approvedByActorId: approverActorId,
    approvedAt: timestamp,
  };
  next.pausedBeforeHumanApproval = next.graph.nodes.some(
    (n) => n.status === 'waiting_human',
  );
  next.graph.graphRev += 1;
  next.graph.workRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

/**
 * Tighten-only revocation / stop-to-plan-only: immediately halts running work and
 * bumps workRev + controlEpoch so no further nodes auto-dispatch.
 */
export function tightenWorkGraphToPlanOnly(
  managed: ManagedWorkGraph,
  reason: string,
  now?: string,
): ManagedWorkGraph {
  const next = cloneManaged(managed, now);
  next.tightenedPlanOnly = true;
  next.controlEpoch += 1;

  for (const node of next.graph.nodes) {
    if (node.status === 'running') {
      node.status = 'waiting_human';
      next.nodeMeta[node.nodeId] = {
        ...next.nodeMeta[node.nodeId],
        blockedReason: reason,
      };
    }
  }

  next.graph.workRev += 1;
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);
  return next;
}

/**
 * Computes transitive dependents of a given nodeId.
 */
export function getTransitiveDependentIds(graph: WorkGraph, rootNodeId: string): Set<string> {
  getNodeOrThrow(graph, rootNodeId);
  const reverseAdj = new Map<string, string[]>();
  for (const node of graph.nodes) {
    reverseAdj.set(node.nodeId, []);
  }
  for (const node of graph.nodes) {
    for (const dep of node.dependsOnNodeIds) {
      reverseAdj.get(dep)?.push(node.nodeId);
    }
  }

  const dependents = new Set<string>();
  const queue = [...(reverseAdj.get(rootNodeId) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (dependents.has(current)) continue;
    dependents.add(current);
    for (const child of reverseAdj.get(current) ?? []) {
      if (!dependents.has(child)) {
        queue.push(child);
      }
    }
  }
  return dependents;
}

/**
 * Partial failure retry: retries ONLY failed/missing/invalidated branches and NEVER
 * re-runs already completed branches. Bumps planRev and graphRev.
 */
export function retryFailedBranches(
  managed: ManagedWorkGraph,
  targetNodeIds?: string[],
  now?: string,
): RetryBranchesResult {
  const next = cloneManaged(managed, now);
  const byId = new Map(next.graph.nodes.map((n) => [n.nodeId, n]));

  const preservedCompletedNodeIds = next.graph.nodes
    .filter((n) => n.status === 'completed')
    .map((n) => n.nodeId)
    .sort((a, b) => a.localeCompare(b));

  const candidates =
    targetNodeIds && targetNodeIds.length > 0
      ? [...new Set(targetNodeIds)]
      : next.graph.nodes
          .filter(
            (n) =>
              n.status === 'failed' ||
              n.status === 'invalidated' ||
              n.status === 'not_dispatched',
          )
          .map((n) => n.nodeId);

  const retriedNodeIds: string[] = [];
  for (const nodeId of candidates) {
    const node = byId.get(nodeId);
    if (!node) {
      throw new GraphNodeNotFoundError(nodeId);
    }
    if (node.status === 'completed') {
      throw new GraphInvalidTransitionError(
        `Refusing to retry already completed branch "${nodeId}"`,
      );
    }
    if (!isPendingNode(node) && node.status !== 'failed' && node.status !== 'invalidated') {
      throw new GraphInvalidTransitionError(
        `Cannot retry branch "${nodeId}" while in "${node.status}"`,
      );
    }
    node.status = 'queued';
    node.executionId = null;
    retriedNodeIds.push(nodeId);
  }

  // Ensure downstream dependents of retried nodes (that are NOT completed) wait on them
  const resetDependentSet = new Set<string>();
  for (const retriedId of retriedNodeIds) {
    for (const depId of getTransitiveDependentIds(next.graph, retriedId)) {
      if (retriedNodeIds.includes(depId)) continue;
      const depNode = byId.get(depId)!;
      if (isPendingNode(depNode)) {
        depNode.status = 'waiting_dependency';
        depNode.executionId = null;
        resetDependentSet.add(depId);
      }
    }
  }

  next.graph.planRev += 1;
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);

  return {
    managed: next,
    retriedNodeIds: retriedNodeIds.sort((a, b) => a.localeCompare(b)),
    preservedCompletedNodeIds,
    resetDependentNodeIds: [...resetDependentSet].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Blind review node isolation: returns ONLY sanitized upstream deliverables and digests,
 * strictly excluding author identity and upstream conversation history.
 */
export function buildBlindReviewContext(
  managed: ManagedWorkGraph,
  reviewNodeId: string,
): BlindReviewIsolatedContext {
  const reviewNode = getNodeOrThrow(managed.graph, reviewNodeId);
  if (reviewNode.kind !== 'blind_review') {
    throw new GraphInvalidTransitionError(
      `Node "${reviewNodeId}" is "${reviewNode.kind}", expected "blind_review"`,
    );
  }

  const byId = new Map(managed.graph.nodes.map((n) => [n.nodeId, n]));
  const upstreamNodeIds = [...reviewNode.dependsOnNodeIds].sort((a, b) =>
    a.localeCompare(b),
  );

  for (const depId of upstreamNodeIds) {
    const dep = byId.get(depId);
    if (!dep || dep.status !== 'completed') {
      throw new GraphInvalidTransitionError(
        `Blind review node "${reviewNodeId}" requires completed upstream node "${depId}"`,
      );
    }
  }

  return {
    reviewNodeId,
    upstreamNodeIds,
    sanitizedInputs: upstreamNodeIds.map((depId) => {
      const dep = byId.get(depId)!;
      const meta = managed.nodeMeta[depId];
      return {
        nodeId: dep.nodeId,
        kind: dep.kind,
        title: dep.title,
        deliverableDigest: meta?.deliverableDigest ?? null,
        sanitizedSummary: meta?.sanitizedSummary ?? null,
      };
    }),
    authorIdentityStripped: true,
    upstreamChatHistoryExcluded: true,
  };
}

/**
 * C02 Independent Branch Partial Unfreeze:
 * When a sibling branch enters `pending_reconcile` (`pending_remote_unknown`) or
 * `manual_closed`, dependent downstream nodes remain frozen (`waiting_dependency`),
 * while completely independent sibling branches (zero transitive dependency on the
 * blocked branch) are unfrozen into `queued` so S1 single-active work can proceed.
 */
export function unfreezeIndependentBranches(
  managed: ManagedWorkGraph,
  blockedNodeId: string,
  blockedMode: 'pending_reconcile' | 'pending_remote_unknown' | 'manual_closed',
  now?: string,
): PartialUnfreezeResult {
  const next = cloneManaged(managed, now);
  const blockedNode = getNodeOrThrow(next.graph, blockedNodeId);

  const normalizedStatus: 'pending_remote_unknown' | 'manual_closed' =
    blockedMode === 'manual_closed' ? 'manual_closed' : 'pending_remote_unknown';

  blockedNode.status = normalizedStatus;
  next.nodeMeta[blockedNodeId] = {
    ...next.nodeMeta[blockedNodeId],
    pendingReconcile: blockedMode === 'pending_reconcile' || blockedMode === 'pending_remote_unknown',
    blockedReason:
      blockedMode === 'manual_closed'
        ? 'manual_closed_pending_billing_reconciliation'
        : 'pending_reconcile_remote_unknown',
  };

  const dependentIds = getTransitiveDependentIds(next.graph, blockedNodeId);
  const frozenDependentNodeIds: string[] = [];
  const unfrozenIndependentNodeIds: string[] = [];

  for (const node of next.graph.nodes) {
    if (node.nodeId === blockedNodeId) continue;

    if (dependentIds.has(node.nodeId)) {
      if (node.status !== 'completed' && node.status !== 'manual_closed') {
        node.status = 'waiting_dependency';
        frozenDependentNodeIds.push(node.nodeId);
      }
      continue;
    }

    // Independent sibling branch: eligible for partial unfreeze if currently blocked/unstarted
    if (
      (node.status === 'waiting_dependency' || node.status === 'not_dispatched') &&
      areDependenciesCompleted(next.graph, node)
    ) {
      node.status = 'queued';
      unfrozenIndependentNodeIds.push(node.nodeId);
    } else if (node.status === 'queued' && areDependenciesCompleted(next.graph, node)) {
      unfrozenIndependentNodeIds.push(node.nodeId);
    }
  }

  next.graph.planRev += 1;
  next.graph.graphRev += 1;
  next.graph = WorkGraphSchema.parse(next.graph);

  return {
    managed: next,
    blockedNodeId,
    blockedStatus: normalizedStatus,
    frozenDependentNodeIds: frozenDependentNodeIds.sort((a, b) => a.localeCompare(b)),
    unfrozenIndependentNodeIds: unfrozenIndependentNodeIds.sort((a, b) => a.localeCompare(b)),
    closureBlockedByPendingNode: blockedNode.requiredForClosure,
  };
}
