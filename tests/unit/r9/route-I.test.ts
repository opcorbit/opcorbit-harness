import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeState } from '@/http';
import {
  createManagedWorkGraph,
  getCollabS1Service,
  type CollabS1Session,
  type DelegationProposal,
} from '@/orchestration';
import { GET, POST } from '../../../app/api/v1/work-items/[id]/branches/route';
import { createSignedSessionCookieHeader } from '../../http/test-auth-helper';

const harness = vi.hoisted(() => ({
  runtime: undefined as RuntimeState | undefined,
  disturbClone: false,
}));

vi.mock('@/http', async (importOriginal) => {
  const http = await importOriginal<typeof import('@/http')>();
  return {
    ...http,
    getRuntimeState() {
      if (!harness.runtime) throw new Error('Missing synthetic runtime');
      return harness.runtime;
    },
    apiSuccessResponse<T>(params: Parameters<typeof http.apiSuccessResponse<T>>[0]) {
      const response = http.apiSuccessResponse(params);
      if (harness.disturbClone) {
        const cloneResponse = response.clone.bind(response);
        response.clone = () => {
          const clone = cloneResponse();
          const readClone = clone.json.bind(clone);
          clone.json = async () => {
            const data: unknown = await readClone();
            // Model the native failure after the clone has been read successfully.
            if (!response.bodyUsed) await response.arrayBuffer();
            return data;
          };
          return clone;
        };
      }
      return response;
    },
  };
});

const actorId = 'approver_a';
const workItemId = 'work-r9i-fixture';
const planNodeId = 'node-plan';
const branchNodeId = 'node-branch';
const firstRequestId = 'request-r9i-first';
const runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
harness.runtime = runtime;
const cookie = createSignedSessionCookieHeader(actorId, runtime, randomUUID());
const collab = getCollabS1Service();
const saveSession = vi.spyOn(collab, 'save');
const saveGraph = vi.spyOn(runtime, 'saveWorkGraph');
const saveReplay = vi.spyOn(runtime, 'recordIdempotency');

const graph = createManagedWorkGraph({
  workItemId,
  tenantId: runtime.tenant.tenantId,
  projectId: 'proj_synth_pilot_a',
  policyEpoch: 7,
  totalBudgetCapCents: 4000,
  now: '2026-01-01T00:00:00.000Z',
  nodes: [{
    nodeId: planNodeId,
    kind: 'plan_split',
    title: '规划已完成',
    dependsOnNodeIds: [],
    requiredForClosure: true,
    budgetCapCents: 10,
    status: 'completed',
    executionId: 'execution-plan',
  }],
});

type BranchInput =
  | {
      action: 'split_branches';
      parentNodeId: string;
      branches: [{
        nodeId: string;
        title: string;
        budgetCapCents: number;
        allowedMaterials: string[];
        requiredForClosure: boolean;
      }];
    }
  | {
      action: 'propose_delegation';
      parentBotId: string;
      targetBotId: string;
      nodeId: string;
      goal: string;
      budgetCapCents: number;
      allowedFields: string[];
      deliverableFormat: string;
      destination: string;
    };

type ReceiptData = {
  session: CollabS1Session;
  proposal?: DelegationProposal;
};

const topics = ['交期', '报价', '供货', '质检', '物流', '售后', '库存', '合规'];
const budgets = [0, 1, 25, 100, 275, 500, 1000, 3990];
const projections = [
  { fields: ['摘要'], format: 'summary' },
  { fields: ['摘要', '金额'], format: 'table' },
  { fields: ['日期'], format: 'timeline' },
  { fields: ['结论', '理由', '证据'], format: 'review' },
];

function* businessInputs(): Generator<BranchInput, void> {
  for (const topic of topics) {
    for (const budgetCapCents of budgets) {
      for (const { fields, format } of projections) {
        for (const required of [false, true]) {
          yield {
            action: 'split_branches',
            parentNodeId: planNodeId,
            branches: [{
              nodeId: branchNodeId,
              title: `核查「${topic}」`,
              budgetCapCents,
              allowedMaterials: fields,
              requiredForClosure: required,
            }],
          };
          yield {
            action: 'propose_delegation',
            parentBotId: 'bot-main',
            targetBotId: 'bot-specialist',
            nodeId: planNodeId,
            goal: `复核「${topic}」\n保留原引文 "样例"`,
            budgetCapCents,
            allowedFields: fields,
            deliverableFormat: format,
            destination: required ? 'internal_review' : 'project_workspace',
          };
        }
      }
    }
  }
}

function resetWork() {
  collab.clear();
  runtime.workGraphs.set(workItemId, structuredClone(graph));
  saveSession.mockClear();
  saveGraph.mockClear();
  saveReplay.mockClear();
}

function post(
  body: string,
  headers: Record<string, string> = {},
  id = workItemId,
) {
  return POST(new Request(`https://example.invalid/api/v1/work-items/${id}/branches`, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      cookie,
      'x-request-id': firstRequestId,
      ...headers,
    },
  }), { params: Promise.resolve({ id }) });
}

function assertBusinessResult(input: BranchInput, data: ReceiptData) {
  const { session, proposal } = data;
  expect(session.executionSideEffectsCount).toBe(0);
  expect(session.planOnlyMode).toBe(false);
  if (input.action === 'split_branches') {
    const [requested] = input.branches;
    const node = session.managed.graph.nodes.find(({ nodeId }) => nodeId === branchNodeId);
    if (!node) throw new Error('Split branch missing from receipt');
    expect(session.managed.graph.nodes).toHaveLength(2);
    expect(node).toEqual({
      nodeId: branchNodeId,
      kind: 'branch_execution',
      title: requested.title,
      status: 'queued',
      dependsOnNodeIds: [planNodeId],
      requiredForClosure: requested.requiredForClosure,
      budgetCapCents: requested.budgetCapCents,
      executionId: null,
    });
    const materials = session.branchScopedMaterials[branchNodeId];
    expect(materials).toEqual(requested.allowedMaterials);
    expect(session.branchVersions[branchNodeId]).toBe(1);
    expect(proposal).toBeUndefined();
    return [input.action, node.title, node.budgetCapCents, materials, node.requiredForClosure];
  }

  if (!proposal) throw new Error('Delegation proposal missing from receipt');
  expect(proposal).toEqual({
    delegationId: expect.stringMatching(/^dlg_[0-9a-f]{12}$/),
    parentBotId: input.parentBotId,
    targetBotId: input.targetBotId,
    nodeId: planNodeId,
    goal: input.goal,
    allowedFields: input.allowedFields,
    budgetCapCents: input.budgetCapCents,
    deliverableFormat: input.deliverableFormat,
    destination: input.destination,
    requiredForClosure: true,
    inheritsCreatorPrivileges: false,
    sharesRawLoginState: false,
    status: 'proposed',
    approvedByActorId: null,
    approvedAt: null,
    rejectionReason: null,
  });
  expect(session.delegations).toEqual([proposal]);
  expect(session.branchScopedMaterials[planNodeId]).toEqual(input.allowedFields);
  expect(session.managed.graph.nodes).toHaveLength(1);
  return [
    input.action, proposal.goal, proposal.budgetCapCents,
    proposal.allowedFields, proposal.deliverableFormat, proposal.destination,
  ];
}

async function assertFirstAndReplay(input: BranchInput) {
  resetWork();
  const namespace = randomUUID();
  const operationId = `operation-${namespace}`;
  const idempotencyKey = randomUUID();
  const body = JSON.stringify({ ...input, operationId });
  const headers = { 'idempotency-key': idempotencyKey, 'if-match': '"v1"' };
  const first = await post(body, headers);
  const graphRev = input.action === 'split_branches' ? 2 : 1;
  expect(first.status).toBe(200);
  expect(Object.fromEntries(first.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: `"v${graphRev}"`,
    'x-request-id': firstRequestId,
  });
  expect(saveSession).toHaveBeenCalledTimes(1);
  expect(saveGraph).toHaveBeenCalledTimes(1);
  expect(saveReplay).toHaveBeenCalledTimes(1);
  expect(saveSession.mock.invocationCallOrder[0]!).toBeLessThan(saveGraph.mock.invocationCallOrder[0]!);
  expect(saveGraph.mock.invocationCallOrder[0]!).toBeLessThan(saveReplay.mock.invocationCallOrder[0]!);

  // A replay with the original If-Match must succeed even after the split advances the graph.
  const replay = await post(body, { ...headers, 'x-request-id': 'request-r9i-replay' });
  expect(replay.status).toBe(200);
  expect(Object.fromEntries(replay.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-idempotency-replayed': 'true',
  });
  const replayBody = await replay.json();
  expect(replayBody).toEqual({
    ok: true,
    status: 200,
    requestId: firstRequestId,
    operationId,
    meta: {
      workRev: 1,
      planRev: graphRev,
      graphRev,
      nodeRev: 1,
      policyEpoch: 7,
      controlEpoch: 1,
      allowedActions: ['dispatch_next', 'insert_urgent', 'retry_missing'],
      blockingReasons: [],
    },
    data: input.action === 'split_branches'
      ? { session: expect.any(Object) }
      : { session: expect.any(Object), proposal: expect.any(Object) },
  });
  expect(saveReplay).toHaveBeenCalledExactlyOnceWith({
    tenantId: runtime.tenant.tenantId,
    actorId,
    scope: `work-items:${workItemId}:branches`,
    idempotencyKey,
    operationId,
    paramsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    status: 200,
    body: replayBody,
    etagVersion: graphRev,
    createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
  });
  expect(saveSession).toHaveBeenCalledExactlyOnceWith(replayBody.data.session);
  expect(saveGraph).toHaveBeenCalledExactlyOnceWith(replayBody.data.session.managed, 'work.changed');
  expect(runtime.workGraphs.get(workItemId)).toEqual(replayBody.data.session.managed);

  const wasUsed = first.bodyUsed;
  const firstBody = await first.json().catch((cause: unknown) => {
    throw new Error(`First receipt unreadable after writes and replay (bodyUsed=${wasUsed})`, { cause });
  });
  expect(wasUsed).toBe(false);
  expect(firstBody).toStrictEqual(replayBody);
  return assertBusinessResult(input, firstBody.data);
}

describe('R9I branch action receipts', () => {
  beforeEach(() => {
    harness.disturbClone = false;
    resetWork();
  });

  it('serves normal first receipts and repeat requests without a stream fault', async () => {
    const inputs = businessInputs();
    for (let i = 0; i < 2; i += 1) {
      const next = inputs.next();
      if (next.done) throw new Error('Missing normal control input');
      await assertFirstAndReplay(next.value);
    }
  });

  it('keeps first receipts readable with clone disturbance across 1024 business cases', async () => {
    harness.disturbClone = true;
    const requests = new Set<string>();
    const outcomes = new Set<string>();
    for (const input of businessInputs()) {
      requests.add(JSON.stringify(input));
      outcomes.add(JSON.stringify(await assertFirstAndReplay(input)));
    }
    expect(requests.size).toBe(1024);
    expect(outcomes.size).toBe(1024);
    console.info(`R9I_CASES=${outcomes.size}`);
  }, 30_000);

  it('preserves reads, validation failures and idempotency conflicts', async () => {
    harness.disturbClone = true;
    const read = await GET(new Request('https://example.invalid', {
      headers: { cookie, 'x-request-id': firstRequestId },
    }), { params: Promise.resolve({ id: workItemId }) });
    expect(read.status).toBe(200);
    expect(read.headers.get('etag')).toBe('"v1"');
    expect(await read.json()).toMatchObject({
      ok: true, operationId: null, data: { incidentReadiness: null },
    });

    const action = { action: 'toggle_plan_only', enabled: true };
    const body = JSON.stringify(action);
    const key = { 'idempotency-key': randomUUID() };
    const denied = [
      { response: await post(body, { ...key, cookie: '' }), status: 401, code: 'UNAUTHENTICATED_CLEAR_SCREEN' },
      { response: await post('{', key), status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
      { response: await post(JSON.stringify({ ...action, enabled: 'yes' }), key), status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
      { response: await post(body), status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
      { response: await post(body, { ...key, 'if-match': 'v1' }), status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
      { response: await post(body, { ...key, 'if-match': '"v2"' }), status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
      { response: await post(JSON.stringify({
        action: 'split_branches', parentNodeId: 'node-missing',
        branches: [{ nodeId: branchNodeId, title: '复核', budgetCapCents: 0 }],
      }), key), status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
    ];
    for (const { response, status, code } of denied) {
      expect(response.status).toBe(status);
      expect(response.headers.get('x-request-id')).toBe(firstRequestId);
      expect(await response.json()).toMatchObject({ ok: false, status, code });
    }
    const missing = await post(body, key, 'work-missing');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');
    expect(saveSession).not.toHaveBeenCalled();
    expect(saveGraph).not.toHaveBeenCalled();
    expect(saveReplay).not.toHaveBeenCalled();

    const first = await post(body, key);
    expect(first.status).toBe(200);
    const conflict = await post(JSON.stringify({ ...action, enabled: false }), key);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      ok: false, code: 'CONFLICT_PARAMS_OR_INVALIDATED', operationId: null,
    });
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveGraph).toHaveBeenCalledTimes(1);
    expect(saveReplay).toHaveBeenCalledTimes(1);
  });

  it('reports a recording failure after the existing writes without running them again', async () => {
    saveReplay.mockImplementationOnce(() => {
      throw new Error('Synthetic receipt recording failure');
    });
    const response = await post(JSON.stringify({ action: 'toggle_plan_only', enabled: false }), {
      'idempotency-key': randomUUID(),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      ok: false,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Synthetic receipt recording failure',
    });
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveGraph).toHaveBeenCalledTimes(1);
    expect(saveReplay).toHaveBeenCalledTimes(1);
    expect(runtime.workGraphs.get(workItemId)?.graph.graphRev).toBe(2);
  });
});
