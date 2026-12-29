import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkNode } from '@contracts/commands';
import { RuntimeState } from '@/http';
import { GET, POST } from '../../../app/api/v1/work-items/route';
import { createSignedSessionCookieHeader } from '../../http/test-auth-helper';

const fault = vi.hoisted(() => ({ enabled: false }));
let runtime: RuntimeState;

vi.mock('@/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/http')>()),
  getRuntimeState: () => runtime,
}));

vi.mock('next/server', async (importOriginal) => {
  const next = await importOriginal<typeof import('next/server')>();

  return {
    ...next,
    NextResponse: class extends next.NextResponse {
      static override json<JsonBody>(body: JsonBody, init?: ResponseInit) {
        const original = next.NextResponse.json(body, init);
        if (!fault.enabled || init?.status !== 201) return original;

        const clone = original.clone.bind(original);
        original.clone = () => {
          const copy = clone();
          const json = copy.json.bind(copy);
          copy.json = async () => {
            const decoded: unknown = await json();
            // Model the original stream becoming disturbed once its clone is read.
            await original.arrayBuffer();
            return decoded;
          };
          return copy;
        };
        return original;
      }
    },
  };
});

const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const actorId = 'approver_a';
const url = 'http://work-items.test/api/v1/work-items';
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
let cookie: string;

beforeEach(() => {
  fault.enabled = false;
  runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  cookie = createSignedSessionCookieHeader(actorId, runtime);
});

const graphShapes = [
  { alphaDeps: [], betaDeps: [], order: ['alpha', 'beta'] },
  { alphaDeps: ['beta'], betaDeps: [], order: ['beta', 'alpha'] },
  { alphaDeps: [], betaDeps: ['alpha'], order: ['alpha', 'beta'] },
  { alphaDeps: ['gamma'], betaDeps: ['alpha'], order: ['gamma', 'alpha', 'beta'] },
] as const;

function makeNode(nodeId: string, overrides: Partial<WorkNode>): WorkNode {
  return {
    nodeId,
    title: '报价核验「合成」📄',
    kind: 'branch_execution',
    dependsOnNodeIds: [],
    requiredForClosure: true,
    budgetCapCents: 0,
    status: 'queued',
    executionId: null,
    ...overrides,
  };
}

function fixture(
  sequence = 0,
  graphShape: (typeof graphShapes)[number] = graphShapes[0],
  graphBudget = 500,
  branchBudget = 15,
  readiness = 0,
) {
  const nodes = [
    makeNode('beta', { dependsOnNodeIds: [...graphShape.betaDeps] }),
    makeNode('alpha', {
      dependsOnNodeIds: [...graphShape.alphaDeps],
      status: readiness >= 2 ? 'waiting_human' : 'queued',
      requiredForClosure: readiness % 2 === 0,
      budgetCapCents: branchBudget,
    }),
  ];
  if (graphShape.alphaDeps.some((dependency) => dependency === 'gamma')) {
    nodes.push(makeNode('gamma', { kind: 'plan_split' }));
  }

  const body = {
    workItemId: `wi_r9g_${sequence}`,
    operationId: `operation_r9g_${sequence}`,
    nodes,
    totalBudgetCapCents: graphBudget,
  };
  const requestId = `request_r9g_${sequence}`;
  const workItem = {
    graph: {
      workItemId: body.workItemId,
      tenantId,
      projectId,
      workRev: 1,
      planRev: 1,
      graphRev: 1,
      maxActiveSlots: 1,
      allowRecursion: false,
      nodes,
      totalBudgetCapCents: graphBudget,
    },
    pausedBeforeHumanApproval: readiness >= 2,
    tightenedPlanOnly: false,
    policyEpoch: 1,
    controlEpoch: 1,
    nodeMeta: {},
    updatedAt: expect.stringMatching(isoTimestamp),
  };

  return {
    body,
    requestId,
    key: randomUUID(),
    expected: {
      ok: true,
      status: 201,
      requestId,
      operationId: body.operationId,
      meta: {
        workRev: 1,
        planRev: 1,
        graphRev: 1,
        nodeRev: 1,
        policyEpoch: 1,
        controlEpoch: 1,
        allowedActions: ['dispatch_node', 'tighten_plan_only', 'create_handoff_r0'],
        blockingReasons: [],
      },
      data: {
        workItem,
        topologicalOrder: [...graphShape.order],
        lockOrder: nodes.length === 2 ? ['alpha', 'beta'] : ['alpha', 'beta', 'gamma'],
      },
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

function postRequest(input: Fixture, headers: HeadersInit = {}, body = JSON.stringify(input.body)) {
  const requestHeaders = new Headers({
    'content-type': 'application/json',
    cookie,
    'x-request-id': input.requestId,
    'idempotency-key': input.key,
  });
  new Headers(headers).forEach((value, name) => requestHeaders.set(name, value));
  return new Request(url, { method: 'POST', headers: requestHeaders, body });
}

function expectCreatedHeaders(response: Response, requestId: string) {
  expect(response.status).toBe(201);
  expect(response.statusText).toBe('');
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: '"v1"',
    'x-request-id': requestId,
  });
}

function watchWrites() {
  return {
    save: vi.spyOn(runtime, 'saveWorkGraph'),
    record: vi.spyOn(runtime, 'recordIdempotency'),
  };
}

async function expectError(response: Response, status: number, body: Record<string, unknown>) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toBe('request_r9g_0');
  expect(response.bodyUsed).toBe(false);
  expect(await response.json()).toEqual(body);
}

function errorEnvelope(status: number, code: string, message: unknown, operationId: string | null) {
  return {
    ok: false,
    status,
    code,
    message,
    requestId: 'request_r9g_0',
    operationId,
    clearClientCache: status === 401,
  };
}

const invalidGraphCode = 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
const conflictCode = 'CONFLICT_PARAMS_OR_INVALIDATED';

describe('work-item creation receipts', () => {
  it('reads the original response on the normal path and lists the new work item', async () => {
    const input = fixture();
    const writes = watchWrites();
    const response = await POST(postRequest(input));
    expectCreatedHeaders(response, input.requestId);
    expect(writes.save).toHaveBeenCalledExactlyOnceWith(input.expected.data.workItem, 'work.changed');
    expect(writes.record).toHaveBeenCalledTimes(1);
    expect(response.bodyUsed).toBe(false);
    const firstJson = await response.text();
    expect(JSON.parse(firstJson)).toEqual(input.expected);

    const operationReplay = await POST(postRequest(input, { 'idempotency-key': randomUUID() }));
    expect(operationReplay.status).toBe(201);
    expect(operationReplay.headers.get('x-idempotency-replayed')).toBe('true');
    expect(await operationReplay.text()).toBe(firstJson);
    expect(writes.save).toHaveBeenCalledTimes(1);
    expect(writes.record).toHaveBeenCalledTimes(1);

    const listed = await GET(new Request(url, { headers: { cookie } }));
    expect(listed.status).toBe(200);
    expect(listed.bodyUsed).toBe(false);
    expect(await listed.json()).toMatchObject({
      data: {
        authorizedTotalCount: 2,
        workItems: expect.arrayContaining([{
          ...input.expected.data.workItem,
          topologicalOrder: input.expected.data.topologicalOrder,
          lockOrder: input.expected.data.lockOrder,
        }]),
      },
    });
  });

  it('keeps first and replay receipts readable across 1024 distinct graphs under clone-read invalidation', async () => {
    fault.enabled = true;
    const writes = watchWrites();
    const signatures = new Set<string>();
    let sequence = 0;
    let unreadable = 0;
    let firstFailure: { bodyUsed: boolean; error: string } | undefined;

    for (const graphShape of graphShapes) {
      for (const graphBudget of [0, 100, 225, 500, 999, 2000, 7500, 10000]) {
        for (const branchBudget of [0, 7, 19, 40, 65, 125, 250, 499]) {
          for (let readiness = 0; readiness < 4; readiness++) {
            const input = fixture(++sequence, graphShape, graphBudget, branchBudget, readiness);
            signatures.add(JSON.stringify([input.body.totalBudgetCapCents, input.body.nodes]));

            const first = await POST(postRequest(input));
            expectCreatedHeaders(first, input.requestId);
            expect(writes.save).toHaveBeenCalledTimes(sequence);
            expect(writes.save).toHaveBeenLastCalledWith(input.expected.data.workItem, 'work.changed');
            expect(runtime.workGraphs.get(input.body.workItemId)).toEqual(input.expected.data.workItem);
            expect(writes.record).toHaveBeenCalledTimes(sequence);
            expect(writes.record).toHaveBeenLastCalledWith({
              tenantId,
              actorId,
              scope: `work-items:post:${input.body.workItemId}`,
              idempotencyKey: input.key,
              operationId: input.body.operationId,
              paramsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
              status: 201,
              body: input.expected,
              etagVersion: 1,
              createdAt: expect.stringMatching(isoTimestamp),
            });
            expect(writes.save.mock.invocationCallOrder[sequence - 1]!)
              .toBeLessThan(writes.record.mock.invocationCallOrder[sequence - 1]!);

            const bodyUsed = first.bodyUsed;
            let firstBody: unknown;
            try {
              firstBody = await first.json();
              expect(bodyUsed).toBe(false);
              expect(firstBody).toEqual(input.expected);
            } catch (error) {
              if (!(error instanceof TypeError) || !bodyUsed) throw error;
              unreadable++;
              firstFailure ??= { bodyUsed, error: error.message };
            }

            const replay = await POST(postRequest(input, { 'x-request-id': 'request_replay' }));
            expect(replay.status).toBe(201);
            expect(Object.fromEntries(replay.headers)).toEqual({
              'cache-control': 'no-store',
              'content-type': 'application/json',
              'x-idempotency-replayed': 'true',
            });
            expect(replay.bodyUsed).toBe(false);
            const replayBody: unknown = await replay.json();
            expect(replayBody).toEqual(input.expected);
            if (!bodyUsed) expect(replayBody).toEqual(firstBody);
            expect(writes.save).toHaveBeenCalledTimes(sequence);
            expect(writes.record).toHaveBeenCalledTimes(sequence);
          }
        }
      }
    }

    console.info(`R9G_CASES=${signatures.size}`);
    expect(sequence).toBe(1024);
    expect(signatures.size).toBe(sequence);
    expect({ unreadable, firstFailure }).toEqual({ unreadable: 0, firstFailure: undefined });
  }, 30_000);

  it('preserves auth, parse, project, idempotency-key and graph validation before writes', async () => {
    fault.enabled = true;
    const input = fixture();
    const writes = watchWrites();
    const operation = input.body.operationId;

    await expectError(await POST(postRequest(input, { cookie: '' })), 401, errorEnvelope(
      401, 'UNAUTHENTICATED_CLEAR_SCREEN',
      'Authentication required (signed session cookie missing)', null,
    ));
    await expectError(await POST(postRequest(input, {}, '{')), 422, errorEnvelope(
      422, invalidGraphCode, 'Invalid JSON request body', null,
    ));
    await expectError(await POST(postRequest(input, {}, JSON.stringify({
      ...input.body, totalBudgetCapCents: -1,
    }))), 422, errorEnvelope(422, invalidGraphCode, expect.any(String), null));
    await expectError(await POST(postRequest(input, {}, JSON.stringify({
      ...input.body, projectId: 'proj_synth_pilot_b',
    }))), 404, { code: 'NOT_FOUND', message: 'Resource not found' });
    await expectError(await POST(postRequest(input, { 'idempotency-key': ' ' })), 400, errorEnvelope(
      400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required for mutation requests', null,
    ));
    await expectError(await POST(postRequest(input, {}, JSON.stringify({
      ...input.body, allowRecursion: true,
    }))), 422, errorEnvelope(
      422, invalidGraphCode, 'S1 work graph forbids recursion (allowRecursion must be false)', operation,
    ));
    expect(writes.save).not.toHaveBeenCalled();
    expect(writes.record).not.toHaveBeenCalled();
    expect(runtime.workGraphs.has(input.body.workItemId)).toBe(false);
  });

  it('keeps changed-parameter and existing-work-item conflicts free of writes', async () => {
    const input = fixture();
    const writes = watchWrites();
    const created = await POST(postRequest(input));
    expect(created.status).toBe(201);

    await expectError(await POST(postRequest(input, {}, JSON.stringify({
      ...input.body, totalBudgetCapCents: input.body.totalBudgetCapCents + 1,
    }))), 409, errorEnvelope(
      409, conflictCode, 'Idempotency-Key was previously used with different request parameters or scope',
      input.body.operationId,
    ));
    await expectError(await POST(postRequest(input, {
      'idempotency-key': randomUUID(),
      'x-operation-id': 'operation_r9g_duplicate',
    })), 409, errorEnvelope(
      409, conflictCode, 'Work item "wi_r9g_0" already exists', 'operation_r9g_duplicate',
    ));
    expect(writes.save).toHaveBeenCalledTimes(1);
    expect(writes.record).toHaveBeenCalledTimes(1);
  });

  it('does not record or retry when the graph write throws', async () => {
    const input = fixture();
    const writes = watchWrites();
    writes.save.mockImplementationOnce(() => { throw new Error('synthetic graph write failure'); });

    await expectError(await POST(postRequest(input)), 422, errorEnvelope(
      422, invalidGraphCode, 'synthetic graph write failure', input.body.operationId,
    ));
    expect(writes.save).toHaveBeenCalledTimes(1);
    expect(writes.record).not.toHaveBeenCalled();
    expect(runtime.workGraphs.has(input.body.workItemId)).toBe(false);
  });

  it('preserves the committed graph and reports an idempotency-store failure without retry', async () => {
    fault.enabled = true;
    const input = fixture();
    const writes = watchWrites();
    writes.record.mockImplementationOnce(() => { throw new Error('synthetic idempotency write failure'); });

    await expectError(await POST(postRequest(input)), 422, errorEnvelope(
      422, invalidGraphCode, 'synthetic idempotency write failure', input.body.operationId,
    ));
    expect(writes.save).toHaveBeenCalledTimes(1);
    expect(writes.record).toHaveBeenCalledTimes(1);
    expect(runtime.workGraphs.get(input.body.workItemId)).toEqual(input.expected.data.workItem);
  });
});
