import { randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../../../app/api/v1/conversations/[id]/switch-model/route';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import type { LeafTurnUsageReceipt } from '@/domain/conversations';
import {
  CorePersistenceUnavailableError,
  resetRuntimeState,
  withCorePersistenceTransaction,
  type CorePersistenceTx,
  type RuntimeState,
} from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const fault = vi.hoisted(() => ({ disturbAfterCloneRead: false }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    NextResponse: class extends actual.NextResponse {
      static override json<Body>(body: Body, init?: ResponseInit) {
        const response = actual.NextResponse.json(body, init);
        if (fault.disturbAfterCloneRead) {
          const clone = response.clone.bind(response);
          response.clone = () => {
            const copy = clone();
            const readJson = copy.json.bind(copy);
            copy.json = async () => {
              const value: unknown = await readJson();
              // Deterministically reproduce the original stream's disturbance on this instance.
              await response.text();
              return value;
            };
            return copy;
          };
        }
        return response;
      }
    },
  };
});

vi.mock('@/http/core-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/http/core-persistence')>();
  return {
    ...actual,
    ensureCoreStateHydratedFromPg: vi.fn(async () => false),
    withCorePersistenceTransaction: vi.fn<typeof actual.withCorePersistenceTransaction>(),
  };
});

const ACTOR = 'approver_a';
const PROJECT = 'proj_synth_pilot_a';
const ORIGINAL_MODEL = 'enterprise-claude-sonnet';
const BYOK = {
  modelId: 'enterprise-gpt-4.1',
  executionMode: 'byok',
  providerId: 'byok_openai',
  connectionId: 'conn_byok_enterprise_primary',
  byosClient: null,
} as const;
const BYOS = {
  modelId: 'gpt-5.3-codex',
  executionMode: 'byos_internal_self_use',
  providerId: 'byos_codex',
  connectionId: 'conn_byos_local',
  byosClient: 'codex',
} as const;

let runtime: RuntimeState;
let authHeaders: Record<string, string>;

function setupConversation() {
  const { thread } = runtime.conversations.createConversation({
    tenantId: runtime.tenant.tenantId,
    actorId: ACTOR,
    projectId: PROJECT,
    botId: 'bot_r9f_synthetic',
    title: '回执合成用例',
    executionMode: 'byok',
    selectedModelId: ORIGINAL_MODEL,
  });
  const id = thread.conversationId;
  const context = { params: Promise.resolve({ id }) };
  const url = `http://r9f.invalid/api/v1/conversations/${id}/switch-model`;
  const operationId = `op_${randomUUID()}`;
  const key = randomUUID();
  const requestId = 'req_r9f_first';
  const read = () => GET(new Request(url, { headers: authHeaders }), context);
  const post = (
    payload: Record<string, unknown> = {},
    overrides: Record<string, string> = {},
    headers = authHeaders,
  ) => POST(new Request(url, {
    method: 'POST',
    headers: {
      ...headers,
      'if-match': '"v1"',
      'idempotency-key': key,
      'x-request-id': requestId,
      ...overrides,
    },
    body: JSON.stringify({ operationId, targetModelId: BYOK.modelId, ...payload }),
  }), context);
  return { id, operationId, key, requestId, post, read };
}

function mockTransaction(options: {
  reserve?: CorePersistenceTx['reserveIdempotencyInFlight'];
  beforeCommit?: () => Promise<void>;
} = {}) {
  const order: string[] = [];
  const tx = {
    reserveIdempotencyInFlight: vi.fn<CorePersistenceTx['reserveIdempotencyInFlight']>(
      async (params) => {
        order.push('reserve');
        return options.reserve ? options.reserve(params) : { kind: 'reserved' };
      },
    ),
    upsertConversation: vi.fn<CorePersistenceTx['upsertConversation']>(async () => {
      order.push('upsert');
    }),
    finalizeIdempotency: vi.fn<CorePersistenceTx['finalizeIdempotency']>(async () => {
      order.push('finalize');
    }),
  };
  const unexpected = (): never => {
    throw new Error('Unexpected transaction operation in switch-model test');
  };
  const guardedTx: CorePersistenceTx = {
    ...tx,
    get client() {
      return unexpected();
    },
    assertApprovalReplayStillValid: unexpected,
    cascadeInvalidateDualDeviceResources: unexpected,
    lockReleaseForUpdate: unexpected,
    assertDeliverableDraftMutableForApproval: unexpected,
    assertDeliverableDraftMutableForReturn: unexpected,
    assertDeliverableDraftMutableForRedraft: unexpected,
    assertOpportunityEvidenceVersion: unexpected,
    assertDualDeviceDecisionMutable: unexpected,
    upsertSession: unexpected,
    upsertDeviceTrustSession: unexpected,
    appendControlEpoch: unexpected,
    upsertOpportunity: unexpected,
    insertOpportunityEvidence: unexpected,
    upsertInboxItem: unexpected,
    upsertRelease: unexpected,
    upsertArtifact: unexpected,
    insertArtifactReceipt: unexpected,
    upsertDeliverableDraft: unexpected,
    insertApprovalReceipt: unexpected,
    upsertIdempotency: unexpected,
    upsertDualDeviceDecisionResource: unexpected,
    appendDualDeviceLateStaleResult: unexpected,
  };
  const transaction = vi.mocked(withCorePersistenceTransaction);
  transaction.mockImplementation(async (_, callback) => {
    order.push('begin');
    try {
      await callback(guardedTx);
      await options.beforeCommit?.();
      order.push('commit');
      return true;
    } catch (error) {
      order.push('rollback');
      throw error;
    }
  });
  return { order, transaction, ...tx };
}

function expectJsonHeaders(
  response: Response,
  status: number,
  requestId: string,
  etag: string | null,
  replayed: string | null = null,
) {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toBe(requestId);
  expect(response.headers.get('etag')).toBe(etag);
  expect(response.headers.get('x-idempotency-replayed')).toBe(replayed);
}

describe('R9F switch-model route', () => {
  beforeEach(() => {
    vi.mocked(withCorePersistenceTransaction).mockReset();
    fault.disturbAfterCloneRead = false;
    runtime = resetRuntimeState({
      authSecret: randomBytes(32).toString('hex'),
      pgHooks: { disablePgFastPath: true },
    });
    authHeaders = createSignedAuthHeaders(ACTOR, {}, runtime);
  });

  it('models clone-read disturbance on an individual response', async () => {
    fault.disturbAfterCloneRead = true;
    const response = NextResponse.json({ receipt: 'synthetic' });
    const unrelated = NextResponse.json({ receipt: 'independent' });
    expect(response.bodyUsed).toBe(false);
    await expect(response.clone().json()).resolves.toEqual({ receipt: 'synthetic' });
    expect(response.bodyUsed).toBe(true);
    await expect(response.json()).rejects.toBeInstanceOf(TypeError);
    await expect(unrelated.json()).resolves.toEqual({ receipt: 'independent' });
  });

  it.each([
    { label: 'ordinary response', disturbed: false },
    { label: 'clone-read fault', disturbed: true },
  ])('delivers a readable first receipt and exact replay after commit with $label', async ({ disturbed }) => {
    fault.disturbAfterCloneRead = disturbed;
    const scenario = setupConversation();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const tx = mockTransaction({
      beforeCommit: async () => {
        entered.resolve();
        await resume.promise;
      },
    });
    const pending = scenario.post();
    try {
      expect(await Promise.race([
        entered.promise.then(() => 'staged'),
        pending.then(() => 'responded'),
      ])).toBe('staged');
      expect(tx.order).toEqual(['begin', 'reserve', 'upsert', 'finalize']);
      const before = await scenario.read();
      expect(before.headers.get('etag')).toBe('"v1"');
      await expect(before.json()).resolves.toMatchObject({
        data: { activeSelection: { modelId: ORIGINAL_MODEL }, switchHistory: [], leafReceipts: [] },
      });
    } finally {
      resume.resolve();
    }

    const first = await pending;
    expect(tx.order).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'commit']);
    const stored = tx.finalizeIdempotency.mock.calls[0]?.[0];
    expect(stored).toMatchObject({
      idempotencyKey: scenario.key,
      operationId: scenario.operationId,
      expectedVersion: 1,
      outcomeStatus: 'completed',
      status: 200,
      etagVersion: 2,
      body: {
        ok: true, status: 200, requestId: scenario.requestId, operationId: scenario.operationId,
        meta: { workRev: 2, policyEpoch: 1, controlEpoch: 1 },
        data: {
          conversation: { conversationId: scenario.id, version: 2, selectedModelId: BYOK.modelId },
          activeSelection: BYOK,
          switchEvent: { fromModelId: ORIGINAL_MODEL, toModelId: BYOK.modelId, sameConnection: true },
          recordedLeafReceipt: null,
          leafReceipts: [],
          usageByModel: [],
          preSelectZeroCall: true,
          preSelectOutboundCalls: 0,
          modelCallsExecuted: 0,
        },
      },
    });
    expectJsonHeaders(first, 200, scenario.requestId, '"v2"');

    const repeated = await scenario.post({}, { 'x-request-id': 'req_r9f_repeat' });
    expectJsonHeaders(repeated, 200, 'req_r9f_repeat', '"v2"', 'true');
    await expect(repeated.json()).resolves.toStrictEqual(stored?.body);
    expect(tx.transaction).toHaveBeenCalledTimes(1);
    const after = await scenario.read();
    expect(after.headers.get('etag')).toBe('"v2"');
    await expect(after.json()).resolves.toMatchObject({
      data: { activeSelection: BYOK, switchHistory: [{ toModelId: BYOK.modelId }], modelCallsExecuted: 0 },
    });

    expect.soft(first.bodyUsed).toBe(false);
    await expect(first.json()).resolves.toStrictEqual(stored?.body);
  });

  it('preserves 1024 semantically distinct switch and metering receipts on first delivery and replay', async () => {
    fault.disturbAfterCloneRead = true;
    const tx = mockTransaction();
    const semanticCases = new Set<string>();
    const observedCases = new Set<string>();
    for (let index = 0; index < 1024; index += 1) {
      const scenario = setupConversation();
      const target = index & 256 ? BYOS : BYOK;
      const byos = target === BYOS;
      const inputTokens = 100 * (1 + (index & 7));
      const outputTokens = 32 * (1 + ((index >> 3) & 7));
      const costCents = [undefined, null, 0, 37][(index >> 6) & 3];
      const versionNumber = 1 + (index >> 9);
      const defaultCost = byos ? 0 : Math.ceil((inputTokens + outputTokens) * 12 / 1000);
      const expectedCost = costCents === undefined ? defaultCost : costCents;
      const manualCostStatus = costCents === null || costCents === 0
        ? 'pending_verification'
        : undefined;
      const defaultCostStatus = byos ? 'byos_subscription_estimate' : 'verified';
      const costStatus = manualCostStatus ?? defaultCostStatus;
      const expectedLeaf = {
        ...target,
        inputTokens,
        outputTokens,
        costCents: expectedCost,
        costStatus,
        versionNumber,
      };
      semanticCases.add(JSON.stringify(expectedLeaf));
      const payload = {
        targetModelId: target.modelId,
        executionMode: target.executionMode,
        byosClient: target.byosClient ?? undefined,
        reauthConfirmed: byos,
        recordLeafReceipt: {
          turnId: 'turn_synthetic',
          runId: 'run_synthetic',
          turnIndex: 1,
          versionNumber,
          inputTokens,
          outputTokens,
          costCents,
          costStatus: manualCostStatus,
        },
      };
      const first = await scenario.post(payload);
      expectJsonHeaders(first, 200, scenario.requestId, '"v2"');
      expect(tx.order.slice(-5)).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'commit']);
      expect(first.bodyUsed, `first receipt for ${JSON.stringify(expectedLeaf)}`).toBe(false);
      const json = await first.json() as { data: { recordedLeafReceipt: LeafTurnUsageReceipt } };
      expect(json).toMatchObject({
        ok: true,
        operationId: scenario.operationId,
        data: {
          conversation: { version: 2, selectedModelId: target.modelId },
          activeSelection: target,
          switchEvent: { toModelId: target.modelId, crossedExecutionMode: byos },
          modePolicy: {
            internalSelfUseNotice: byos ? INTERNAL_SELF_USE_NOTICE : null,
            externalCustomerDeliveryBlocked: byos,
          },
          recordedLeafReceipt: expectedLeaf,
          leafReceipts: [expectedLeaf],
          usageByModel: [{
            modelId: target.modelId,
            providerId: target.providerId,
            turnCount: 1,
            inputTokens,
            outputTokens,
            totalCostCents: expectedCost ?? 0,
          }],
          preSelectOutboundCalls: 0,
          modelCallsExecuted: 0,
        },
      });
      const leaf = json.data.recordedLeafReceipt;
      observedCases.add(JSON.stringify({
        modelId: leaf.modelId,
        executionMode: leaf.executionMode,
        providerId: leaf.providerId,
        connectionId: leaf.connectionId,
        byosClient: leaf.byosClient,
        inputTokens: leaf.inputTokens,
        outputTokens: leaf.outputTokens,
        costCents: leaf.costCents,
        costStatus: leaf.costStatus,
        versionNumber: leaf.versionNumber,
      }));
      expect(tx.finalizeIdempotency.mock.calls[index]?.[0].body).toStrictEqual(json);
      expect(tx.upsertConversation.mock.calls[index]?.[1]).toMatchObject({
        expectedPreviousVersion: 1,
        switchHistory: [{ toModelId: target.modelId }],
        leafReceipts: [expectedLeaf],
      });
      const replay = await scenario.post(payload, { 'x-request-id': 'req_r9f_repeat' });
      expectJsonHeaders(replay, 200, 'req_r9f_repeat', '"v2"', 'true');
      await expect(replay.json()).resolves.toStrictEqual(json);
      expect(tx.transaction).toHaveBeenCalledTimes(index + 1);
    }
    expect(semanticCases.size).toBe(1024);
    expect(observedCases).toEqual(semanticCases);
    console.log(`R9F_CASES=${observedCases.size}`);
  }, 60_000);

  it.each([
    { location: 'memory reservation', status: 202, etagVersion: undefined },
    { location: 'durable reservation', status: 201, etagVersion: 7 },
  ])('returns stored JSON, status and request headers on $location replay without new writes', async ({ location, status, etagVersion }) => {
    fault.disturbAfterCloneRead = true;
    const scenario = setupConversation();
    const body = { ok: true, requestId: 'req_r9f_original', data: { selected: ['模型', null] } };
    const record = {
      body, status, etagVersion,
      tenantId: runtime.tenant.tenantId, actorId: ACTOR, operationId: scenario.operationId,
      idempotencyKey: scenario.key, scope: `conversation:${scenario.id}:switch-model:post`,
      paramsHash: 'synthetic', createdAt: new Date().toISOString(),
      outcomeStatus: 'completed' as const, runId: null, auditEventId: null,
    };
    const released = vi.spyOn(runtime, 'releaseIdempotencyInFlight');
    const tx = mockTransaction({ reserve: async () => ({ kind: 'replay', record }) });
    if (location === 'memory reservation') {
      vi.spyOn(runtime, 'reserveIdempotencyInFlight').mockReturnValueOnce({ kind: 'replay', record });
    }
    const response = await scenario.post();
    expectJsonHeaders(response, status, scenario.requestId, etagVersion ? '"v7"' : null, 'true');
    expect(response.bodyUsed).toBe(false);
    await expect(response.json()).resolves.toStrictEqual(body);
    expect(tx.order).toEqual(location === 'memory reservation' ? [] : ['begin', 'reserve', 'commit']);
    expect(released).toHaveBeenCalledTimes(location === 'memory reservation' ? 0 : 1);
    expect(tx.upsertConversation).not.toHaveBeenCalled();
    expect(tx.finalizeIdempotency).not.toHaveBeenCalled();
    const state = await scenario.read();
    expect(state.headers.get('etag')).toBe('"v1"');
    await expect(state.json()).resolves.toMatchObject({ data: { switchHistory: [], leafReceipts: [] } });
  });

  it('keeps malformed input, authentication, access and replay checks ahead of writes', async () => {
    const scenario = setupConversation();
    const tx = mockTransaction();
    const rejected = [
      [await scenario.post({}, {}, {}), 401, 'UNAUTHENTICATED_CLEAR_SCREEN'],
      [await scenario.post({ targetModelId: '' }), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
      [await scenario.post({}, {}, createSignedAuthHeaders('unauthorized_c', {}, runtime)), 404, 'NOT_FOUND'],
      [await scenario.post({}, { 'idempotency-key': '' }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
      [await scenario.post({ targetModelId: BYOS.modelId, executionMode: BYOS.executionMode }), 409, 'CONFLICT_PARAMS_OR_INVALIDATED'],
    ] as const;
    for (const [response, status, code] of rejected) {
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ code });
    }
    expect(tx.order).toEqual([]);
    const first = await scenario.post();
    expect(first.status).toBe(200);
    await first.json();
    const replayChecks = [
      [await scenario.post({}, { 'if-match': 'W/"v1"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
      [await scenario.post({}, { 'if-match': '"v2"' }), 412, 'PRECONDITION_VERSION_MISMATCH'],
      [await scenario.post({ targetModelId: BYOS.modelId }), 409, 'CONFLICT_PARAMS_OR_INVALIDATED'],
    ] as const;
    for (const [response, status, code] of replayChecks) {
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ code });
    }
    expect(tx.transaction).toHaveBeenCalledTimes(1);
  });

  it('maps commit failure and leaves the staged thread, receipts and reservation unpublished', async () => {
    fault.disturbAfterCloneRead = true;
    const scenario = setupConversation();
    const released = vi.spyOn(runtime, 'releaseIdempotencyInFlight');
    const published = vi.spyOn(runtime, 'recordIdempotency');
    const tx = mockTransaction({
      beforeCommit: async () => {
        throw new CorePersistenceUnavailableError('synthetic commit failure');
      },
    });
    const response = await scenario.post();
    expectJsonHeaders(response, 503, scenario.requestId, null);
    expect(response.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
    await expect(response.json()).resolves.toStrictEqual({
      ok: false, status: 503, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: 'synthetic commit failure', requestId: scenario.requestId,
      operationId: scenario.operationId, clearClientCache: false,
    });
    expect(tx.order).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'rollback']);
    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(released).toHaveBeenCalledTimes(1);
    expect(published).not.toHaveBeenCalled();
    const state = await scenario.read();
    expect(state.headers.get('etag')).toBe('"v1"');
    await expect(state.json()).resolves.toMatchObject({
      data: { activeSelection: { modelId: ORIGINAL_MODEL }, switchHistory: [], leafReceipts: [] },
    });
  });
});
