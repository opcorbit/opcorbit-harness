import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { ExecutionMode } from '@contracts/identity';
import type { ByosClientKind } from '@/delegation/common/protocol';
import type { StoredIdempotencyRecord } from '@/http';
import { SESSION_COOKIE_NAME, signSessionCookieValue } from '@/http/auth-context';
import type { apiSuccessResponse } from '@/http/errors';
import { POST } from '../../../app/api/v1/conversations/[id]/messages/route';

let harness: ReturnType<typeof makeHarness>;

vi.mock('@/http', async () => {
  const errors = await import('@/http/errors');
  const { requireAuthContext } = await import('@/http/auth-context');
  return {
    ...errors,
    requireAuthContext,
    apiSuccessResponse: (params: Parameters<typeof apiSuccessResponse>[0]) => {
      const response = errors.apiSuccessResponse(params);
      if (!harness.disturbSource) return response;

      // Model the clone/GC interaction on this response instance only. Reading
      // the clone succeeds, then the original body becomes used during commit.
      const clone = response.clone.bind(response);
      response.clone = () => {
        const copy = clone();
        const read = copy.json.bind(copy);
        copy.json = async () => {
          const data: unknown = await read();
          harness.disturbAtCommit = async () => { await response.text(); };
          return data;
        };
        return copy;
      };
      return response;
    },
    getRuntimeState: () => harness.runtime,
    ensureCoreStateHydratedFromPg: async () => {},
    mapCorePersistenceErrorToResponse: () => null,
    reservePgIdempotencyBeforeExecution: async () => harness.reserveBeforeExecution(),
    releasePgIdempotencyInFlight: async () => harness.events.push('release-pg'),
    markPgIdempotencyFailed: async () => harness.events.push('mark-pg-failed'),
    withCorePersistenceTransaction: async (
      _runtime: unknown,
      work: (tx: ReturnType<typeof makeHarness>['tx']) => Promise<void>,
    ) => {
      harness.events.push('begin');
      await work(harness.tx);
      await harness.disturbAtCommit?.();
      if (harness.rejectCommit) {
        harness.events.push('rollback');
        throw new Error('Synthetic commit failure');
      }
      harness.durable = harness.pending;
      harness.events.push('commit');
    },
  };
});

const conversationId = 'synthetic-conversation';
const operationId = 'synthetic-operation';
const firstRequestId = 'synthetic-first';
const repeatRequestId = 'synthetic-repeat';
const actor = { tenantId: 'synthetic-tenant', actorId: 'synthetic-owner', role: 'sme_owner' };
const policyEpoch = 13;
const controlEpoch = 17;

type Channel = { mode: ExecutionMode; client?: ByosClientKind };
const channels: Channel[] = [
  { mode: 'byok' },
  { mode: 'n1x_vllm' },
  { mode: 'byos_internal_self_use', client: 'codex' },
  { mode: 'byos_internal_self_use', client: 'agy' },
];

type Model = 'channel default' | 'fast' | 'balanced' | 'deep';
type BusinessCase =
  | { kind: 'send'; version: number; channel: Channel; content: string; explain: boolean }
  | { kind: 'preselect'; version: number; channel: Channel; model: Model; reauth: boolean };

function initialThread(sample: BusinessCase) {
  const switching = sample.kind === 'preselect' && sample.reauth;
  const channel: Channel = switching
    ? { mode: sample.channel.mode === 'byok' ? 'n1x_vllm' : 'byok' }
    : sample.channel;
  return {
    conversationId,
    version: sample.version,
    projectId: 'synthetic-project',
    opportunityId: null,
    executionMode: channel.mode,
    byosClient: channel.client ?? null,
    selectedModelId: 'synthetic-previous-model',
    policyEpoch,
    controlEpoch,
  };
}

type Thread = ReturnType<typeof initialThread>;

function requestBody(sample: BusinessCase) {
  if (sample.kind === 'preselect') {
    return {
      action: 'preselect_mode',
      executionMode: sample.channel.mode,
      byosClient: sample.channel.client,
      selectedModelId: sample.model === 'channel default' ? undefined : `synthetic-${sample.model}`,
      reauthConfirmed: sample.reauth,
    };
  }
  return {
    action: 'send_message',
    content: sample.content,
    explainExistingOnly: sample.explain,
    expectedExecutionMode: sample.channel.mode,
    expectedByosClient: sample.channel.client ?? null,
  };
}

function makeHarness(sample: BusinessCase, disturbSource: boolean) {
  const secret = randomBytes(32).toString('hex');
  const session = { sessionId: randomUUID() };
  const key = randomUUID();
  const cookie = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(session.sessionId, secret)}`;
  const events: string[] = [];
  const startingThread = initialThread(sample);
  let live = startingThread;
  let outcome: StoredIdempotencyRecord | undefined;

  const state = {
    disturbAtCommit: undefined as (() => Promise<void>) | undefined,
    pgWinner: undefined as StoredIdempotencyRecord | undefined,
    pending: undefined as StoredIdempotencyRecord | undefined,
    durable: undefined as StoredIdempotencyRecord | undefined,
  };
  const tx = {
    reserveIdempotencyInFlight: vi.fn(async () => {
      events.push('reserve-pg');
      return state.pgWinner
        ? { kind: 'replay', record: state.pgWinner }
        : { kind: 'reserved' };
    }),
    upsertConversation: vi.fn(async (_thread: Thread, _options: { expectedPreviousVersion: number }) => {
      events.push('upsert');
    }),
    finalizeIdempotency: vi.fn(async (record: StoredIdempotencyRecord) => {
      events.push('finalize');
      state.pending = structuredClone(record);
    }),
  };
  const releaseLock = async () => { events.push('release-lock'); };
  const beforeExecution = vi.fn(() => {
    events.push('reserve-pg');
    return state.pgWinner
      ? { enabled: true, kind: 'replay', record: state.pgWinner }
      : { enabled: true, kind: 'reserved', advisoryLock: { isHeld: () => true, release: releaseLock } };
  });
  return Object.assign(state, {
    disturbSource,
    rejectCommit: false,
    events,
    tx,
    reserveBeforeExecution: beforeExecution,
    request: (requestId = firstRequestId, body: object = requestBody(sample), version = `"v${sample.version}"`) =>
      POST(new Request(`http://r9d.invalid/api/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'idempotency-key': key,
          'if-match': version,
          'x-operation-id': operationId,
          'x-request-id': requestId,
        },
        body: JSON.stringify(body),
      }), { params: Promise.resolve({ id: conversationId }) }),
    runtime: {
      getAuthSecret: () => secret,
      getActiveSession: (sessionId: string) => sessionId === session.sessionId ? { actor, session } : null,
      canAccessConversation: (actorId: string, thread: Thread) =>
        actorId === actor.actorId && thread.conversationId === conversationId,
      checkIdempotency: (probe: Pick<StoredIdempotencyRecord, 'expectedVersion' | 'paramsHash'>) => {
        if (!outcome) return { kind: 'new' };
        if (outcome.expectedVersion !== probe.expectedVersion) {
          return { kind: 'version_mismatch', reason: 'Synthetic version conflict' };
        }
        if (outcome.outcomeStatus === 'failed') {
          return { kind: 'conflict', reason: 'Synthetic failed outcome', code: 'IDEMPOTENCY_PREVIOUSLY_FAILED' };
        }
        if (outcome.paramsHash !== probe.paramsHash) {
          return { kind: 'conflict', reason: 'Synthetic payload conflict' };
        }
        return { kind: 'replay', record: outcome };
      },
      checkIdempotencyInFlight: () => ({ kind: 'new' }),
      reserveIdempotencyInFlight: () => ({ kind: 'reserved' }),
      releaseIdempotencyInFlight: () => { events.push('release-memory'); },
      recordIdempotency: (record: StoredIdempotencyRecord) => { events.push('record'); outcome = record; },
      unmarkLocalPgInFlight: () => { events.push('unmark'); },
      getExplicitSessionAuthorizedExecutionMode: () => null,
      setExplicitSessionAuthorizedExecutionMode: () => { events.push('authorize'); },
      getTenantPolicyEpoch: () => policyEpoch,
      controlPlane: { getControlEpoch: () => controlEpoch },
      createBoundConversationGuard: () => ({ checkSync: () => true }),
      withConversationLock: async (_id: string, work: () => Promise<Response>) => work(),
      conversations: {
        getConversation: () => live,
        isConversationInFlight: () => false,
        captureFullThreadSnapshot: () => live,
        restoreFullThreadSnapshot: (_id: string, snapshot: Thread) => { events.push('restore'); live = snapshot; },
        preSelectExecutionModeAsync: async (input: {
          executionMode: ExecutionMode;
          byosClient?: ByosClientKind;
          selectedModelId?: string;
          reauthConfirmed?: boolean;
          expectedVersion: number;
        }) => {
          events.push('preselect');
          const switchedMode = live.executionMode !== input.executionMode;
          expect(input.reauthConfirmed).toBe(switchedMode);
          live = {
            ...live,
            executionMode: input.executionMode,
            byosClient: input.byosClient ?? null,
            selectedModelId: input.selectedModelId ?? 'synthetic-default',
            version: input.expectedVersion + 1,
          };
          return {
            thread: live,
            preSelectZeroCall: true,
            modelCallsExecuted: 0,
            switchedMode,
            modePolicy: { executionMode: input.executionMode },
            auditEvent: { action: 'mode_preselected', selectedModelId: live.selectedModelId },
          };
        },
        assertTurnPreconditionsAsync: vi.fn(async () => { events.push('admit'); }),
        executeTurn: async (input: {
          expectedVersion: number;
          content: string;
          explainExistingOnly: boolean;
          stageOnly: boolean;
          assertBeforeExternalTransport: () => void;
        }) => {
          events.push('execute');
          expect(input.stageOnly).toBe(true);
          input.assertBeforeExternalTransport();
          return {
            thread: { ...live, version: input.expectedVersion + 1 },
            userMessage: { role: 'user', content: input.content },
            assistantMessage: {
              role: 'assistant',
              content: input.explainExistingOnly ? '已有证据' : '模型处理',
              optionalDetail: undefined,
            },
            receipt: {
              runId: input.explainExistingOnly ? null : 'synthetic-run',
              modelCallsExecuted: input.explainExistingOnly ? 0 : 1,
            },
            auditEvent: { auditEventId: 'synthetic-audit', action: 'turn_completed' },
          };
        },
        publishThread: (thread: Thread) => { events.push('publish'); live = thread; },
      },
    },
  });
}

// Expectations derive from the request scenario, never from a response,
// persistence output, or the mocked domain methods.
function expectedReceipt(sample: BusinessCase) {
  const version = sample.version + 1;
  const isSend = sample.kind === 'send';
  const status = isSend ? 201 : 200;
  const selectedModelId = isSend
    ? 'synthetic-previous-model'
    : sample.model === 'channel default' ? 'synthetic-default' : `synthetic-${sample.model}`;
  const conversation = {
    conversationId,
    version,
    projectId: 'synthetic-project',
    opportunityId: null,
    executionMode: sample.channel.mode,
    byosClient: sample.channel.client ?? null,
    selectedModelId,
    policyEpoch: 13,
    controlEpoch: 17,
  };
  return {
    ok: true,
    status,
    requestId: firstRequestId,
    operationId,
    meta: {
      workRev: version,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: 13,
      controlEpoch: 17,
      allowedActions: ['preselect_mode', 'send_message'],
      blockingReasons: [],
    },
    data: isSend ? {
      conversation,
      userMessage: { role: 'user', content: sample.content },
      assistantMessage: { role: 'assistant', content: sample.explain ? '已有证据' : '模型处理' },
      receipt: { runId: sample.explain ? null : 'synthetic-run', modelCallsExecuted: sample.explain ? 0 : 1 },
      auditEvent: { auditEventId: 'synthetic-audit', action: 'turn_completed' },
    } : {
      conversation,
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
      switchedMode: sample.reauth,
      modePolicy: { executionMode: sample.channel.mode },
      auditEvent: { action: 'mode_preselected', selectedModelId },
    },
  };
}

function expectResponse(response: Response, status: number, version: number, replay = false) {
  expect(response.status).toBe(status);
  expect(response.statusText).toBe('');
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: `"v${version}"`,
    'x-request-id': replay ? repeatRequestId : firstRequestId,
    ...(replay ? { 'x-idempotency-replayed': 'true' } : {}),
  });
}

async function exercise(sample: BusinessCase, disturbSource: boolean) {
  harness = makeHarness(sample, disturbSource);
  const expected = expectedReceipt(sample);
  const response = await harness.request();
  expectResponse(response, expected.status, sample.version + 1);
  const usedBeforeRead = response.bodyUsed;
  const first = await response.json().then(
    (json: unknown) => ({ json }),
    (error: unknown) => ({ error }),
  );
  expect(response.bodyUsed).toBe(true);

  const repeat = await harness.request(repeatRequestId);
  expectResponse(repeat, expected.status, sample.version + 1, true);
  expect(repeat.bodyUsed).toBe(false);
  expect(await repeat.json()).toEqual(expected);
  expect(harness.durable).toMatchObject({
    expectedVersion: sample.version,
    etagVersion: sample.version + 1,
    operationId,
    status: expected.status,
    outcomeStatus: 'completed',
  });
  expect(harness.durable?.body).toEqual(expected);
  expect(harness.tx.upsertConversation).toHaveBeenCalledExactlyOnceWith(
    expected.data.conversation, { expectedPreviousVersion: sample.version },
  );
  expect(harness.tx.finalizeIdempotency).toHaveBeenCalledTimes(1);
  expect(harness.events).toEqual(sample.kind === 'preselect'
    ? ['preselect', 'begin', 'reserve-pg', 'upsert', 'finalize', 'commit', ...(sample.reauth ? ['authorize'] : []), 'record']
    : ['admit', 'reserve-pg', 'execute', 'begin', 'upsert', 'finalize', 'commit', 'unmark', 'publish', 'record', 'release-lock']);
  if (sample.kind === 'send') {
    expect(harness.runtime.conversations.assertTurnPreconditionsAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: sample.content,
        expectedExecutionMode: sample.channel.mode,
        expectedByosClient: sample.channel.client ?? null,
        expectedVersion: sample.version,
        requireBoundRevocationCheck: true,
      }),
    );
  }
  return { usedBeforeRead, first, expected };
}

const send: BusinessCase = {
  kind: 'send', version: 8, channel: { mode: 'byok' }, content: '复核报价\n"保留原文" 🧾', explain: false,
};
const preselect: BusinessCase = {
  kind: 'preselect', version: 12, channel: { mode: 'n1x_vllm' }, model: 'balanced', reauth: true,
};

it('normal control reads both first receipts and their replays without the injected fault', async () => {
  for (const sample of [send, preselect]) {
    const { usedBeforeRead, first, expected } = await exercise(sample, false);
    expect(usedBeforeRead).toBe(false);
    expect(first).toEqual({ json: expected });
  }
});

it('keeps first receipts readable after commit under clone-read stream invalidation', async () => {
  const cases: BusinessCase[] = [];
  const topics = ['报价', '预算', '发票', '验收', '投标', '库存', '税率', '账期'];
  const supplementalTopics = ['折扣', '交期', '授信', '清算', '物流', '质检', '材料', '售后'];
  const actions = ['复核', '解释', '比较', '归纳', '估算', '澄清', '分组', '列举'];
  for (const channel of channels.filter(({ client }) => client !== 'agy')) {
    const availableTopics = channel.client === 'codex' ? [...topics, ...supplementalTopics] : topics;
    for (const topic of availableTopics) {
      for (const action of actions) {
        for (const explain of [false, true]) {
          cases.push({ ...send, channel, explain, content: `${action}\n"${topic}" 🧾` });
        }
      }
    }
    const versions = channel.mode === 'byos_internal_self_use' ? 32 : 16;
    for (let version = 1; version <= versions; version++) {
      for (const model of ['channel default', 'fast', 'balanced', 'deep'] as const) {
        for (const reauth of [false, true]) {
          cases.push({ kind: 'preselect', channel, version, model, reauth });
        }
      }
    }
  }

  const semantics = new Set<string>();
  const usedAtReturn = { send: 0, preselect: 0 };
  const unreadable = { send: 0, preselect: 0 };
  for (const sample of cases) {
    // Only business inputs enter the fingerprint. Correlation IDs and keys
    // cannot turn duplicate work into a new case.
    semantics.add(JSON.stringify([sample.version, requestBody(sample)]));
    const { usedBeforeRead, first, expected } = await exercise(sample, true);
    if (usedBeforeRead) usedAtReturn[sample.kind]++;
    if ('error' in first) {
      expect(first.error).toBeInstanceOf(TypeError);
      unreadable[sample.kind]++;
    } else {
      expect(first.json).toEqual(expected);
    }
  }
  console.log(`R9D_CASES=${semantics.size}`);
  console.log(`R9D_USED_AT_RETURN=${JSON.stringify(usedAtReturn)} R9D_FIRST_READ_FAILURES=${JSON.stringify(unreadable)}`);
  expect(cases).toHaveLength(1024);
  expect(semantics.size).toBe(cases.length);
  expect({ usedAtReturn, unreadable }).toEqual({
    usedAtReturn: { send: 0, preselect: 0 },
    unreadable: { send: 0, preselect: 0 },
  });
}, 30_000);

it('retains durable replay winners without overwriting them', async () => {
  for (const sample of [send, preselect]) {
    harness = makeHarness(sample, true);
    harness.pgWinner = {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope: `conversation:${conversationId}:messages:post`,
      idempotencyKey: randomUUID(),
      operationId,
      paramsHash: 'synthetic-winner',
      expectedVersion: sample.version,
      outcomeStatus: 'completed',
      status: 202,
      body: { ok: true, selectedBy: 'persisted-winner' },
      etagVersion: 99,
      createdAt: '2026-12-27T00:00:00.000Z',
    };
    const response = await harness.request(repeatRequestId);
    expectResponse(response, 202, 99, true);
    expect(await response.json()).toEqual({ ok: true, selectedBy: 'persisted-winner' });
    expect(harness.tx.upsertConversation).not.toHaveBeenCalled();
    expect(harness.tx.finalizeIdempotency).not.toHaveBeenCalled();
    expect(harness.events).toEqual(sample.kind === 'preselect'
      ? ['preselect', 'begin', 'reserve-pg', 'commit', 'restore', 'release-memory']
      : ['admit', 'reserve-pg', 'release-memory', 'record']);
    expect(harness.runtime.conversations.getConversation()).toEqual(initialThread(sample));
  }
});

it('preserves request validation, idempotency conflicts and failed commit semantics', async () => {
  harness = makeHarness(send, false);
  const malformed = await harness.request(firstRequestId, requestBody(send), 'W/"v8"');
  expect(malformed.status).toBe(412);
  expect(await malformed.json()).toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH' });
  expect(harness.events).toEqual([]);
  const invalid = await harness.request(firstRequestId, { ...requestBody(send), content: 'NUL\u0000' });
  expect(invalid.status).toBe(422);
  expect(await invalid.json()).toMatchObject({ code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' });
  expect(harness.events).toEqual([]);

  const restricted: BusinessCase = {
    ...preselect, channel: { mode: 'byos_internal_self_use', client: 'agy' },
  };
  harness = makeHarness(restricted, true);
  const forbidden = await harness.request();
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({ code: 'FORBIDDEN_ACTION' });
  expect(harness.events).toEqual(['release-memory']);

  await exercise(send, false);
  const committedEvents = harness.events.slice();
  const conflict = await harness.request(repeatRequestId, { ...requestBody(send), content: 'changed meaning' });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });
  const staleReplay = await harness.request(repeatRequestId, requestBody(send), '"v9"');
  expect(staleReplay.status).toBe(412);
  expect(await staleReplay.json()).toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH' });
  expect(harness.events).toEqual(committedEvents);

  for (const sample of [send, preselect]) {
    harness = makeHarness(sample, true);
    harness.rejectCommit = true;
    const failure = await harness.request();
    expect(failure.status).toBe(503);
    expect(failure.headers.get('etag')).toBeNull();
    expect(await failure.json()).toMatchObject({
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: 'Conversation execution failed (sanitized)',
      executionOutcome: 'unknown',
    });
    expect(harness.durable).toBeUndefined();
    expect(harness.runtime.conversations.getConversation()).toEqual(initialThread(sample));
    expect(harness.events).toEqual(sample.kind === 'preselect'
      ? ['preselect', 'begin', 'reserve-pg', 'upsert', 'finalize', 'rollback', 'restore', 'release-memory']
      : ['admit', 'reserve-pg', 'execute', 'begin', 'upsert', 'finalize', 'rollback', 'mark-pg-failed', 'release-lock', 'record']);
    if (sample.kind === 'send') {
      const failedReplay = await harness.request(repeatRequestId);
      expect(failedReplay.status).toBe(409);
      expect(failedReplay.headers.get('x-opcorbit-error-reason')).toBe('IDEMPOTENCY_PREVIOUSLY_FAILED');
      expect(await failedReplay.json()).toMatchObject({ executionOutcome: 'failed' });
      expect(harness.tx.upsertConversation).toHaveBeenCalledTimes(1);
    }
  }
});
