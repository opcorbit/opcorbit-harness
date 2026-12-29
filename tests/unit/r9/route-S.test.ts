import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffTarget } from '@contracts/handoff-r0';
import { resetReconciliationService } from '@/domain/reconciliation';
import { resetRuntimeState } from '@/http';
import { GET, POST } from '../../../app/api/v1/reconciliation/handoffs/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const fault = vi.hoisted(() => ({ enabled: false, disturbed: 0 }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();

  function instrument(response: Response) {
    if (!fault.enabled) return;

    // Model the GC-dependent failure on this instance only, after a real clone is read.
    const cloneResponse = response.clone.bind(response);
    response.clone = () => {
      const clone = cloneResponse();
      const readClone = clone.json.bind(clone);
      clone.json = async () => {
        const body: unknown = await readClone();
        if (!response.bodyUsed) await response.arrayBuffer();
        fault.disturbed += 1;
        return body;
      };
      return clone;
    };
  }

  return {
    ...actual,
    NextResponse: class extends actual.NextResponse {
      constructor(...args: ConstructorParameters<typeof actual.NextResponse>) {
        super(...args);
        instrument(this);
      }

      static override json<T>(body: T, init?: ResponseInit) {
        const response = actual.NextResponse.json(body, init);
        instrument(response);
        return response;
      }
    },
  };
});

const route = 'http://synthetic.invalid/api/v1/reconciliation/handoffs';
const tenantId = 'tenant_synth_001';
const actorId = 'single_sme_owner';
const createdAt = '2026-12-28T10:00:00.000Z';
const returnedAt = '2026-12-28T11:00:00.000Z';
const alignedUsIds = ['US-126', 'US-139'];

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function handoffCase(index: number) {
  const sourceVersion = (index & 7) + 1;
  const approvalVersion = ((index >> 3) & 3) + 1;
  const layout = (index >> 5) & 3;
  const attemptAutoExternalDispatch = (index & 128) !== 0;
  const currentReturn = (index & 256) !== 0;
  const narrowCoverage = (index & 512) !== 0;
  const handoffGroupId = `hg_synth_${index}`;
  const requiredReturnFields = currentReturn ? ['summary', 'evidence'] : ['summary'];
  const threadTarget = {
    targetRoleLabel: '架构评审',
    targetKind: 'in_product_thread',
    targetThreadId: 'thr_design',
    gateId: 'gate_design',
    returnLocation: '/synthetic/design',
    requiredReturnFields,
  } satisfies HandoffTarget;
  const manualTarget = {
    ...threadTarget,
    targetRoleLabel: '外部草稿',
    targetKind: 'manual_external_draft',
    targetThreadId: 'thr_manual',
    gateId: 'gate_manual',
    returnLocation: '/synthetic/manual',
  } satisfies HandoffTarget;
  const targets = [
    [threadTarget],
    [manualTarget],
    [threadTarget, manualTarget],
    [manualTarget, threadTarget],
  ][layout]!;
  const target = targets[0]!;
  const sharedExcerptText = narrowCoverage ? '单项决议 · 🧪' : '结论与待核项 · 合成';
  const dispatch = {
    action: 'dispatch',
    operationId: `op_dispatch_${index}`,
    handoffGroupId,
    projectId: 'proj_synth_pilot_a',
    workItemId: 'wi_synth',
    sourceThreadId: 'thr_source',
    sourceVersion,
    approvalVersion,
    explicitlyAuthorized: true,
    alignedUsIds,
    sharedExcerptText,
    targets,
    attemptAutoExternalDispatch,
    syntheticOnly: true,
    createdAt,
  };
  const recordReturn = {
    action: 'record_return',
    handoffGroupId,
    handoffId: `hof_${digest(`${handoffGroupId}:${target.targetThreadId}:0`).slice(0, 12)}`,
    gateId: target.gateId,
    targetThreadId: target.targetThreadId,
    returnedForSourceVersion: currentReturn ? sourceVersion : sourceVersion + 1,
    returnPayloadDigest: digest(narrowCoverage ? '单项回稿' : '完整回稿'),
    returnLocation: target.returnLocation,
    coveredUsIds: narrowCoverage ? ['US-126'] : alignedUsIds,
    syntheticOnly: true,
    returnedAt,
  };

  return {
    dispatch,
    recordReturn,
    returnOperationId: `op_return_${index}`,
    semanticKey: JSON.stringify([
      sourceVersion, approvalVersion, targets.map(({ targetKind }) => targetKind),
      attemptAutoExternalDispatch, requiredReturnFields, sharedExcerptText,
      recordReturn.returnedForSourceVersion, recordReturn.coveredUsIds,
    ]),
    expectedDispatchStatus: layout === 1 ? 'draft_only' : 'dispatched_pending_returns',
    expectedAutoDispatchBlocked: layout !== 0 && attemptAutoExternalDispatch,
    expectedReturnStatus: !currentReturn
      ? 'version_conflict_detected'
      : layout < 2 ? 'all_acknowledged' : 'partial_pending',
    expectedGateUnlocked: currentReturn,
  };
}

function request(body: unknown, headers: HeadersInit = {}) {
  return new Request(route, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function headersFor(
  auth: Record<string, string>,
  requestId: string,
  key: string,
  version: number,
  operationId?: string,
) {
  return {
    ...auth,
    'x-request-id': requestId,
    'Idempotency-Key': key,
    'If-Match': `"v${version}"`,
    ...(operationId ? { 'x-operation-id': operationId } : {}),
  };
}

type State = {
  service: ReturnType<typeof resetReconciliationService>;
  runtime: ReturnType<typeof resetRuntimeState>;
  auth: Record<string, string>;
};

type Receipt = {
  status: 200 | 201;
  operationId: string;
  allowedAction: string;
  data: Record<string, unknown>;
};

async function checkReceipt(
  { service, runtime }: State,
  payload: unknown,
  headers: ReturnType<typeof headersFor>,
  priorVersion: number,
  expected: Receipt,
) {
  const version = priorVersion + 1;
  const requestId = headers['x-request-id'];
  const first = await POST(request(payload, headers));
  expect(service.getTenantVersion(tenantId)).toBe(version);
  expect(first.status).toBe(expected.status);
  const commonHeaders = {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: `"v${version}"`,
  };
  expect(Object.fromEntries(first.headers)).toEqual({
    ...commonHeaders,
    'x-request-id': requestId,
  });

  const bodyUsed = first.bodyUsed;
  const firstRead = await first.json().then(
    (body: unknown) => ({ ok: true as const, body }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  // A retry uses the original stale If-Match and a new request ID.
  const replay = await POST(request(payload, { ...headers, 'x-request-id': 'req_retry' }));
  expect(service.getTenantVersion(tenantId)).toBe(version);
  expect(replay.status).toBe(expected.status);
  expect(Object.fromEntries(replay.headers)).toEqual({
    ...commonHeaders,
    'x-idempotency-replayed': 'true',
  });
  const replayBody: unknown = await replay.json();
  expect(replayBody).toEqual({
    ok: true,
    status: expected.status,
    requestId,
    operationId: expected.operationId,
    meta: {
      workRev: version,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: runtime.getTenantPolicyEpoch(tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(tenantId, null),
      allowedActions: [expected.allowedAction],
      blockingReasons: [],
    },
    data: expected.data,
  });

  // The changed key exercises lookup by operation ID as well as by the original key.
  const alternate = await POST(request(payload, {
    ...headers, 'Idempotency-Key': randomUUID(),
  }));
  expect(alternate.headers.get('x-idempotency-replayed')).toBe('true');
  expect(alternate.status).toBe(expected.status);
  expect(await alternate.json()).toEqual(replayBody);
  expect(service.getTenantVersion(tenantId)).toBe(version);

  if (!firstRead.ok) {
    return `first ${expected.status} body read failed after write and replay (bodyUsed=${bodyUsed}): ${String(firstRead.error)}`;
  }
  expect(bodyUsed, 'first response has an unread body').toBe(false);
  expect(firstRead.body).toEqual(replayBody);

  return undefined;
}

async function checkWorkflow(state: State, example: ReturnType<typeof handoffCase>) {
  const {
    dispatch, recordReturn, returnOperationId, expectedDispatchStatus,
    expectedAutoDispatchBlocked, expectedReturnStatus, expectedGateUnlocked,
  } = example;
  const version = state.service.getTenantVersion(tenantId);
  const dispatchHeaders = headersFor(state.auth, 'req_dispatch', randomUUID(), version);
  const expectedLedger = {
    handoffGroupId: dispatch.handoffGroupId,
    sourceVersion: dispatch.sourceVersion,
    approvalVersion: dispatch.approvalVersion,
    sharedExcerptDigest: digest(dispatch.sharedExcerptText),
    externalAutoDispatchBlocked: expectedAutoDispatchBlocked,
    externalWriteExecuted: false,
    createdAt,
    alignedUsIds,
  };
  const failures = [];
  const dispatchFailure = await checkReceipt(
    state, dispatch, dispatchHeaders, version, {
      status: 201,
      operationId: dispatch.operationId,
      allowedAction: 'record_handoff_return',
      data: {
        ledger: expect.objectContaining({
          ...expectedLedger,
          overallStatus: expectedDispatchStatus,
          allTargetsCompleted: false,
          returns: [],
          updatedAt: createdAt,
          targets: dispatch.targets.map((target) => {
            const manual = target.targetKind === 'manual_external_draft';
            return expect.objectContaining({
              ...target,
              manualDraftOnly: manual,
              externalSendExecuted: false,
              receipt: expect.objectContaining({
                deliveryStatus: manual ? 'draft_only' : 'dispatched',
                sourceVersionAtDispatch: dispatch.sourceVersion,
                observedAt: createdAt,
              }),
            });
          }),
        }),
      },
    },
  );
  if (dispatchFailure) failures.push(dispatchFailure);

  const returnHeaders = headersFor(state.auth, 'req_return', randomUUID(), version + 1, returnOperationId);
  const receipt = expect.objectContaining({
    handoffId: recordReturn.handoffId,
    gateId: recordReturn.gateId,
    targetThreadId: recordReturn.targetThreadId,
    returnedForSourceVersion: recordReturn.returnedForSourceVersion,
    currentSourceVersion: dispatch.sourceVersion,
    returnPayloadDigest: recordReturn.returnPayloadDigest,
    returnLocation: recordReturn.returnLocation,
    unlocksGate: expectedGateUnlocked,
    acceptedByActorId: expectedGateUnlocked ? actorId : null,
    returnedAt,
  });
  const returnFailure = await checkReceipt(
    state, recordReturn, returnHeaders, version + 1, {
      status: 200,
      operationId: returnOperationId,
      allowedAction: 'view_handoff_alignment',
      data: {
        ledger: expect.objectContaining({
          ...expectedLedger,
          overallStatus: expectedReturnStatus,
          allTargetsCompleted: expectedReturnStatus === 'all_acknowledged',
          returns: [receipt],
          updatedAt: returnedAt,
          alignmentMatrix: alignedUsIds.map((usId) => {
            const covered = expectedGateUnlocked && recordReturn.coveredUsIds.includes(usId);
            const labels = dispatch.targets.map(({ targetRoleLabel }) => targetRoleLabel);
            return {
              usId,
              coveredByTargets: covered ? labels.slice(0, 1) : [],
              pendingTargets: covered ? labels.slice(1) : labels,
              versionMatched: expectedGateUnlocked,
            };
          }),
        }),
        handoffReturn: receipt,
      },
    },
  );
  if (returnFailure) failures.push(returnFailure);

  const priorDispatch = await POST(request(dispatch, dispatchHeaders));
  expect(priorDispatch.headers.get('etag')).toBe(`"v${version + 1}"`);
  expect(priorDispatch.headers.get('x-idempotency-replayed')).toBe('true');
  expect(await priorDispatch.json()).toMatchObject({
    data: { ledger: { returns: [], overallStatus: expectedDispatchStatus } },
  });
  expect(state.service.getTenantVersion(tenantId)).toBe(version + 2);
  return failures;
}

describe('R9S handoff receipts', () => {
  let state: State;

  beforeEach(() => {
    fault.enabled = false;
    fault.disturbed = 0;
    const service = resetReconciliationService();
    const runtime = resetRuntimeState({ authSecret: randomBytes(32).toString('hex') });
    state = { service, runtime, auth: createSignedAuthHeaders(actorId, {}, runtime) };
  });

  it('matches the normal first response and replays without fault injection', async () => {
    expect(await checkWorkflow(state, handoffCase(0))).toEqual([]);
    expect(await checkWorkflow(state, handoffCase(1023))).toEqual([]);
  });

  it('disturbs only the original of the cloned and read response in the fault model', async () => {
    fault.enabled = true;
    const original = NextResponse.json({ synthetic: 'response' });
    const separate = NextResponse.json({ synthetic: 'separate' });
    expect(original.bodyUsed).toBe(false);
    expect(await original.clone().json()).toEqual({ synthetic: 'response' });
    expect(original.bodyUsed).toBe(true);
    await expect(original.json()).rejects.toThrow(TypeError);
    expect(await separate.json()).toEqual({ synthetic: 'separate' });
    expect(fault.disturbed).toBe(1);
  });

  it('keeps both first receipts readable after the writes even under the clone-read fault', async () => {
    fault.enabled = true;
    const dispatchWrite = vi.spyOn(state.service, 'dispatchHandoff');
    const returnWrite = vi.spyOn(state.service, 'recordHandoffReturn');
    const idemWrite = vi.spyOn(state.runtime, 'recordIdempotency');
    const semanticCases = new Set<string>();
    const firstReadFailures = new Set<string>();
    for (let index = 0; index < 1024; index += 1) {
      const example = handoffCase(index);
      semanticCases.add(example.semanticKey);
      for (const failure of await checkWorkflow(state, example)) {
        firstReadFailures.add(failure);
      }
    }
    expect(semanticCases.size).toBe(1024);
    console.log(`R9S_CASES=${semanticCases.size}`);
    console.log(`R9S_DISTURBED=${fault.disturbed}`);
    expect(dispatchWrite).toHaveBeenCalledTimes(semanticCases.size);
    expect(returnWrite).toHaveBeenCalledTimes(semanticCases.size);
    expect(idemWrite).toHaveBeenCalledTimes(2 * semanticCases.size);
    expect([...firstReadFailures]).toEqual([]);
  }, 90_000);

  it('preserves read and error paths without writing or recording rejected requests', async () => {
    fault.enabled = true;
    const { dispatch, recordReturn, returnOperationId } = handoffCase(0);
    const { auth, service, runtime } = state;
    const idemWrite = vi.spyOn(runtime, 'recordIdempotency');
    const headers = headersFor(auth, 'req_errors', randomUUID(), 1);
    const returnHeaders = headersFor(auth, 'req_missing', randomUUID(), 1, returnOperationId);
    const missingKey = new Headers(headers);
    missingKey.delete('Idempotency-Key');
    const unauthenticated = new Headers(headers);
    unauthenticated.delete('cookie');
    const checkError = async (
      body: unknown, inputHeaders: HeadersInit, status: number, code: string,
    ) => {
      const response = await POST(request(body, inputHeaders));
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-idempotency-replayed')).toBeNull();
      expect(await response.json()).toMatchObject({ code });
    };
    await checkError(dispatch, unauthenticated, 401, 'UNAUTHENTICATED_CLEAR_SCREEN');
    await checkError('{', headers, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH');
    await checkError({ ...dispatch, syntheticOnly: false }, headers, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH');
    await checkError({ ...dispatch, operationId: undefined }, headers, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH');
    await checkError(dispatch, missingKey, 400, 'IDEMPOTENCY_KEY_REQUIRED');
    await checkError(dispatch, { ...headers, 'If-Match': 'W/"v1"' }, 412, 'PRECONDITION_VERSION_MISMATCH');
    await checkError(dispatch, { ...headers, 'If-Match': '"v9"' }, 412, 'PRECONDITION_VERSION_MISMATCH');
    await checkError({ ...dispatch, explicitlyAuthorized: false }, headers, 403, 'FORBIDDEN_ACTION');
    const missing = await POST(request(recordReturn, returnHeaders));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-request-id')).toBe('req_missing');
    expect(await missing.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');
    expect(service.getTenantVersion(tenantId)).toBe(1);
    expect(idemWrite).not.toHaveBeenCalled();

    const first = await POST(request(dispatch, headers));
    expect(first.status).toBe(201);
    await checkError({ ...dispatch, approvalVersion: 8 }, headers, 409, 'CONFLICT_PARAMS_OR_INVALIDATED');
    await checkError({ ...dispatch, operationId: 'op_duplicate' }, {
      ...headers, 'Idempotency-Key': randomUUID(), 'If-Match': '"v2"',
    }, 409, 'CONFLICT_PARAMS_OR_INVALIDATED');
    const list = await GET(new Request(route, { headers: auth }));
    expect(list.status).toBe(200);
    expect(list.headers.get('etag')).toBe('"v2"');
    expect(await list.json()).toMatchObject({
      data: { count: 1, handoffs: [{ handoffGroupId: dispatch.handoffGroupId }] },
    });
    expect(service.getTenantVersion(tenantId)).toBe(2);
    expect(idemWrite).toHaveBeenCalledTimes(1);
  });

  it('maps receipt-store errors without retrying either domain write', async () => {
    fault.enabled = true;
    const { dispatch, recordReturn, returnOperationId } = handoffCase(0);
    const { auth, service, runtime } = state;
    const writes = [
      { body: dispatch, operationId: dispatch.operationId },
      { body: recordReturn, operationId: returnOperationId },
    ];
    const dispatchWrite = vi.spyOn(service, 'dispatchHandoff');
    const returnWrite = vi.spyOn(service, 'recordHandoffReturn');
    const idemWrite = vi.spyOn(runtime, 'recordIdempotency');
    for (const { body, operationId } of writes) {
      const version = service.getTenantVersion(tenantId);
      const headers = headersFor(auth, 'req_store_error', randomUUID(), version, operationId);
      idemWrite.mockImplementationOnce(() => { throw new Error('Synthetic receipt-store failure'); });
      const failure = await POST(request(body, headers));
      expect(failure.status).toBe(422);
      expect(await failure.json()).toEqual({
        ok: false,
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Synthetic receipt-store failure',
        requestId: 'req_store_error',
        operationId,
        clearClientCache: false,
      });
      expect(service.getTenantVersion(tenantId)).toBe(version + 1);
      const repeated = await POST(request(body, headers));
      expect(repeated.status).toBe(412);
      expect(repeated.headers.get('x-idempotency-replayed')).toBeNull();
      expect(service.getTenantVersion(tenantId)).toBe(version + 1);
    }
    expect(dispatchWrite).toHaveBeenCalledTimes(1);
    expect(returnWrite).toHaveBeenCalledTimes(1);
    expect(idemWrite).toHaveBeenCalledTimes(2);
  });
});
