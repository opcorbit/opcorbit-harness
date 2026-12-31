import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../../../app/api/v1/reminders/route';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { RuntimeState } from '@/http';
import { resetRemindersP9Service } from '@/orchestration/reminders-p9';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let runtime: RuntimeState;
let invalidateOriginalAfterCloneRead = false;

vi.mock('@/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/http')>(),
  getRuntimeState: () => runtime,
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();

  class FaultInjectableNextResponse extends actual.NextResponse {
    static override json<JsonBody>(body: JsonBody, init?: ResponseInit) {
      const response = actual.NextResponse.json(body, init);
      if (invalidateOriginalAfterCloneRead) {
        const cloneResponse = response.clone.bind(response);
        response.clone = () => {
          const clone = cloneResponse();
          const readClone = clone.json.bind(clone);
          clone.json = async () => {
            const value: unknown = await readClone();
            // Model GC disturbing the original stream once its clone has delivered JSON.
            if (!response.bodyUsed) await response.arrayBuffer();
            return value;
          };
          return clone;
        };
      }
      return response;
    }
  }

  return { ...actual, NextResponse: FaultInjectableNextResponse };
});

const routeUrl = 'https://r9q.invalid/api/v1/reminders';
const actorId = 'approver_a';
const projectId = 'proj_synth_pilot_a';
const firstRequestId = 'r9q-first';
const replayRequestId = 'r9q-replay';

let service: ReturnType<typeof resetRemindersP9Service>;
let authHeaders: Record<string, string>;

beforeEach(() => {
  invalidateOriginalAfterCloneRead = false;
  runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  service = resetRemindersP9Service();
  authHeaders = createSignedAuthHeaders(actorId, {}, runtime);
});

function postRaw(body: string, headers: Record<string, string>) {
  return POST(new Request(routeUrl, { method: 'POST', headers, body }));
}

function jsonHeaders(status: number, requestId: string, version: number, replay = false) {
  return {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json',
      etag: `"v${version}"`,
      'x-request-id': requestId,
      ...(replay ? { 'x-idempotency-replayed': 'true' } : {}),
    },
  };
}

function expectResponse(response: Response, expected: ReturnType<typeof jsonHeaders>) {
  expect(response.status).toBe(expected.status);
  expect(Object.fromEntries(response.headers)).toEqual(expected.headers);
}

type Mutation = {
  payload: { action: string; [key: string]: unknown };
  status: 200 | 201;
  expectedData: Record<string, unknown>;
};

async function checkMutation(
  mutation: Mutation,
  version: number,
  recordWrite: ReturnType<typeof spyOnRecord>,
) {
  const operationId = randomUUID();
  const headers = {
    ...authHeaders,
    'idempotency-key': randomUUID(),
    'if-match': `"v${version - 1}"`,
    'x-operation-id': operationId,
    'x-request-id': firstRequestId,
  };
  const expectedEnvelope = {
    ok: true,
    status: mutation.status,
    requestId: firstRequestId,
    operationId,
    meta: {
      workRev: version,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: 1,
      controlEpoch: 1,
      allowedActions: ['advance_stage', 'trigger_due', 'disable'],
      blockingReasons: [],
    },
  };
  const rawBody = JSON.stringify(mutation.payload);
  const writesBefore = recordWrite.mock.calls.length;
  const first = await postRaw(rawBody, headers);
  expectResponse(first, jsonHeaders(mutation.status, firstRequestId, version));
  expect(service.getTenantVersion(runtime.tenant.tenantId)).toBe(version);
  expect(recordWrite).toHaveBeenCalledTimes(writesBefore + 1);

  const alreadyUsed = first.bodyUsed;
  const firstRead = await first.json().then(
    (body: unknown) => ({ ok: true as const, body }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const replay = await postRaw(rawBody, { ...headers, 'x-request-id': replayRequestId });
  expectResponse(replay, jsonHeaders(mutation.status, replayRequestId, version, true));
  expect(replay.bodyUsed).toBe(false);
  const replayBody: unknown = await replay.json();
  expect(replayBody).toMatchObject({ ...expectedEnvelope, data: mutation.expectedData });
  expect(recordWrite.mock.lastCall?.[0]).toMatchObject({
    status: mutation.status,
    etagVersion: version,
    body: replayBody,
  });
  expect(recordWrite).toHaveBeenCalledTimes(writesBefore + 1);
  expect(service.getTenantVersion(runtime.tenant.tenantId)).toBe(version);

  if (firstRead.ok) {
    expect(alreadyUsed).toBe(false);
    expect(firstRead.body).toStrictEqual(replayBody);
    return true;
  }

  expect(alreadyUsed).toBe(true);
  expect(firstRead.error).toBeInstanceOf(TypeError);
  return false;
}

function spyOnRecord() {
  return vi.spyOn(runtime, 'recordIdempotency');
}

function reminderCase(index: number) {
  const periodic = (index & 1) !== 0;
  const denied = (index & 2) !== 0;
  const verified = (index & 4) !== 0;
  const bypassRequested = (index & 8) !== 0;
  const slot = index >>> 4;
  const scheduleKind = periodic ? 'periodic_review' : 'one_shot';
  const dueAt = new Date(Date.UTC(2032, 0, 5, 0, slot * 15)).toISOString();
  const cronOrRule = periodic ? `${(slot % 4) * 15} ${slot >>> 2} * * 1` : null;
  const pushPermission = denied ? 'denied' : 'granted';
  const payload = {
    action: 'create_reminder',
    reminderId: `rem_r9q_${index}`,
    title: '复核库存 📦',
    body: '逐项核对\n确认后记录 "已复核"',
    dueAt,
    scheduleKind,
    cronOrRule,
    manualPathVerified: verified,
    pushChannelRequested: true,
    pushPermission,
    quietHoursBypassRequested: bypassRequested,
  };
  const failureReasons = [
    ...(denied ? [{ code: 'PUSH_PERMISSION_DENIED' }] : []),
    ...(bypassRequested ? [{ code: 'QUIET_HOURS_BYPASS_UNAPPROVED' }] : []),
  ];
  const expectedData = {
    reminder: {
      reminderId: payload.reminderId,
      projectId,
      recipientActorId: actorId,
      title: '复核库存 📦',
      body: '逐项核对\n确认后记录 "已复核"',
      dueAt,
      scheduleKind,
      cronOrRule,
      manualPathVerified: verified,
      internalInboxFirst: true,
      pushPermission,
      quietHoursBypassRequested: bypassRequested,
      quietHoursBypassApproved: false,
      silentFallbackUsed: false,
      failureReasons,
      audit: { currentStage: 'generated' },
      channels: {
        ios_push: {
          deliveryEvidenceStatus: denied ? 'blocked' : 'unknown',
          blockReason: denied ? 'PUSH_PERMISSION_DENIED' : null,
        },
      },
    },
  };
  return {
    mutation: { payload, status: 201, expectedData } satisfies Mutation,
    semantics: JSON.stringify([dueAt, scheduleKind, cronOrRule, pushPermission, verified, bypassRequested]),
  };
}

function additionalMutations(): Mutation[] {
  const option = (optionId: string, cost: number, quality: number) => ({
    optionId,
    title: '合成候选',
    evidence: ['合成测试记录'],
    assumptions: ['供应稳定'],
    counterExamples: [{
      counterExampleId: 'supply_shift',
      raisedByRole: 'reviewer',
      claimChallenged: '供应稳定',
      counterEvidence: '模拟供应中断',
      severity: 'medium',
    }],
    minimumValidationAction: '复核库存清单',
    criteriaScores: { cost, quality },
  });
  return [
    {
      payload: {
        action: 'register_waiting_question',
        waitingItemId: 'wait_r9q',
        workItemId: 'work_r9q',
        branchId: 'branch_r9q',
        recipientActorId: actorId,
        sharedQuestionKey: 'stock_check',
        questionPrompt: '供应是否稳定？',
        requiresIndependentApproval: false,
        grantApprovalEpoch: 3,
        currentApprovalEpoch: 3,
        grantExpiresAt: new Date(
          Date.now() + 24 * 60 * 60 * 1000,
        ).toISOString(),
      },
      status: 201,
      expectedData: {
        waitingQuestion: {
          waitingItemId: 'wait_r9q', projectId, questionPrompt: '供应是否稳定？',
          status: 'waiting', answerText: null,
        },
      },
    },
    {
      payload: { action: 'submit_shared_answer', sharedQuestionKey: 'stock_check', answerText: '模拟核对完成' },
      status: 200,
      expectedData: {
        answerResult: {
          sharedQuestionKey: 'stock_check',
          singleExecutionAuthority: true,
          resolvedWaitingItemIds: ['wait_r9q'],
          stillWaitingItemIds: [],
          receipts: [{ waitingItemId: 'wait_r9q', answeredByActorId: actorId }],
        },
      },
    },
    {
      payload: {
        action: 'create_decision_analysis',
        analysisId: 'dec_r9q',
        title: '合成采购决定',
        weights: { cost: 1, quality: 0 },
        options: [option('low_cost', 10, 2), option('high_quality', 2, 10)],
      },
      status: 201,
      expectedData: {
        decisionAnalysis: {
          analysisId: 'dec_r9q', projectId, status: 'comparing',
          zone: 'candidate_only', sourceWriteAllowed: false,
          rankedOptions: [
            { optionId: 'low_cost', rank: 1 },
            { optionId: 'high_quality', rank: 2 },
          ],
        },
      },
    },
    {
      payload: { action: 'reweight_decision', analysisId: 'dec_r9q', newWeights: { cost: 0, quality: 1 } },
      status: 200,
      expectedData: {
        decisionAnalysis: {
          analysisId: 'dec_r9q', version: 2, weights: { cost: 0, quality: 1 },
          rankedOptions: [
            { optionId: 'high_quality', rank: 1 },
            { optionId: 'low_cost', rank: 2 },
          ],
        },
      },
    },
    {
      payload: {
        action: 'defer_decision', analysisId: 'dec_r9q',
        revisitCondition: '补齐合成证据后复核', revisitDueAt: '2032-02-01T00:00:00.000Z',
      },
      status: 200,
      expectedData: {
        decisionAnalysis: {
          analysisId: 'dec_r9q', version: 3, status: 'deferred',
          revisitCondition: '补齐合成证据后复核', revisitDueAt: '2032-02-01T00:00:00.000Z',
        },
      },
    },
  ];
}

describe('R9Q reminders route receipts', () => {
  it('returns readable first receipts and replays with ordinary responses', async () => {
    const recordWrite = spyOnRecord();
    let version = 1;
    for (const mutation of [reminderCase(15).mutation, ...additionalMutations()]) {
      expect(await checkMutation(mutation, ++version, recordWrite)).toBe(true);
    }
    const response = await GET(new Request(routeUrl, { headers: authHeaders }));
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBe('"v7"');
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { reminders: [{ reminderId: 'rem_r9q_15' }], decisionAnalyses: [{ status: 'deferred' }] },
    });
  });

  it('keeps the first receipt readable after each write when reading a clone would invalidate its original', async () => {
    invalidateOriginalAfterCloneRead = true;
    const recordWrite = spyOnRecord();
    const semanticInputs = new Set<string>();
    const semanticExpectations = new Set<string>();
    const unreadableByAction: Record<string, number> = {};
    let version = 1;

    async function check(mutation: Mutation) {
      if (!await checkMutation(mutation, ++version, recordWrite)) {
        const { action } = mutation.payload;
        unreadableByAction[action] = (unreadableByAction[action] ?? 0) + 1;
      }
    }

    for (let index = 0; index < 1024; index++) {
      const { mutation, semantics } = reminderCase(index);
      semanticInputs.add(semantics);
      const { reminder } = mutation.expectedData;
      const { reminderId: _id, ...expected } = reminder;
      semanticExpectations.add(JSON.stringify(expected));
      await check(mutation);
    }

    for (const mutation of additionalMutations()) await check(mutation);

    expect(semanticInputs.size).toBe(1024);
    expect(semanticExpectations.size).toBe(1024);
    console.info(`R9Q_CASES=${semanticInputs.size}`);
    expect(unreadableByAction).toStrictEqual({});
  }, 30_000);

  it('preserves validation, write rejection and replay conflicts', async () => {
    const recordWrite = spyOnRecord();
    const payload = reminderCase(0).mutation.payload;
    const body = JSON.stringify(payload);
    const operationId = randomUUID();
    const headers = {
      ...authHeaders,
      'x-request-id': firstRequestId,
      'x-operation-id': operationId,
      'idempotency-key': randomUUID(),
      'if-match': '"v1"',
    };

    async function expectError(
      response: Response, status: number, code: string, details: Record<string, unknown> = {},
    ) {
      expect(response.status).toBe(status);
      expect(Object.fromEntries(response.headers)).toEqual({
        'cache-control': 'no-store',
        'content-type': status === 404 ? 'application/json; charset=utf-8' : 'application/json',
        'x-request-id': firstRequestId,
      });
      expect(await response.json()).toMatchObject({ code, ...details });
    }

    await expectError(
      await postRaw(body, { 'x-request-id': firstRequestId }),
      401, 'UNAUTHENTICATED_CLEAR_SCREEN', { clearClientCache: true },
    );
    await expectError(
      await postRaw('{', headers), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      { message: 'Invalid JSON request body', operationId: null },
    );
    await expectError(
      await postRaw(JSON.stringify({ ...payload, title: '' }), headers),
      422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    );
    await expectError(
      await postRaw(JSON.stringify({ ...payload, projectId: 'proj_synth_pilot_b' }), headers),
      404, 'NOT_FOUND', { message: 'Resource not found' },
    );
    await expectError(
      await postRaw(body, { ...headers, 'idempotency-key': '' }),
      400, 'IDEMPOTENCY_KEY_REQUIRED', { operationId },
    );
    await expectError(
      await postRaw(body, { ...headers, 'if-match': '' }),
      412, 'PRECONDITION_REQUIRED', { operationId },
    );
    for (const mismatch of ['W/"v1"', '"v2"']) {
      await expectError(
        await postRaw(body, { ...headers, 'if-match': mismatch }),
        412, 'PRECONDITION_VERSION_MISMATCH', { operationId },
      );
    }
    const mutationGuard = vi.spyOn(runtime, 'assertMutationAllowedSync');
    mutationGuard.mockImplementationOnce(() => {
      throw new ControlRevocationError('REVOKED', 'Synthetic revoked session', {
        partitionKey: 'r9q', expectedEpoch: 1, observedEpoch: 2, heartbeatAgeMs: 0,
      });
    });
    await expectError(
      await postRaw(body, headers), 409, 'CONTROL_EPOCH_STALE',
      { message: 'Synthetic revoked session', operationId },
    );
    await expectError(
      await postRaw(JSON.stringify({ ...payload, dueAt: 'not-a-date' }), headers),
      422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      { message: 'INVALID_TIMESTAMP: dueAt must be a valid ISO-8601 timestamp', operationId },
    );
    expect(recordWrite).not.toHaveBeenCalled();
    expect(service.getTenantVersion(runtime.tenant.tenantId)).toBe(1);

    expect((await postRaw(body, headers)).status).toBe(201);
    await expectError(
      await postRaw(JSON.stringify({ ...payload, body: '改用另一份合成说明' }), headers),
      409, 'CONFLICT_PARAMS_OR_INVALIDATED', { operationId },
    );
    await expectError(
      await postRaw(JSON.stringify({ ...payload, title: '改用另一份标题' }), {
        ...headers, 'idempotency-key': randomUUID(),
      }),
      409, 'CONFLICT_PARAMS_OR_INVALIDATED', { operationId },
    );
    expect(recordWrite).toHaveBeenCalledTimes(1);
    expect(service.getTenantVersion(runtime.tenant.tenantId)).toBe(2);
  });

  it('reports idempotency record errors without retrying the completed mutation', async () => {
    const recordWrite = spyOnRecord().mockImplementationOnce(() => {
      throw new Error('Synthetic receipt store failure');
    });
    const create = vi.spyOn(service, 'createReminder');
    const response = await postRaw(JSON.stringify(reminderCase(0).mutation.payload), {
      ...authHeaders,
      'x-request-id': firstRequestId,
      'idempotency-key': randomUUID(),
      'if-match': '"v1"',
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Synthetic receipt store failure',
    });
    expect(recordWrite).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(service.getTenantVersion(runtime.tenant.tenantId)).toBe(2);
  });
});
