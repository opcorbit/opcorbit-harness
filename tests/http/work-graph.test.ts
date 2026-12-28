import { describe, expect, it } from 'vitest';
import type { WorkNode } from '@contracts/commands';
import {
  GraphCycleError,
  GraphInvalidTransitionError,
  GraphLimitError,
  S1_MAX_WORK_NODES,
  SingleActiveSlotError,
  approveHumanGate,
  buildBlindReviewContext,
  completeWorkNode,
  computeLockOrder,
  computeTopologicalOrder,
  createManagedWorkGraph,
  dispatchWorkNode,
  failWorkNode,
  getNextSchedulableNode,
  pauseBeforeHumanApproval,
  retryFailedBranches,
  tightenWorkGraphToPlanOnly,
  unfreezeIndependentBranches,
} from '@/orchestration';

function makeNode(
  nodeId: string,
  overrides: Partial<WorkNode> = {},
): WorkNode {
  return {
    nodeId,
    kind: 'branch_execution',
    title: `Node ${nodeId}`,
    dependsOnNodeIds: [],
    requiredForClosure: true,
    budgetCapCents: 100,
    status: 'queued',
    executionId: null,
    ...overrides,
  };
}

describe('Role O — S1 Single-Active Work Graph', () => {
  it('enforces max 8 execution nodes and forbids recursion or multi-slot', () => {
    const eightNodes = Array.from({ length: S1_MAX_WORK_NODES }, (_, i) =>
      makeNode(`node_${i + 1}`),
    );
    const valid = createManagedWorkGraph({
      workItemId: 'wi_valid_8',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      nodes: eightNodes,
      totalBudgetCapCents: 1000,
    });
    expect(valid.graph.nodes).toHaveLength(8);
    expect(valid.graph.maxActiveSlots).toBe(1);
    expect(valid.graph.allowRecursion).toBe(false);

    const nineNodes = [...eightNodes, makeNode('node_9')];
    expect(() =>
      createManagedWorkGraph({
        workItemId: 'wi_too_many',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        nodes: nineNodes,
        totalBudgetCapCents: 1000,
      }),
    ).toThrow(GraphLimitError);

    expect(() =>
      createManagedWorkGraph({
        workItemId: 'wi_recursive',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        nodes: [makeNode('node_1')],
        totalBudgetCapCents: 100,
        allowRecursion: true,
      }),
    ).toThrow(GraphLimitError);

    expect(() =>
      createManagedWorkGraph({
        workItemId: 'wi_dual_slot',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        nodes: [makeNode('node_1')],
        totalBudgetCapCents: 100,
        maxActiveSlots: 2,
      }),
    ).toThrow(GraphLimitError);
  });

  it('rejects self-loops and multi-node cycles with GraphCycleError', () => {
    expect(() =>
      createManagedWorkGraph({
        workItemId: 'wi_self_loop',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        nodes: [makeNode('node_a', { dependsOnNodeIds: ['node_a'] })],
        totalBudgetCapCents: 100,
      }),
    ).toThrow(GraphCycleError);

    expect(() =>
      createManagedWorkGraph({
        workItemId: 'wi_cycle_3',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        nodes: [
          makeNode('node_a', { dependsOnNodeIds: ['node_c'] }),
          makeNode('node_b', { dependsOnNodeIds: ['node_a'] }),
          makeNode('node_c', { dependsOnNodeIds: ['node_b'] }),
        ],
        totalBudgetCapCents: 300,
      }),
    ).toThrow(GraphCycleError);
  });

  it('produces deterministic topological order and lexicographic lock order', () => {
    const managed = createManagedWorkGraph({
      workItemId: 'wi_order_01',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      nodes: [
        makeNode('n_merge', {
          kind: 'merge_synthesis',
          dependsOnNodeIds: ['n_branch_b', 'n_branch_a'],
        }),
        makeNode('n_branch_b', { dependsOnNodeIds: ['n_root'] }),
        makeNode('n_branch_a', { dependsOnNodeIds: ['n_root'] }),
        makeNode('n_root', { kind: 'plan_split' }),
      ],
      totalBudgetCapCents: 500,
    });

    expect(computeTopologicalOrder(managed.graph)).toEqual([
      'n_root',
      'n_branch_a',
      'n_branch_b',
      'n_merge',
    ]);
    expect(computeLockOrder(managed.graph.nodes)).toEqual([
      'n_branch_a',
      'n_branch_b',
      'n_merge',
      'n_root',
    ]);
  });

  it('enforces S1 single-active slot and pause-before-human-approval', () => {
    let managed = createManagedWorkGraph({
      workItemId: 'wi_single_active',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      nodes: [
        makeNode('n1_root', { status: 'completed', executionId: 'exec_0001' }),
        makeNode('n2_branch_a', { dependsOnNodeIds: ['n1_root'] }),
        makeNode('n3_branch_b', { dependsOnNodeIds: ['n1_root'] }),
      ],
      totalBudgetCapCents: 500,
    });

    expect(getNextSchedulableNode(managed)?.nodeId).toBe('n2_branch_a');
    managed = dispatchWorkNode(managed, 'n2_branch_a', 'exec_0002');
    expect(getNextSchedulableNode(managed)).toBeNull();

    // Attempting to dispatch second active node must throw SingleActiveSlotError
    expect(() => dispatchWorkNode(managed, 'n3_branch_b', 'exec_0003')).toThrow(
      SingleActiveSlotError,
    );

    managed = completeWorkNode(managed, 'n2_branch_a');
    managed = pauseBeforeHumanApproval(
      managed,
      'n3_branch_b',
      '需人工复核关键字段',
    );
    expect(managed.pausedBeforeHumanApproval).toBe(true);
    expect(getNextSchedulableNode(managed)).toBeNull();

    managed = approveHumanGate(managed, 'n3_branch_b', 'approver_a');
    expect(managed.pausedBeforeHumanApproval).toBe(false);
    expect(getNextSchedulableNode(managed)?.nodeId).toBe('n3_branch_b');
  });

  it('retries ONLY failed/missing branches and never re-runs completed branches', () => {
    let managed = createManagedWorkGraph({
      workItemId: 'wi_partial_retry',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      nodes: [
        makeNode('n1_plan', { status: 'completed', executionId: 'exec_001' }),
        makeNode('n2_passed', {
          dependsOnNodeIds: ['n1_plan'],
          status: 'completed',
          executionId: 'exec_002',
        }),
        makeNode('n3_failed', {
          dependsOnNodeIds: ['n1_plan'],
          status: 'running',
          executionId: 'exec_003',
        }),
        makeNode('n4_merge', {
          kind: 'merge_synthesis',
          dependsOnNodeIds: ['n2_passed', 'n3_failed'],
          status: 'waiting_dependency',
        }),
      ],
      totalBudgetCapCents: 1000,
    });

    managed = failWorkNode(managed, 'n3_failed', 'provider_timeout');
    const planRevBefore = managed.graph.planRev;

    // Explicitly refusing to retry already completed branch
    expect(() => retryFailedBranches(managed, ['n2_passed'])).toThrow(
      GraphInvalidTransitionError,
    );

    const retry = retryFailedBranches(managed);
    expect(retry.retriedNodeIds).toEqual(['n3_failed']);
    expect(retry.preservedCompletedNodeIds).toEqual(['n1_plan', 'n2_passed']);
    expect(retry.resetDependentNodeIds).toEqual(['n4_merge']);
    expect(retry.managed.graph.planRev).toBe(planRevBefore + 1);
    expect(
      retry.managed.graph.nodes.find((n) => n.nodeId === 'n2_passed')?.status,
    ).toBe('completed');
    expect(
      retry.managed.graph.nodes.find((n) => n.nodeId === 'n3_failed')?.status,
    ).toBe('queued');
  });

  it('isolates blind review node context and supports C02 partial unfreeze on manual_closed', () => {
    let managed = createManagedWorkGraph({
      workItemId: 'wi_blind_and_c02',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      nodes: [
        makeNode('n1_root', { status: 'completed', executionId: 'exec_001' }),
        makeNode('n2_stuck_remote', {
          dependsOnNodeIds: ['n1_root'],
          status: 'running',
          executionId: 'exec_002',
        }),
        makeNode('n3_downstream_of_stuck', {
          dependsOnNodeIds: ['n2_stuck_remote'],
          status: 'waiting_dependency',
        }),
        makeNode('n4_independent_branch', {
          dependsOnNodeIds: ['n1_root'],
          status: 'waiting_dependency',
        }),
        makeNode('n5_blind_review', {
          kind: 'blind_review',
          dependsOnNodeIds: ['n4_independent_branch'],
          status: 'waiting_dependency',
        }),
      ],
      totalBudgetCapCents: 1500,
      nodeMeta: {
        n4_independent_branch: {
          authorActorId: 'approver_a',
          authorBotId: 'bot_01',
        },
      },
    });

    // Sibling enters C02 manual_closed -> independent branch n4 unfreezes, dependent n3 stays frozen
    const unfreeze = unfreezeIndependentBranches(
      managed,
      'n2_stuck_remote',
      'manual_closed',
    );
    expect(unfreeze.blockedStatus).toBe('manual_closed');
    expect(unfreeze.frozenDependentNodeIds).toEqual(['n3_downstream_of_stuck']);
    expect(unfreeze.unfrozenIndependentNodeIds).toEqual(['n4_independent_branch']);
    expect(unfreeze.closureBlockedByPendingNode).toBe(true);

    managed = dispatchWorkNode(unfreeze.managed, 'n4_independent_branch', 'exec_004');
    managed = completeWorkNode(managed, 'n4_independent_branch', {
      deliverableDigest: 'a'.repeat(64),
      sanitizedSummary: '脱敏摘要已完成',
    });

    const blindCtx = buildBlindReviewContext(managed, 'n5_blind_review');
    expect(blindCtx.authorIdentityStripped).toBe(true);
    expect(blindCtx.upstreamChatHistoryExcluded).toBe(true);
    expect(blindCtx.sanitizedInputs).toHaveLength(1);
    expect(blindCtx.sanitizedInputs[0]?.deliverableDigest).toBe('a'.repeat(64));
    expect(JSON.stringify(blindCtx)).not.toContain('approver_a');
    expect(JSON.stringify(blindCtx)).not.toContain('bot_01');

    // Tighten to plan-only blocks subsequent dispatch
    const tightened = tightenWorkGraphToPlanOnly(managed, 'user_stop_or_plan_only');
    expect(tightened.tightenedPlanOnly).toBe(true);
    expect(getNextSchedulableNode(tightened)).toBeNull();
  });
});
