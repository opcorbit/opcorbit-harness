import { describe, expect, it, vi } from 'vitest';
import {
  CollabS1Service,
  cancelWorkPreservingHistory,
  completeBranchWithVersionFence,
  confirmSteeringConstraint,
  dispatchNextInS1,
  recordSteeringConstraint,
  resetCollabS1Service,
  retryMissingOrFailedBranchesS1,
  reviseSingleBranchScope,
  setPlanOnlyMode,
  type CollabS1Session,
} from '@/orchestration/collab-s1';
import { createManagedWorkGraph, failWorkNode } from '@/orchestration/work-graph';
import type { WorkNode } from '@contracts/commands';

const actorId = 'actor_synth';
const now = '2026-12-01T09:00:00.000Z';
const dispatchArgs = { actorId, executionId: 'exec_synth', now };
const digest = 'a'.repeat(64);

function workNode(
  nodeId: string,
  status: WorkNode['status'],
  dependsOnNodeIds: string[] = [],
): WorkNode {
  return {
    nodeId,
    status,
    dependsOnNodeIds,
    kind: nodeId === 'join' ? 'merge_synthesis' : 'branch_execution',
    title: nodeId,
    requiredForClosure: true,
    budgetCapCents: 100,
    executionId: status === 'completed' || status === 'failed' ? `exec_${nodeId}` : null,
  };
}

function graph(
  tenantId = 'tenant_synth_a',
  projectId = 'project_synth_a',
  a: WorkNode['status'] = 'queued',
  b: WorkNode['status'] = 'completed',
  joinDependencies = ['aaa'],
) {
  return createManagedWorkGraph({
    workItemId: 'work_synth',
    tenantId,
    projectId,
    totalBudgetCapCents: 1000,
    nodes: [workNode('aaa', a), workNode('bbb', b), workNode('join', 'queued', joinDependencies)],
    nodeMeta: b === 'completed' ? { bbb: { deliverableDigest: digest } } : {},
    now,
  });
}

function revise(session: CollabS1Session, by = actorId): CollabS1Session {
  return reviseSingleBranchScope(session, {
    actorId: by,
    nodeId: 'aaa',
    previousRequirement: 'full year',
    newRequirement: 'first month',
    now,
  }).session;
}

function steer(session: CollabS1Session, instruction: string): CollabS1Session {
  return recordSteeringConstraint(session, { actorId, instruction, enforcePlanOnly: false, now });
}

function read(service: CollabS1Service, session: CollabS1Session): CollabS1Session | null {
  return service.get(session.managed.graph.workItemId);
}

function expectConflict(action: () => unknown): void {
  expect(action).toThrow(expect.objectContaining({ name: 'CollabS1Error', httpStatus: 409 }));
}

const routeRuntime = vi.hoisted(() => ({
  authorizedGraph: vi.fn(),
  saveGraph: vi.fn(),
  checkIdempotency: vi.fn(() => ({ kind: 'new' })),
  recordIdempotency: vi.fn(),
}));

vi.mock('next/server', () => ({ NextResponse: Response }));
vi.mock('@/policy', () => ({
  getDeviceTrustService: () => { throw new Error('Unexpected device access in R7I test'); },
}));
vi.mock('@/http', async () => {
  // Load the real response/extraction helpers through Vite without pulling the runtime into the unit typecheck.
  const httpErrorsPath = '../../../src/http/errors.ts';
  const responses = await import(httpErrorsPath);
  return {
    ...responses,
    requireAuthContext: (request: Request) => ({
      ok: true,
      context: { actor: { actorId: 'actor_synth', tenantId: request.headers.get('x-synthetic-tenant') } },
    }),
    getRuntimeState: () => ({
      getAuthorizedWorkGraph: routeRuntime.authorizedGraph,
      saveWorkGraph: routeRuntime.saveGraph,
      checkIdempotency: routeRuntime.checkIdempotency,
      recordIdempotency: routeRuntime.recordIdempotency,
    }),
  };
});

async function branchRoute(): Promise<{
  GET: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
  POST: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
}> {
  const branchRoutePath = '../../../app/api/v1/work-items/[id]/branches/route.ts';
  return import(branchRoutePath);
}

function routeRequest(tenantId: string, body?: object, version?: number): Request {
  const headers = new Headers({ 'x-synthetic-tenant': tenantId });
  if (body) {
    headers.set('idempotency-key', 'idem_synth');
    headers.set('content-type', 'application/json');
  }
  if (version !== undefined) headers.set('if-match', `"v${version}"`);
  return new Request('http://r7i.test/api/v1/work-items/work_synth/branches', {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

function mockRouteGraphs(...graphs: ReturnType<typeof graph>[]) {
  resetCollabS1Service();
  routeRuntime.saveGraph.mockClear();
  routeRuntime.authorizedGraph.mockImplementation((actor: { tenantId: string }, id: string) =>
    graphs.find(({ graph: item }) => item.tenantId === actor.tenantId && item.workItemId === id) ?? null,
  );
  return { params: Promise.resolve({ id: 'work_synth' }) };
}

describe('R7I normal controls', () => {
  it('advances one session through same-version steering, fenced completion and selective retry', () => {
    const managed = graph();
    const service = new CollabS1Service();
    const original = service.getOrCreateFromGraph(managed);
    const steered = service.save(steer(original, 'verify scope'));
    const constraint = steered.steeringConstraints.at(0)!;
    const confirmed = service.save(confirmSteeringConstraint(steered, {
      constraintId: constraint.constraintId, confirmerActorId: actorId, now,
    }));
    expect(confirmed.managed.graph.graphRev).toBe(original.managed.graph.graphRev);
    expect(confirmed.steeringConstraints.at(0)?.confirmedByActorId).toBe(actorId);
    const dispatched = service.save(dispatchNextInS1(confirmed, dispatchArgs).session);
    expect(() => dispatchNextInS1(dispatched, { ...dispatchArgs, executionId: 'exec_second' }))
      .toThrow(expect.objectContaining({ code: 'SINGLE_ACTIVE_SLOT_OCCUPIED' }));
    const failed = service.save({
      ...dispatched,
      managed: failWorkNode(dispatched.managed, 'aaa', 'missing attachment', now),
    });
    const retried = retryMissingOrFailedBranchesS1(failed, { actorId, now });
    expect(retried.result.retriedNodeIds).toEqual(['aaa']);
    expect(retried.result.preservedCompletedNodeIds).toEqual(['bbb']);
    expect(retried.result.resetDependentNodeIds).toEqual(['join']);
    expect(retried.session.managed.nodeMeta.bbb?.deliverableDigest).toBe(digest);
    const restarted = service.save(dispatchNextInS1(service.save(retried.session), {
      ...dispatchArgs, executionId: 'exec_retry',
    }).session);
    expect(() => completeBranchWithVersionFence(restarted, { nodeId: 'aaa', branchVersion: 1, now }))
      .toThrow(expect.objectContaining({ code: 'STALE_BRANCH_RECEIPT_REJECTED' }));
    const completed = service.save(completeBranchWithVersionFence(restarted, {
      nodeId: 'aaa', branchVersion: 2, deliverableDigest: digest, now,
    }));
    expect(service.save(structuredClone(completed))).toEqual(completed);
    expect(service.getOrCreateFromGraph(managed)).toEqual(completed);
    expect(completed.managed.graph.nodes.at(0)).toMatchObject({ status: 'completed', executionId: 'exec_retry' });
    expect(() => retryMissingOrFailedBranchesS1(completed, { actorId, targetNodeIds: ['bbb'], now }))
      .toThrow(expect.objectContaining({ code: 'GRAPH_INVALID_TRANSITION' }));
    completed.managed.graph.nodes.length = 0;
    expect(read(service, completed)?.managed.graph.nodes).toHaveLength(3);
  });

  it('runs the original route for initial incident linkage, 412, retry and authorization denial', async () => {
    const managed = graph();
    const tenant = managed.graph.tenantId;
    const ctx = mockRouteGraphs(managed);
    const { GET, POST } = await branchRoute();
    const first = await GET(routeRequest(tenant), ctx);
    expect(first.status).toBe(200);
    expect(first.headers.get('etag')).toBe('"v1"');
    expect((await GET(routeRequest('tenant_synth_unknown'), ctx)).status).toBe(404);
    const linked = await POST(routeRequest(tenant, {
      action: 'link_incident_triage',
      incidentCycleId: 'incident_synth',
      totalBudgetCapCents: 100,
      allowedReadOnlyTools: ['metrics.read'],
      checks: [{
        nodeId: 'check', title: 'Check', budgetCapCents: 10, allowedMaterials: ['metrics'],
        missingPermissionReason: 'missing local scope',
      }],
    }, 1), ctx);
    expect(linked.status).toBe(200);
    const retry = { action: 'retry_missing', targetNodeIds: ['check'] };
    expect((await POST(routeRequest(tenant, retry, 99), ctx)).status).toBe(412);
    const retried = await POST(routeRequest(tenant, retry, 1), ctx);
    expect(retried.status).toBe(200);
    expect(retried.headers.get('etag')).toBe('"v2"');
    const { data } = await retried.json();
    expect(data.session.incidentLinkage.incidentCycleId).toBe('incident_synth');
    expect(data.retryResult.retriedNodeIds).toEqual(['check']);
    expect(routeRuntime.saveGraph).toHaveBeenCalledTimes(2);
  });
});

describe('R7I guard regression', () => {
  it('rejects a pre-cancellation snapshot and preserves all in-flight and completed records', () => {
    const service = new CollabS1Service();
    const before = service.getOrCreateFromGraph(graph());
    const inFlight = service.save(dispatchNextInS1(before, dispatchArgs).session);
    const cancelled = service.save(cancelWorkPreservingHistory(inFlight, { actorId, reason: 'operator stopped', now }));
    expectConflict(() => service.save(structuredClone(inFlight)));
    expectConflict(() => service.save(structuredClone(before)));
    expect(read(service, before)).toEqual(cancelled);
    expect(cancelled.managed.graph.nodes.map(({ status }) => status)).toEqual(['running', 'completed', 'invalidated']);
    expect(cancelled.managed.graph.nodes.at(0)?.executionId).toBe(dispatchArgs.executionId);
    expect(() => dispatchNextInS1(cancelled, dispatchArgs)).toThrow(expect.objectContaining({ code: 'WORK_ITEM_CANCELLED' }));
    const settled = completeBranchWithVersionFence(cancelled, { nodeId: 'aaa', branchVersion: 1, now });
    expect(service.save(settled)).toMatchObject({ cancelled: true, cancelReason: 'operator stopped' });
  });

  it('rejects an old execution and its receipt after branch scope advances', () => {
    const service = new CollabS1Service();
    const before = service.getOrCreateFromGraph(graph());
    const oldRun = service.save(dispatchNextInS1(before, dispatchArgs).session);
    const advanced = service.save(revise(oldRun));
    expectConflict(() => service.save(structuredClone(oldRun)));
    expect(read(service, before)).toEqual(advanced);
    expect(advanced.branchVersions.aaa).toBe(2);
    expect(advanced.managed.graph.nodes.at(0)).toMatchObject({ status: 'queued', executionId: null });
    expect(() => completeBranchWithVersionFence(advanced, { nodeId: 'aaa', branchVersion: 1, now }))
      .toThrow(expect.objectContaining({ code: 'STALE_BRANCH_RECEIPT_REJECTED' }));
  });

  it('rejects equal-version forks, lower epochs and missing branch fences before changing storage', () => {
    const service = new CollabS1Service();
    const before = service.getOrCreateFromGraph(graph());
    const first = service.save(steer(before, 'first decision'));
    expectConflict(() => service.save(before));
    expectConflict(() => service.save(steer(before, 'competing decision')));
    const revised = service.save(revise(first));
    const latest = service.save(setPlanOnlyMode(revised, { actorId, enabled: true, reason: 'tighten', now }));
    const regressions = [
      (candidate: CollabS1Session) => { candidate.managed.controlEpoch -= 1; },
      (candidate: CollabS1Session) => { candidate.managed.policyEpoch -= 1; },
      (candidate: CollabS1Session) => { candidate.managed.graph.workRev -= 1; },
      (candidate: CollabS1Session) => { candidate.managed.graph.planRev -= 1; },
      (candidate: CollabS1Session) => { candidate.branchVersions.aaa = 1; },
      (candidate: CollabS1Session) => { delete candidate.branchVersions.aaa; },
    ];
    for (const regress of regressions) {
      const candidate = steer(latest, 'attempt to mask rollback with new history');
      candidate.managed.graph.graphRev += 1;
      regress(candidate);
      expectConflict(() => service.save(candidate));
      expect(read(service, before)).toEqual(latest);
    }
  });

  it('rejects a stale reader even when its local operations overtake the committed graph revision', () => {
    const service = new CollabS1Service();
    const managed = graph('tenant_synth_a', 'project_synth_a', 'queued', 'queued');
    const first = service.getOrCreateFromGraph(managed);
    const running = service.save(dispatchNextInS1(first, dispatchArgs).session);
    const oldReader = service.getOrCreateFromGraph(managed);
    expect(service.save(running)).toEqual(oldReader);
    const completed = service.save(completeBranchWithVersionFence(running, {
      nodeId: 'aaa', branchVersion: 1, deliverableDigest: digest, now,
    }));
    const stale = setPlanOnlyMode(reviseSingleBranchScope(oldReader, {
      actorId,
      nodeId: 'bbb',
      previousRequirement: 'full year',
      newRequirement: 'first month',
      now,
    }).session, { actorId, enabled: false, reason: 'stale local changes', now });
    expect(stale.managed.graph.graphRev).toBeGreaterThan(completed.managed.graph.graphRev);
    expect(stale.managed.graph.nodes.at(0)?.status).toBe('running');
    expectConflict(() => service.save(stale));
    expect(read(service, first)).toEqual(completed);
  });

  it('isolates same-number work items by tenant and project', () => {
    const service = new CollabS1Service();
    const managedA = graph();
    const managedB = graph('tenant_synth_b');
    const managedC = graph('tenant_synth_a', 'project_synth_b');
    const a = service.save(steer(service.getOrCreateFromGraph(managedA), 'scope A only'));
    expect(read(service, a)).toEqual(a);
    const wrongScope = structuredClone(a);
    wrongScope.managed.graph.tenantId = managedB.graph.tenantId;
    expectConflict(() => service.save(wrongScope));
    const b = service.getOrCreateFromGraph(managedB);
    expect(b.managed.graph.tenantId).toBe(managedB.graph.tenantId);
    expect(b.timeline).toEqual([]);
    const c = service.getOrCreateFromGraph(managedC);
    expect(c.managed.graph.projectId).toBe(managedC.graph.projectId);
    expect(c.timeline).toEqual([]);
    const relabelled = service.getOrCreateFromGraph(managedA);
    relabelled.managed.graph.tenantId = managedB.graph.tenantId;
    expectConflict(() => service.save(steer(relabelled, 'wrong tenant write')));
    expect(service.getOrCreateFromGraph(managedB)).toEqual(b);
    const bUpdated = service.save(revise(b));
    expect(service.getOrCreateFromGraph(managedA)).toEqual(a);
    expect(service.getOrCreateFromGraph(managedB)).toEqual(bUpdated);
    expect(service.getOrCreateFromGraph(managedC)).toEqual(c);
    expect(read(service, a)).toBeNull();
    service.clear();
    expect(read(service, a)).toBeNull();
    expect(service.getOrCreateFromGraph(managedB).timeline).toEqual([]);
  });

  it('the original route keeps tenant-scoped branch data and authorization distinct', async () => {
    const a = graph();
    const b = graph('tenant_synth_b');
    const ctx = mockRouteGraphs(a, b);
    const { GET, POST } = await branchRoute();
    const first = await POST(routeRequest(a.graph.tenantId, {
      action: 'steer_constraint', instruction: 'A-only instruction', enforcePlanOnly: false,
    }, 1), ctx);
    expect(first.status).toBe(200);
    const second = await GET(routeRequest(b.graph.tenantId), ctx);
    expect(second.status).toBe(200);
    const { data } = await second.json();
    expect(data.session.managed.graph.tenantId).toBe(b.graph.tenantId);
    expect(data.session.steeringConstraints).toEqual([]);
    expect((await GET(routeRequest('tenant_synth_unknown'), ctx)).status).toBe(404);
  });
});

type Progress = 'cancel' | 'revise' | 'retry' | 'tighten';

function progress(session: CollabS1Session, action: Progress, by = actorId): CollabS1Session {
  switch (action) {
    case 'cancel':
      return cancelWorkPreservingHistory(session, { actorId: by, reason: 'operator stopped', now });
    case 'revise':
      return revise(session, by);
    case 'retry':
      return retryMissingOrFailedBranchesS1(session, { actorId: by, now }).session;
    case 'tighten':
      return setPlanOnlyMode(session, { actorId: by, enabled: true, reason: 'policy tightened', now });
  }
}

const autoRetry = new Set<WorkNode['status']>(['failed', 'invalidated', 'not_dispatched']);
const cancelledWithoutDispatch = new Set<WorkNode['status']>(['queued', 'not_dispatched']);

function expectedProgress(
  a: WorkNode['status'], b: WorkNode['status'], dependencies: string[], action: Progress,
) {
  const retryA = action === 'retry' && autoRetry.has(a);
  const retryB = action === 'retry' && autoRetry.has(b);
  const cancel = action === 'cancel';
  const reviseA = action === 'revise';
  const tighten = action === 'tighten';
  const wait = ((retryA || reviseA) && dependencies.includes('aaa')) ||
    (retryB && dependencies.includes('bbb'));
  return {
    nodes: [
      cancel && cancelledWithoutDispatch.has(a) ? 'invalidated' : retryA || reviseA ? 'queued' : a,
      cancel && cancelledWithoutDispatch.has(b) ? 'invalidated' : retryB ? 'queued' : b,
      cancel ? 'invalidated' : wait ? 'waiting_dependency' : 'queued',
    ],
    branches: [retryA || reviseA ? 2 : 1, retryB ? 2 : 1, 1],
    versions: [2, cancel || tighten ? 2 : 1, action === 'retry' || reviseA ? 2 : 1, 1, tighten ? 2 : 1],
    cancelled: cancel,
    planOnly: cancel || tighten,
    aExecution: a === 'failed' && !retryA && !reviseA ? 'exec_aaa' : null,
    bExecution: b === 'completed' || (b === 'failed' && !retryB) ? 'exec_bbb' : null,
    artifact: b === 'completed' ? digest : null,
  };
}

function observe(session: CollabS1Session) {
  const { managed, cancelled, planOnlyMode, branchVersions } = session;
  const { graph: { nodes, graphRev, workRev, planRev }, policyEpoch, controlEpoch } = managed;
  return {
    nodes: nodes.map(({ status }) => status),
    branches: [branchVersions.aaa, branchVersions.bbb, branchVersions.join],
    versions: [graphRev, workRev, planRev, policyEpoch, controlEpoch],
    cancelled,
    planOnly: planOnlyMode,
    aExecution: nodes.at(0)?.executionId,
    bExecution: nodes.at(1)?.executionId,
    artifact: managed.nodeMeta.bbb?.deliverableDigest ?? null,
  };
}

it('R7I guard matrix exercises 1024 semantically distinct real transitions', () => {
  const cases = new Set<string>();
  const examples: string[] = [];
  let failureCount = 0;
  for (const a of ['failed', 'invalidated', 'not_dispatched', 'queued'] as const) {
    for (const b of ['completed', 'queued', 'failed', 'not_dispatched'] as const) {
      for (const deps of [[], ['aaa'], ['bbb'], ['aaa', 'bbb']]) {
        for (const action of ['cancel', 'revise', 'retry', 'tighten'] as const) {
          for (const incoming of ['exact', 'old', 'fork', 'successor'] as const) {
            // The key contains statuses, actual DAG edges (A/B roles), and transition types. No generated IDs.
            const semanticKey = JSON.stringify([a, b, deps.includes('aaa'), deps.includes('bbb'), action, incoming]);
            expect(cases.has(semanticKey), semanticKey).toBe(false);
            cases.add(semanticKey);
            try {
              const service = new CollabS1Service();
              const initial = service.getOrCreateFromGraph(graph('tenant_synth_a', 'project_synth_a', a, b, deps));
              const winner = service.save(progress(initial, action));
              const expected = expectedProgress(a, b, deps, action);
              expect(observe(winner)).toEqual(expected);
              switch (incoming) {
                case 'exact':
                  expect(service.save(structuredClone(winner))).toEqual(winner);
                  break;
                case 'old':
                  expectConflict(() => service.save(structuredClone(initial)));
                  break;
                case 'fork':
                  expectConflict(() => service.save(progress(initial, action, 'actor_synth_other')));
                  break;
                case 'successor': {
                  const next = service.save(steer(winner, 'follow-up only'));
                  expect(next.steeringConstraints.map(({ instruction }) => instruction)).toEqual(['follow-up only']);
                  expect(next.timeline.map(({ kind }) => kind)).toEqual([winner.timeline[0]?.kind, 'constraint_added']);
                  expect(read(service, initial)).toEqual(next);
                  break;
                }
              }
              const saved = read(service, initial)!;
              expect(observe(saved)).toEqual(expected);
              if (incoming !== 'successor') expect(saved).toEqual(winner);
            } catch (error) {
              failureCount += 1;
              if (examples.length < 4) examples.push(`${semanticKey}: ${String(error)}`);
            }
          }
        }
      }
    }
  }
  expect(cases.size).toBe(1024);
  console.log(`R7I_CASES=${cases.size}`);
  expect({ failureCount, examples }).toEqual({ failureCount: 0, examples: [] });
});
