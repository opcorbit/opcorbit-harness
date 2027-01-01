import { describe, expect, it } from 'vitest';
import type { WorkNode } from '@contracts/commands';
import { cancelWorkPreservingHistory, createCollabS1Session, dispatchNextInS1 } from '@/orchestration/collab-s1';
import {
  completeWorkNode,
  createManagedWorkGraph,
  dispatchWorkNode,
  failWorkNode,
  getNextSchedulableNode,
  retryFailedBranches,
} from '@/orchestration/work-graph';

const now = '2026-12-28T09:00:00Z';

function node(nodeId: string, dependsOnNodeIds: string[] = []): WorkNode {
  return {
    nodeId,
    dependsOnNodeIds,
    kind: 'branch_execution',
    title: nodeId,
    requiredForClosure: true,
    budgetCapCents: 100,
    status: 'queued',
    executionId: null,
  };
}

function graph(nodes: WorkNode[]) {
  return createManagedWorkGraph({
    workItemId: 'work_synthetic',
    tenantId: 'tenant_synthetic',
    projectId: 'project_synthetic',
    totalBudgetCapCents: 500,
    nodes,
    now,
  });
}

describe('S1 work graph adversarial transitions', () => {
  it('reports the same cycle in a disconnected component regardless of input order', () => {
    const nodes = [node('independent'), node('cycle_c', ['cycle_a']), node('cycle_a', ['cycle_b']), node('cycle_b', ['cycle_c'])];
    for (const order of [nodes, [...nodes].reverse()]) {
      expect(() => graph(order)).toThrow(expect.objectContaining({
        cyclePath: ['cycle_a', 'cycle_b', 'cycle_c', 'cycle_a'],
      }));
    }
  });

  it('blocks transitive dependents of a failed branch, then releases them in dependency order', () => {
    const initial = graph([node('upstream'), node('child', ['upstream']), node('join', ['child']), node('z_sibling')]);
    const running = dispatchWorkNode(initial, 'upstream', 'exec_first', now);
    const failed = failWorkNode(running, 'upstream', 'provider_error', now);
    expect(failed.lastDispatch).toBeUndefined();
    expect(failWorkNode(failed, 'upstream', 'replayed_failure', now)).toEqual(failed);
    expect(failed.graph.nodes.map(({ status }) => status)).toEqual([
      'failed', 'waiting_dependency', 'waiting_dependency', 'queued',
    ]);
    expect(getNextSchedulableNode(failed)?.nodeId).toBe('z_sibling');
    expect(() => dispatchWorkNode(failed, 'join', 'exec_invalid', now)).toThrow();
    const retried = retryFailedBranches(failed, ['upstream'], now).managed;
    const recovered = completeWorkNode(dispatchWorkNode(retried, 'upstream', 'exec_retry', now), 'upstream', undefined, now);
    expect(getNextSchedulableNode(recovered)?.nodeId).toBe('child');
    const childDone = completeWorkNode(dispatchWorkNode(recovered, 'child', 'exec_child', now), 'child', undefined, now);
    expect(getNextSchedulableNode(childDone)?.nodeId).toBe('join');
  });

  it('rejects resetting the active execution slot via an explicit retry', () => {
    const running = dispatchWorkNode(graph([node('active'), node('sibling')]), 'active', 'exec_active', now);
    expect(() => retryFailedBranches(running, ['active'], now))
      .toThrow(expect.objectContaining({ code: 'GRAPH_INVALID_TRANSITION' }));
    expect(running.lastDispatch?.executionId).toBe('exec_active');
  });

  it('rejects failure reports for work that never started', () => {
    const initial = graph([node('queued')]);
    expect(() => failWorkNode(initial, 'queued', 'no_execution', now))
      .toThrow(expect.objectContaining({ code: 'GRAPH_INVALID_TRANSITION' }));
  });

  it('invalidates waiting dependents on cancellation and preserves completed and failed history', () => {
    const initial = graph([node('done'), node('branch', ['done']), node('child', ['branch']), node('join', ['child'])]);
    const done = completeWorkNode(dispatchWorkNode(initial, 'done', 'exec_done', now), 'done', {
      sanitizedSummary: 'delivered',
    }, now);
    const failed = failWorkNode(dispatchWorkNode(done, 'branch', 'exec_branch', now), 'branch', 'provider_error', now);
    expect(failed.graph.nodes.map(({ status }) => status)).toEqual([
      'completed', 'failed', 'waiting_dependency', 'waiting_dependency',
    ]);
    const cancelled = cancelWorkPreservingHistory(createCollabS1Session(failed), {
      actorId: 'actor_owner', reason: 'stop', now,
    });
    expect(cancelled.managed.graph.nodes.slice(2).map(({ status }) => status)).toEqual(['invalidated', 'invalidated']);
    expect(cancelled.managed.graph.nodes.slice(0, 2)).toEqual(failed.graph.nodes.slice(0, 2));
    expect(cancelled.managed.nodeMeta).toEqual(failed.nodeMeta);
    expect(cancelled.timeline.map(({ kind }) => kind)).toEqual(['work_cancelled']);
  });

  it('preserves the original cancellation and its history on repeated requests', () => {
    const session = createCollabS1Session(graph([node('queued')]));
    const cancelled = cancelWorkPreservingHistory(session, { actorId: 'actor_first', reason: 'stop', now });
    const replay = cancelWorkPreservingHistory(cancelled, {
      actorId: 'actor_second', reason: 'repeat', now: '2026-12-28T10:00:00Z',
    });
    expect(replay).toEqual(cancelled);
    expect(replay.timeline.map(({ kind }) => kind)).toEqual(['work_cancelled']);
    expect(() => dispatchNextInS1(replay, { actorId: 'actor_first', executionId: 'exec_invalid', now }))
      .toThrow(expect.objectContaining({ code: 'WORK_ITEM_CANCELLED' }));
  });
});
