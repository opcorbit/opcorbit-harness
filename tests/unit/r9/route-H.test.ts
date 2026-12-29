import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, chai, describe, expect, it, vi } from 'vitest';
import type { WorkNode } from '@contracts/commands';
import type { Actor, Session } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CorePersistenceUnavailableError,
  apiSuccessResponse,
  ensureCoreStateHydratedFromPg,
  persistControlEpochToPg,
  type RuntimeState,
  type StoredIdempotencyRecord,
} from '@/http';
import { SESSION_COOKIE_NAME, signSessionCookieValue } from '@/http/auth-context';
import { apiSuccessResponse as realSuccessResponse } from '@/http/errors';
import { createManagedWorkGraph, type ManagedWorkGraph } from '@/orchestration';
import { GET, PATCH } from '../../../app/api/v1/work-items/[id]/route';

type RouteRuntime = Pick<RuntimeState,
  | 'getAuthSecret'
  | 'getActiveSession'
  | 'getAuthorizedWorkGraph'
  | 'assertMutationAllowedSync'
  | 'checkIdempotency'
  | 'saveWorkGraph'
  | 'recordIdempotency'
> & {
  controlPlane: Pick<RuntimeState['controlPlane'], 'getControlEpoch' | 'bumpControlEpoch'>;
  conversations: Pick<RuntimeState['conversations'], 'supersedeHandoffsForWorkItem'>;
};

const { getRouteRuntime } = vi.hoisted(() => ({
  getRouteRuntime: vi.fn<() => RouteRuntime>(),
}));

vi.mock('@/http', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/http')>();
  return {
    ...real,
    apiSuccessResponse: vi.fn(real.apiSuccessResponse),
    ensureCoreStateHydratedFromPg: vi.fn(),
    getRuntimeState: getRouteRuntime,
    persistControlEpochToPg: vi.fn(),
  };
});

const task = 'node_task';
const root = 'node_root';
const join = 'node_join';
const side = 'node_side';
const workItemId = 'wi_synthetic_r9h';
const projectId = 'project_synthetic';
const actor: Actor = {
  actorId: 'actor_synthetic',
  tenantId: 'tenant_synthetic',
  displayName: 'Synthetic work owner',
  role: 'sme_owner',
  allowedProjectIds: [projectId],
  active: true,
};
const isoTime = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const actions = ['dispatch_node', 'retry_failed', 'tighten_plan_only'];

type ActionSpec = {
  payload: { action: string } & Record<string, unknown>;
  before: WorkNode['status'];
  after: WorkNode['status'];
  taskMeta?: Record<string, unknown>;
  executionId?: string;
  workRevBump?: true;
  planRevBump?: true;
  tightened?: true;
  paused?: true;
  reset?: 'retry' | 'unfreeze';
  extra?: Record<string, unknown>;
};

function scenarios(budget: number, required: boolean, dependentSide: boolean): ActionSpec[] {
  const affected = dependentSide ? [join, side] : [join];
  const reason = `预算 ¥${budget} 核验\n需明确“交付边界”`;
  return [
    {
      payload: { action: 'dispatch', nodeId: task, executionId: 'exec_synthetic' },
      before: 'queued', after: 'running', executionId: 'exec_synthetic',
    },
    {
      payload: {
        action: 'complete', nodeId: task,
        ...(required ? { sanitizedSummary: reason } : { deliverableDigest: 'a'.repeat(64) }),
      },
      before: 'running', after: 'completed',
      taskMeta: required ? { sanitizedSummary: reason } : { deliverableDigest: 'a'.repeat(64) },
    },
    {
      payload: { action: 'fail', nodeId: task, ...(required ? { reason } : {}) },
      before: 'running', after: 'failed',
      taskMeta: { blockedReason: required ? reason : 'execution_failed' },
    },
    {
      payload: { action: 'pause_human', nodeId: task, ...(required ? { reason } : {}) },
      before: 'queued', after: 'waiting_human', workRevBump: true, paused: true,
      taskMeta: { humanApprovalReason: required ? reason : '需要负责人人工确认' },
    },
    {
      payload: { action: 'approve_human', nodeId: task },
      before: 'waiting_human', after: 'queued', workRevBump: true,
      taskMeta: { approvedByActorId: actor.actorId, approvedAt: isoTime },
    },
    {
      payload: { action: 'approve_human', nodeId: task, mode: 'mark_completed' },
      before: 'waiting_human', after: 'completed', workRevBump: true,
      taskMeta: { approvedByActorId: actor.actorId, approvedAt: isoTime },
    },
    {
      payload: { action: 'retry_failed', ...(required ? { targetNodeIds: [task] } : {}) },
      before: 'failed', after: 'queued', planRevBump: true, reset: 'retry',
      extra: {
        retriedNodeIds: [task],
        preservedCompletedNodeIds: [root],
        resetDependentNodeIds: affected,
      },
    },
    ...(['pending_reconcile', 'pending_remote_unknown', 'manual_closed'] as const).map(
      (blockedMode): ActionSpec => {
        const manual = blockedMode === 'manual_closed';
        const blockedStatus = manual ? 'manual_closed' : 'pending_remote_unknown';
        return {
          payload: { action: 'unfreeze_independent', blockedNodeId: task, blockedMode },
          before: 'running', after: blockedStatus, planRevBump: true, reset: 'unfreeze',
          taskMeta: {
            pendingReconcile: !manual,
            blockedReason: manual
              ? 'manual_closed_pending_billing_reconciliation'
              : 'pending_reconcile_remote_unknown',
          },
          extra: {
            blockedNodeId: task,
            blockedStatus,
            frozenDependentNodeIds: affected,
            unfrozenIndependentNodeIds: dependentSide ? [] : [side],
            closureBlockedByPendingNode: required,
          },
        };
      },
    ),
    ...(['tighten', 'revoke'] as const).map((action): ActionSpec => ({
      payload: { action, ...(required ? { reason } : {}) },
      before: 'running', after: 'waiting_human', tightened: true, workRevBump: true,
      taskMeta: { blockedReason: required ? reason : 'user_stop_or_plan_only' },
    })),
  ];
}

function graphFor(status: WorkNode['status'], budget: number, required: boolean, dependentSide: boolean) {
  const node = (
    nodeId: string, nodeStatus: WorkNode['status'], dependsOnNodeIds: string[] = [],
  ): WorkNode => ({
    nodeId, status: nodeStatus, dependsOnNodeIds, kind: 'branch_execution',
    title: `Synthetic ${nodeId}`, requiredForClosure: true, budgetCapCents: 100,
    executionId: null,
  });
  return createManagedWorkGraph({
    workItemId, projectId, tenantId: actor.tenantId, totalBudgetCapCents: 2000,
    nodes: [
      node(root, 'completed'),
      { ...node(task, status, [root]), requiredForClosure: required, budgetCapCents: budget },
      node(join, 'waiting_dependency', [task]),
      node(side, 'waiting_dependency', [dependentSide ? task : root]),
    ],
    now: '2026-01-01T00:00:00.000Z',
  });
}

function fixture(initial: ManagedWorkGraph) {
  let graph = initial;
  let epoch = 1;
  const writes: string[] = [];
  const records: StoredIdempotencyRecord[] = [];
  const secret = randomBytes(32).toString('hex');
  const session: Session = {
    sessionId: randomUUID(), tenantId: actor.tenantId, actorId: actor.actorId,
    deviceId: 'device_synthetic', deviceType: 'mac_web', policyEpoch: 1, controlEpoch: 1,
    executionMode: 'byos_internal_self_use', issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(), revokedAt: null,
  };
  const cookie = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(session.sessionId, secret)}`;
  const idempotencyKey = randomUUID();
  const runtime = {
    getAuthSecret: () => secret,
    getActiveSession: (id: string) => id === session.sessionId ? { actor, session } : null,
    getAuthorizedWorkGraph: (caller: Actor, id: string) =>
      caller.actorId === actor.actorId && id === workItemId ? structuredClone(graph) : null,
    assertMutationAllowedSync: vi.fn<RuntimeState['assertMutationAllowedSync']>(),
    checkIdempotency: vi.fn<RuntimeState['checkIdempotency']>((params) => {
      const existing = records.find((entry) => entry.idempotencyKey === params.idempotencyKey);
      if (!existing) return { kind: 'new' };
      if (params.paramsHash !== existing.paramsHash) {
        return { kind: 'conflict', reason: 'same key with different parameters' };
      }
      return { kind: 'replay', record: structuredClone(existing) };
    }),
    saveWorkGraph: vi.fn<RuntimeState['saveWorkGraph']>((updated) => {
      writes.push('save-graph');
      graph = structuredClone(updated);
    }),
    recordIdempotency: vi.fn<RuntimeState['recordIdempotency']>((receipt) => {
      writes.push('record-receipt');
      records.push(structuredClone(receipt));
    }),
    controlPlane: {
      getControlEpoch: () => epoch,
      bumpControlEpoch: vi.fn(() => {
        writes.push('bump-epoch');
        return ++epoch;
      }),
    },
    conversations: {
      supersedeHandoffsForWorkItem: vi.fn(() => {
        writes.push('supersede-handoffs');
        return 0;
      }),
    },
  } satisfies RouteRuntime;
  getRouteRuntime.mockReturnValue(runtime);
  vi.mocked(persistControlEpochToPg).mockReset().mockImplementation(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    writes.push('persist-epoch');
  });

  function patch(
    payload: unknown,
    headers: Record<string, string | null> = {},
    id = workItemId,
  ) {
    const requestHeaders = new Headers({
      cookie,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
      'if-match': `"v${initial.graph.graphRev}"`,
      'x-request-id': 'req_first',
    });
    for (const [name, value] of Object.entries(headers)) {
      if (value === null) requestHeaders.delete(name);
      else requestHeaders.set(name, value);
    }
    return PATCH(new Request(`http://r9h.invalid/api/v1/work-items/${id}`, {
      method: 'PATCH',
      headers: requestHeaders,
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }), { params: Promise.resolve({ id }) });
  }

  function read() {
    return GET(new Request(`http://r9h.invalid/api/v1/work-items/${workItemId}`, {
      headers: { cookie, 'x-request-id': 'req_read' },
    }), { params: Promise.resolve({ id: workItemId }) });
  }

  return { patch, read, writes, records, runtime, idempotencyKey };
}

// Disturb only the returned instance, after a clone is actually read. The
// high-water mark prevents the simulated loss from firing on clone creation.
function simulateCloneReadInvalidation() {
  vi.mocked(apiSuccessResponse).mockImplementation((params) => {
    const original = realSuccessResponse(params);
    const cloneOriginal = original.clone.bind(original);
    original.clone = () => {
      const clone = cloneOriginal();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          const bytes = await clone.bytes();
          await original.arrayBuffer();
          controller.enqueue(bytes);
          controller.close();
        },
      }, { highWaterMark: 0 }), { status: clone.status, headers: clone.headers });
    };
    return original;
  });
}

function successHeaders(requestId: string, graphRev: number, replay = false) {
  return {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: `"v${graphRev}"`,
    'x-request-id': requestId,
    ...(replay ? { 'x-idempotency-replayed': 'true' } : {}),
  };
}

function expectedReceipt(
  spec: ActionSpec,
  initial: ManagedWorkGraph,
  dependentSide: boolean,
  operationId: string | null,
) {
  const graph = {
    ...initial.graph,
    graphRev: initial.graph.graphRev + 1,
    workRev: initial.graph.workRev + Number(spec.workRevBump ?? false),
    planRev: initial.graph.planRev + Number(spec.planRevBump ?? false),
    nodes: initial.graph.nodes.map((node) => {
      if (node.nodeId === task) {
        return { ...node, status: spec.after, executionId: spec.executionId ?? null };
      }
      if (node.nodeId === side && !dependentSide && spec.reset === 'unfreeze') {
        return { ...node, status: 'queued' };
      }
      return node;
    }),
  };
  const controlEpoch = spec.tightened ? 2 : 1;
  return {
    ok: true,
    status: 200,
    requestId: 'req_first',
    operationId,
    meta: {
      workRev: graph.workRev, planRev: graph.planRev, graphRev: graph.graphRev, nodeRev: 1,
      policyEpoch: 1, controlEpoch, blockingReasons: [],
      allowedActions: spec.tightened ? ['view_work_item'] : actions,
    },
    data: {
      workItem: {
        ...initial, graph, updatedAt: isoTime, controlEpoch,
        pausedBeforeHumanApproval: spec.paused ?? false,
        tightenedPlanOnly: spec.tightened ?? false,
        nodeMeta: spec.taskMeta ? { [task]: spec.taskMeta } : {},
      },
      topologicalOrder: dependentSide ? [root, task, join, side] : [root, side, task, join],
      lockOrder: [join, root, side, task],
      ...spec.extra,
    },
  };
}

type LastDispatch = {
  nodeId: string;
  executionId: string;
  planRev: number;
  dependsOnNodeIds: string[];
};

type ReceiptExpectation = ReturnType<typeof expectedReceipt> & {
  data: { workItem: { lastDispatch?: LastDispatch } };
};

type ReceiptContracts = readonly [ReceiptExpectation, ...ReceiptExpectation[]];

function receiptContracts(...input: Parameters<typeof expectedReceipt>): ReceiptContracts {
  const [spec, initial] = input;
  const baseline = expectedReceipt(...input);
  if (spec.payload.action !== 'dispatch') return [baseline];

  const { nodeId, executionId } = spec.payload;
  const dispatched = initial.graph.nodes.find((node) => node.nodeId === nodeId);
  if (!dispatched || typeof executionId !== 'string') {
    throw new Error('Dispatch fixture must identify its target node and execution');
  }

  const lastDispatch: LastDispatch = {
    nodeId: dispatched.nodeId,
    executionId,
    planRev: initial.graph.planRev,
    dependsOnNodeIds: [...dispatched.dependsOnNodeIds],
  };
  return [baseline, {
    ...baseline,
    data: {
      ...baseline.data,
      workItem: { ...baseline.data.workItem, lastDispatch },
    },
  }];
}

function expectReceiptContract(actual: unknown, contracts: ReceiptContracts): ReceiptExpectation {
  for (const contract of contracts.slice(0, -1)) {
    try {
      expect(actual).toStrictEqual(contract);
      return contract;
    } catch (error) {
      if (!(error instanceof chai.AssertionError)) throw error;
    }
  }
  const lastContract = contracts.at(-1) ?? contracts[0];
  expect(actual).toStrictEqual(lastContract);
  return lastContract;
}

type WorkItemProjection = { data: { workItem: unknown } };

async function expectSavedAndReadWorkItem(
  { runtime, read }: Pick<ReturnType<typeof fixture>, 'runtime' | 'read'>,
  spec: ActionSpec,
  receipt: ReceiptExpectation,
  replay: WorkItemProjection,
) {
  const { workItem, topologicalOrder, lockOrder } = receipt.data;
  const saved = spec.payload.action === 'complete'
    ? {
      ...workItem,
      nodeMeta: {
        [task]: {
          deliverableDigest: spec.payload.deliverableDigest,
          sanitizedSummary: spec.payload.sanitizedSummary,
        },
      },
    }
    : workItem;
  const eventType = ['dispatch', 'complete', 'fail'].includes(spec.payload.action)
    ? 'node.changed'
    : 'work.changed';
  expect(runtime.saveWorkGraph.mock.calls).toStrictEqual([[saved, eventType]]);

  const response = await read();
  expect(response.status).toBe(200);
  expect(response.bodyUsed).toBe(false);
  expect(Object.fromEntries(response.headers)).toStrictEqual(successHeaders('req_read', receipt.meta.graphRev));
  const body: WorkItemProjection = await response.json();
  expect(body).toStrictEqual({
    ...receipt,
    requestId: 'req_read',
    operationId: null,
    meta: {
      ...receipt.meta,
      allowedActions: workItem.tightenedPlanOnly
        ? ['view_work_item', 'create_handoff_r0']
        : [...actions, 'create_handoff_r0'],
    },
    data: { workItem, topologicalOrder, lockOrder },
  });
  const savedGraph = runtime.saveWorkGraph.mock.calls[0]?.[0];
  const savedWire: unknown = JSON.parse(JSON.stringify(savedGraph));
  expect(body.data.workItem).toStrictEqual(savedWire);
  expect(body.data.workItem).toStrictEqual(replay.data.workItem);
}

describe('R9H actual work-item route', () => {
  beforeEach(() => {
    vi.mocked(apiSuccessResponse).mockReset().mockImplementation(realSuccessResponse);
    vi.mocked(ensureCoreStateHydratedFromPg).mockReset().mockResolvedValue(false);
  });

  afterEach(() => { vi.clearAllMocks(); });

  it('accepts the two complete dispatch contracts and rejects incorrect dispatch extensions', () => {
    const initial = graphFor('queued', 350, true, false);
    const spec = scenarios(350, true, false)[0]!;
    const contracts = receiptContracts(spec, initial, false, null);
    const receipt = expectedReceipt(spec, initial, false, null);
    const workItem = { ...receipt.data.workItem, updatedAt: '2026-01-01T00:00:01.000Z' };
    const legacy = { ...receipt, data: { ...receipt.data, workItem } };
    const dispatch = {
      nodeId: task,
      executionId: 'exec_synthetic',
      planRev: 1,
      dependsOnNodeIds: [root],
    };
    const withDispatch = (lastDispatch: unknown) => ({
      ...legacy,
      data: { ...legacy.data, workItem: { ...workItem, lastDispatch } },
    });
    const invalid = [
      { ...dispatch, nodeId: side },
      { ...dispatch, executionId: 'exec_wrong' },
      { ...dispatch, planRev: 2 },
      { ...dispatch, dependsOnNodeIds: [side, root] },
      { nodeId: task, planRev: 1, dependsOnNodeIds: [root] },
      { ...dispatch, unexpected: true },
      null,
      undefined,
    ];

    for (const extension of invalid) {
      expect(() => expectReceiptContract(withDispatch(extension), contracts)).toThrow(chai.AssertionError);
    }
    expectReceiptContract(legacy, contracts);
    expectReceiptContract(withDispatch(dispatch), contracts);
  });

  it.each([
    { label: 'initial plan', planRev: 1, prerequisites: [root], executionId: 'exec_synthetic' },
    { label: 'revised plan', planRev: 7, prerequisites: [side, root], executionId: 'exec_revised_plan' },
  ])('serves the ordinary first receipt, replay, and GET without stream fault injection ($label)',
    async ({ planRev, prerequisites, executionId }) => {
      const initial = graphFor('queued', 350, true, false);
      initial.graph.planRev = planRev;
      initial.graph.nodes = initial.graph.nodes.map((node) => {
        if (node.nodeId === task) return { ...node, dependsOnNodeIds: prerequisites };
        if (node.nodeId === side && prerequisites.includes(side)) return { ...node, status: 'completed' };
        return node;
      });
      const harness = fixture(initial);
      const { patch, records, writes } = harness;
      const spec: ActionSpec = {
        ...scenarios(350, true, false)[0]!,
        payload: { action: 'dispatch', nodeId: task, executionId },
        executionId,
      };
      const contracts = receiptContracts(spec, initial, false, null);
      const first = await patch(spec.payload);
      expect(first.status).toBe(200);
      expect(first.bodyUsed).toBe(false);
      expect(Object.fromEntries(first.headers)).toStrictEqual(successHeaders('req_first', 2));
      const body: unknown = await first.json();
      const receipt = expectReceiptContract(body, contracts);
      expect(records).toHaveLength(1);
      expect(records[0]?.body).toStrictEqual(receipt);
      expect(records[0]?.body).toStrictEqual(body);

      const replay = await patch(spec.payload, { 'x-request-id': 'req_replay' });
      expect(replay.status).toBe(200);
      expect(replay.bodyUsed).toBe(false);
      expect(Object.fromEntries(replay.headers)).toStrictEqual(successHeaders('req_replay', 2, true));
      const replayBody: WorkItemProjection = await replay.json();
      expect(replayBody).toStrictEqual(receipt);
      expect(replayBody).toStrictEqual(body);
      await expectSavedAndReadWorkItem(harness, spec, receipt, replayBody);
      expect(writes).toEqual(['save-graph', 'record-receipt']);
    });

  it('returns a readable first receipt and stable replay after write completion under clone invalidation', async () => {
    simulateCloneReadInvalidation();
    const semanticInputs = new Set<string>();
    let cases = 0;
    let unreadable = 0;
    let dispatchExtensions = 0;
    let firstReadFailure: { usedBeforeRead: boolean; error: string } | undefined;

    for (let budget = 125; budget < 725; budget += 25) {
      for (const required of [false, true]) {
        for (const dependentSide of [false, true]) {
          for (const spec of scenarios(budget, required, dependentSide)) {
            const initial = graphFor(spec.before, budget, required, dependentSide);
            const harness = fixture(initial);
            const { patch, writes, records, idempotencyKey } = harness;
            const operationId = required ? 'operation_r9h' : null;
            const payload = { ...spec.payload, ...(operationId ? { operationId } : {}) };
            // IDs stay fixed. The key includes action fields, budget, closure, and dependency topology.
            semanticInputs.add(JSON.stringify({
              payload: spec.payload,
              nodes: initial.graph.nodes.map(({ status, budgetCapCents, requiredForClosure, dependsOnNodeIds }) =>
                [status, budgetCapCents, requiredForClosure, dependsOnNodeIds]),
            }));
            const contracts = receiptContracts(spec, initial, dependentSide, operationId);
            const writeOrder = spec.tightened
              ? ['persist-epoch', 'bump-epoch', 'supersede-handoffs', 'save-graph', 'record-receipt']
              : ['save-graph', 'record-receipt'];

            const first = await patch(payload);
            expect(first.status).toBe(200);
            expect(Object.fromEntries(first.headers)).toEqual(successHeaders('req_first', 2));
            expect(writes).toEqual(writeOrder);
            const recorded = records[0]?.body;
            const expected = expectReceiptContract(recorded, contracts);
            if (expected.data.workItem.lastDispatch) dispatchExtensions += 1;
            expect(records).toStrictEqual([{
              tenantId: actor.tenantId, actorId: actor.actorId, scope: `work-items:${workItemId}:patch`,
              idempotencyKey, operationId, paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
              status: 200, etagVersion: 2, body: expected, createdAt: isoTime,
            }]);
            const usedBeforeRead = first.bodyUsed;
            let firstBytes: string | undefined;
            try {
              firstBytes = await first.text();
            } catch (error) {
              unreadable += 1;
              firstReadFailure ??= { usedBeforeRead, error: String(error) };
            }
            if (firstBytes !== undefined) {
              expect(usedBeforeRead).toBe(false);
              const firstBody: unknown = JSON.parse(firstBytes);
              expect(firstBody).toStrictEqual(expected);
              expect(firstBody).toStrictEqual(recorded);
            }

            const replay = await patch(payload, { 'x-request-id': 'req_replay' });
            expect(replay.status).toBe(200);
            expect(replay.bodyUsed).toBe(false);
            expect(Object.fromEntries(replay.headers)).toEqual(successHeaders('req_replay', 2, true));
            const replayBytes = await replay.text();
            const replayBody: WorkItemProjection = JSON.parse(replayBytes);
            expect(replayBody).toStrictEqual(expected);
            expect(replayBody).toStrictEqual(recorded);
            if (firstBytes !== undefined) expect(replayBytes).toBe(firstBytes);
            await expectSavedAndReadWorkItem(harness, spec, expected, replayBody);
            expect(writes).toEqual(writeOrder);
            cases += 1;
          }
        }
      }
    }

    console.info(`R9H_CASES=${cases}`);
    console.info(`R9H_UNREADABLE=${unreadable}`, firstReadFailure ?? '');
    console.info(`R9H_DISPATCH_EXTENSIONS=${dispatchExtensions}`);
    expect(cases).toBe(1152);
    expect(semanticInputs.size).toBe(cases);
    expect([0, 96]).toContain(dispatchExtensions);
    expect(unreadable, JSON.stringify(firstReadFailure)).toBe(0);
  }, 60_000);

  it('preserves validation, domain and persistence errors without extra writes', async () => {
    simulateCloneReadInvalidation();
    const initial = graphFor('queued', 350, true, false);
    const { patch, writes, runtime } = fixture(initial);
    const valid = { action: 'dispatch', nodeId: task, executionId: 'exec_synthetic' };
    const rejections = [
      [await patch(valid, { cookie: null }), 401, 'UNAUTHENTICATED_CLEAR_SCREEN'],
      [await patch('{'), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
      [await patch({ ...valid, executionId: 'x' }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
      [await patch(valid, { 'idempotency-key': null }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
      [await patch(valid, { 'if-match': null }), 412, 'PRECONDITION_REQUIRED'],
      [await patch(valid, { 'if-match': 'W/"v1"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
      [await patch(valid, { 'if-match': '"v9"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
      [await patch({ ...valid, nodeId: root }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    ] as const;
    for (const [response, status, code] of rejections) {
      expect(response.status).toBe(status);
      expect(Object.fromEntries(response.headers)).toEqual({
        'cache-control': 'no-store', 'content-type': 'application/json', 'x-request-id': 'req_first',
      });
      expect(await response.json()).toMatchObject({ ok: false, status, code });
    }
    const missing = await patch(valid, {}, 'wi_synthetic_missing');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');

    runtime.assertMutationAllowedSync.mockImplementationOnce(() => {
      throw new ControlRevocationError('REVOKED', 'Synthetic stale control epoch', {
        partitionKey: actor.tenantId, expectedEpoch: 1, observedEpoch: 2, heartbeatAgeMs: 0,
      });
    });
    const stale = await patch(valid);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'CONTROL_EPOCH_STALE' });

    vi.mocked(ensureCoreStateHydratedFromPg).mockRejectedValueOnce(
      new CorePersistenceUnavailableError('Synthetic hydration failure'),
    );
    const hydrationError = await patch(valid);
    expect(hydrationError.status).toBe(503);
    expect(await hydrationError.json()).toMatchObject({ code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK' });

    vi.mocked(persistControlEpochToPg).mockRejectedValueOnce(
      new CorePersistenceUnavailableError('Synthetic epoch persistence failure'),
    );
    const pgError = await patch({ action: 'revoke' });
    expect(pgError.status).toBe(503);
    expect(pgError.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
    expect(await pgError.json()).toMatchObject({ code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK' });
    expect(writes).toEqual([]);

    runtime.saveWorkGraph.mockImplementationOnce(() => { throw new Error('Synthetic save failure'); });
    const saveError = await patch(valid);
    expect(saveError.status).toBe(422);
    expect(await saveError.json()).toMatchObject({ message: 'Synthetic save failure' });
    expect(writes).toEqual([]);

    const committed = await patch(valid);
    expect(committed.status).toBe(200);
    const conflict = await patch({ ...valid, executionId: 'exec_different' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });
    expect(writes).toEqual(['save-graph', 'record-receipt']);

    const secondKey = await patch({ ...valid, nodeId: side }, {
      'idempotency-key': randomUUID(), 'if-match': '"v2"',
    });
    expect(secondKey.status).toBe(409);
    expect(await secondKey.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });
    expect(writes).toEqual(['save-graph', 'record-receipt']);

    const receiptFailure = fixture(initial);
    receiptFailure.runtime.recordIdempotency.mockImplementationOnce(() => {
      throw new Error('Synthetic receipt persistence failure');
    });
    const receiptError = await receiptFailure.patch(valid);
    expect(receiptError.status).toBe(422);
    expect(await receiptError.json()).toMatchObject({ message: 'Synthetic receipt persistence failure' });
    expect(receiptFailure.writes).toEqual(['save-graph']);
    expect(receiptFailure.runtime.saveWorkGraph).toHaveBeenCalledTimes(1);
    expect(receiptFailure.runtime.recordIdempotency).toHaveBeenCalledTimes(1);
  });
});
