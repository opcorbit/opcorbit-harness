import { describe, expect, it } from 'vitest';
import type { WorkNode } from '@contracts/commands';
import {
  GraphInvalidTransitionError,
  GraphNodeNotFoundError,
  approveHumanGate,
  completeWorkNode,
  createManagedWorkGraph,
  dispatchWorkNode,
  getNextSchedulableNode,
  pauseBeforeHumanApproval,
  type ManagedWorkGraph,
} from '@/orchestration/work-graph';

import {
  completeBranchWithVersionFence,
  createCollabS1Session,
  dispatchNextInS1,
  insertUrgentTaskS1,
} from '@/orchestration/collab-s1';

const createdAt = '2026-12-29T00:00:00.000Z';
const changedAt = '2026-12-29T00:05:00.000Z';
const approver = 'actor_synthetic_approver';
const gateId = 'node_decision';
const deliverable = { sanitizedSummary: 'Synthetic execution receipt' };

function node(
  nodeId: string,
  status: WorkNode['status'],
  overrides: Partial<WorkNode> = {},
): WorkNode {
  return {
    nodeId,
    status,
    title: nodeId,
    kind: 'branch_execution',
    requiredForClosure: true,
    budgetCapCents: 100,
    dependsOnNodeIds: [],
    executionId: status === 'running' ? 'exec_synthetic' : null,
    ...overrides,
  };
}

function graph(...nodes: WorkNode[]): ManagedWorkGraph {
  return createManagedWorkGraph({
    workItemId: 'work_r6m',
    tenantId: 'tenant_synthetic',
    projectId: 'project_synthetic',
    nodes,
    totalBudgetCapCents: 800,
    policyEpoch: 4,
    controlEpoch: 7,
    now: createdAt,
    nodeMeta: {
      [gateId]: { humanApprovalReason: 'Synthetic release decision' },
    },
  });
}

function expectDependencyRejection(
  input: ManagedWorkGraph,
  transition: () => ManagedWorkGraph,
): void {
  const before = structuredClone(input);
  expect(transition).toThrow(
    expect.objectContaining({
      code: 'GRAPH_INVALID_TRANSITION',
      message: expect.stringContaining('upstream dependencies are not all completed'),
    }),
  );
  expect(input).toEqual(before);
}

describe('R6M S1 completion prerequisites', () => {
  it('rejects mark_completed before an upstream execution finishes and accepts it afterward', () => {
    const downstream = node(gateId, 'queued', { dependsOnNodeIds: ['node_upstream'] });
    const waiting = pauseBeforeHumanApproval(
      graph(node('node_upstream', 'running'), downstream),
      gateId,
      'Synthetic release decision',
      createdAt,
    );

    expectDependencyRejection(waiting, () =>
      approveHumanGate(waiting, gateId, approver, 'mark_completed', changedAt),
    );

    const upstreamCompleted = completeWorkNode(waiting, 'node_upstream', undefined, changedAt);
    const approved = approveHumanGate(upstreamCompleted, gateId, approver, 'mark_completed', changedAt);
    expect(approved.graph.nodes.find(({ nodeId }) => nodeId === gateId)?.status).toBe('completed');
    expect(approved.nodeMeta[gateId]).toEqual({
      humanApprovalReason: 'Synthetic release decision',
      approvedByActorId: approver,
      approvedAt: changedAt,
    });
    expect(approved.graph).toMatchObject({ workRev: 3, planRev: 1, graphRev: 4 });
    expect(approved.pausedBeforeHumanApproval).toBe(false);
  });

  it('rejects direct completion of the same waiting node while its upstream is pending', () => {
    const input = graph(
      node('node_upstream', 'pending_remote_unknown'),
      node(gateId, 'waiting_human', { dependsOnNodeIds: ['node_upstream'] }),
      node('node_after_decision', 'queued', { dependsOnNodeIds: [gateId] }),
    );
    expectDependencyRejection(input, () => completeWorkNode(input, gateId, deliverable, changedAt));
    expect(getNextSchedulableNode(input)).toBeNull();
  });

  it('rejects a running receipt when the persisted input contains a stale prerequisite', () => {
    const input = graph(
      node('node_upstream', 'invalidated'),
      node(gateId, 'running', { dependsOnNodeIds: ['node_upstream'] }),
    );
    expectDependencyRejection(input, () => completeWorkNode(input, gateId, deliverable, changedAt));
  });

  it('keeps default approval queued until dependencies finish, then dispatches and completes normally', () => {
    const input = graph(
      node('node_upstream', 'queued'),
      node(gateId, 'waiting_human', { dependsOnNodeIds: ['node_upstream'] }),
    );
    const before = structuredClone(input);
    const queued = approveHumanGate(input, gateId, approver, undefined, changedAt);
    expect(queued.graph.nodes.find(({ nodeId }) => nodeId === gateId)?.status).toBe('queued');
    expect(queued.nodeMeta[gateId]).toMatchObject({
      approvedByActorId: approver,
      approvedAt: changedAt,
    });
    expect(queued.graph).toMatchObject({ workRev: 2, planRev: 1, graphRev: 2 });
    expect(queued.pausedBeforeHumanApproval).toBe(false);
    expect(getNextSchedulableNode(queued)?.nodeId).toBe('node_upstream');
    expect(() => dispatchWorkNode(queued, gateId, 'exec_decision', changedAt)).toThrow(
      GraphInvalidTransitionError,
    );
    expect(input).toEqual(before);

    const upstreamRunning = dispatchWorkNode(queued, 'node_upstream', 'exec_upstream', changedAt);
    const upstreamCompleted = completeWorkNode(upstreamRunning, 'node_upstream', undefined, changedAt);
    expect(getNextSchedulableNode(upstreamCompleted)?.nodeId).toBe(gateId);
    const running = dispatchWorkNode(upstreamCompleted, gateId, 'exec_decision', changedAt);
    const completed = completeWorkNode(running, gateId, deliverable, changedAt);
    expect(completed.graph.nodes.find(({ nodeId }) => nodeId === gateId)).toMatchObject({
      status: 'completed',
      executionId: 'exec_decision',
    });
    expect(completed.nodeMeta[gateId]).toMatchObject({
      approvedByActorId: approver,
      approvedAt: changedAt,
      ...deliverable,
    });
    expect(completed.graph).toMatchObject({ workRev: 2, planRev: 1, graphRev: 6 });
  });

  it('keeps root-node human approval legal and releases a successor when the last gate clears', () => {
    const input = graph(
      node(gateId, 'waiting_human'),
      node('node_second_gate', 'waiting_human'),
      node('node_successor', 'queued', { dependsOnNodeIds: [gateId, 'node_second_gate'] }),
    );
    const first = approveHumanGate(input, gateId, approver, 'mark_completed', changedAt);
    expect(first.pausedBeforeHumanApproval).toBe(true);
    expect(getNextSchedulableNode(first)).toBeNull();

    const second = approveHumanGate(first, 'node_second_gate', approver, 'mark_completed', changedAt);
    expect(second.pausedBeforeHumanApproval).toBe(false);
    expect(getNextSchedulableNode(second)?.nodeId).toBe('node_successor');
    expect(second.graph).toMatchObject({ workRev: 3, planRev: 1, graphRev: 3 });
  });

  it('releases a superseded in-flight receipt without completing the current branch', () => {
    const original = createCollabS1Session(graph(
      node('node_plan', 'completed'),
      node(gateId, 'queued', { dependsOnNodeIds: ['node_plan'] }),
      node('node_successor', 'queued', { dependsOnNodeIds: [gateId] }),
    ));
    const dispatched = dispatchNextInS1(original, {
      actorId: approver,
      executionId: 'exec_old_branch',
      now: createdAt,
    }).session;
    const replanned = insertUrgentTaskS1(dispatched, {
      actorId: approver,
      nodeId: 'node_urgent',
      title: 'Synthetic prerequisite for the current version',
      dependsOnNodeIds: ['node_plan'],
      blocksDownstreamNodeIds: [gateId],
      budgetCapCents: 100,
      reason: 'Require evidence the old execution had no access to',
      now: changedAt,
    }).session;
    const before = structuredClone(replanned);
    expect(replanned.branchResultTags[gateId]).toBe('in_flight_superseded');
    expect(() => completeBranchWithVersionFence(replanned, {
      nodeId: gateId,
      branchVersion: 2,
      ...deliverable,
      now: changedAt,
    })).toThrow('Stale receipt');

    const released = completeBranchWithVersionFence(replanned, {
      nodeId: gateId,
      branchVersion: 1,
      ...deliverable,
      now: changedAt,
    });
    expect(released.managed.graph.nodes.find(({ nodeId }) => nodeId === gateId)).toMatchObject({
      status: 'waiting_dependency',
      executionId: null,
    });
    expect(released.managed.nodeMeta[gateId]).toEqual(before.managed.nodeMeta[gateId]);
    expect(released.managed.graph).toMatchObject({ workRev: 2, planRev: 2, graphRev: 4 });
    expect(released.branchVersions).toEqual(before.branchVersions);
    expect(released.branchResultTags).toEqual(before.branchResultTags);
    expect(released.executionSideEffectsCount).toBe(1);
    expect(replanned).toEqual(before);
    expect(() => dispatchWorkNode(
      released.managed, 'node_successor', 'exec_successor', changedAt,
    )).toThrow(GraphInvalidTransitionError);

    const urgent = dispatchNextInS1(released, {
      actorId: approver,
      executionId: 'exec_urgent',
      now: changedAt,
    });
    expect(urgent.dispatchedNodeId).toBe('node_urgent');
    const ready = completeBranchWithVersionFence(urgent.session, {
      nodeId: 'node_urgent',
      branchVersion: 1,
      now: changedAt,
    });
    const current = dispatchNextInS1(ready, {
      actorId: approver,
      preferredNodeId: gateId,
      executionId: 'exec_current_branch',
      now: changedAt,
    });
    const completed = completeBranchWithVersionFence(current.session, {
      nodeId: gateId,
      branchVersion: 1,
      ...deliverable,
      now: changedAt,
    });
    expect(completed.managed.graph.nodes.find(({ nodeId }) => nodeId === gateId)).toMatchObject({
      status: 'completed',
      executionId: 'exec_current_branch',
    });
    expect(getNextSchedulableNode(completed.managed)?.nodeId).toBe('node_successor');
  });

  it('rejects a real dispatched receipt when the original prerequisite becomes invalidated', () => {
    const input = graph(
      node('node_upstream', 'completed'),
      node(gateId, 'queued', { dependsOnNodeIds: ['node_upstream'] }),
    );
    const dispatched = dispatchWorkNode(input, gateId, 'exec_real_dispatch', createdAt);
    // An unfit persisted upstream result can surface after a successful dispatch.
    const invalidated = structuredClone(dispatched);
    const upstream = invalidated.graph.nodes.find(({ nodeId }) => nodeId === 'node_upstream');
    if (!upstream) throw new Error('Synthetic upstream node missing');
    upstream.status = 'invalidated';
    invalidated.graph.planRev += 1;
    expectDependencyRejection(invalidated, () =>
      completeWorkNode(invalidated, gateId, deliverable, changedAt),
    );
  });

  it('preserves missing-node and disallowed-source errors', () => {
    const input = graph(node(gateId, 'queued'));
    const before = structuredClone(input);
    expect(() => approveHumanGate(input, 'node_missing', approver, 'mark_completed', changedAt)).toThrow(
      GraphNodeNotFoundError,
    );
    expect(() => completeWorkNode(input, 'node_missing', undefined, changedAt)).toThrow(
      GraphNodeNotFoundError,
    );
    expect(() => approveHumanGate(input, gateId, approver, 'mark_completed', changedAt)).toThrow(
      GraphInvalidTransitionError,
    );
    expect(() => completeWorkNode(input, gateId, undefined, changedAt)).toThrow(
      GraphInvalidTransitionError,
    );
    expect(input).toEqual(before);
  });

  it('matches an independent decision table for every distinct upstream state combination', () => {
    const operations = ['approve-complete', 'approve-queue', 'waiting-receipt', 'running-receipt'] as const;
    const planStates = [
      'completed', 'not_dispatched', 'queued', 'failed', 'invalidated', 'waiting_human', 'waiting_dependency',
    ] as const satisfies readonly WorkNode['status'][];
    const executionStates = [
      'completed', 'queued', 'waiting_dependency', 'failed', 'pending_remote_unknown', 'manual_closed', 'invalidated',
    ] as const satisfies readonly WorkNode['status'][];
    const evidenceStates = [
      'completed', 'not_dispatched', 'waiting_human', 'failed', 'pending_remote_unknown', 'manual_closed', 'invalidated',
    ] as const satisfies readonly WorkNode['status'][];

    const cases = new Set<string>();
    const examples: string[] = [];
    let mismatchCount = 0;
    for (const operation of operations) {
      for (const plan of planStates) {
        for (const execution of executionStates) {
          for (const evidence of evidenceStates) {
            const scenario = JSON.stringify({ operation, plan, execution, evidence });
            expect(cases.has(scenario), scenario).toBe(false);
            cases.add(scenario);

            const input = graph(
              node('node_plan', plan, { kind: 'plan_split' }),
              node('node_execution', execution),
              node('node_evidence', evidence, { kind: 'blind_review' }),
              node(gateId, operation === 'running-receipt' ? 'running' : 'waiting_human', {
                kind: 'merge_synthesis',
                dependsOnNodeIds: ['node_plan', 'node_execution', 'node_evidence'],
              }),
            );
            const before = structuredClone(input);
            const queueApproval = operation === 'approve-queue';
            const humanDecision = queueApproval || operation === 'approve-complete';
            const invoke = () =>
              humanDecision
                ? approveHumanGate(
                    input, gateId, approver, queueApproval ? 'queue_for_execution' : 'mark_completed', changedAt,
                  )
                : completeWorkNode(input, gateId, deliverable, changedAt);

            try {
              const ready = plan === 'completed' && execution === 'completed' && evidence === 'completed';
              if (!queueApproval && !ready) {
                expect(invoke).toThrow(GraphInvalidTransitionError);
              } else {
                const result = invoke();
                const expectedGateStatus = queueApproval ? 'queued' : 'completed';
                const expectedMetadata = humanDecision
                  ? { approvedByActorId: approver, approvedAt: changedAt }
                  : deliverable;
                expect(result).toEqual({
                  ...before,
                  graph: {
                    ...before.graph,
                    nodes: before.graph.nodes.map((entry) =>
                      entry.nodeId === gateId ? { ...entry, status: expectedGateStatus } : entry,
                    ),
                    graphRev: before.graph.graphRev + 1,
                    workRev: before.graph.workRev + Number(humanDecision),
                  },
                  nodeMeta: {
                    ...before.nodeMeta,
                    [gateId]: { ...before.nodeMeta[gateId], ...expectedMetadata },
                  },
                  pausedBeforeHumanApproval: humanDecision
                    ? plan === 'waiting_human' || evidence === 'waiting_human'
                    : before.pausedBeforeHumanApproval,
                  updatedAt: changedAt,
                });
              }
              expect(input).toEqual(before);
            } catch (error) {
              mismatchCount += 1;
              if (examples.length < 6) examples.push(`${scenario}: ${String(error)}`);
            }
          }
        }
      }
    }
    expect(cases.size).toBe(1372);
    expect(mismatchCount, examples.join('\n')).toBe(0);
    console.log(`R6M_CASES=${cases.size}`);
  });
});
