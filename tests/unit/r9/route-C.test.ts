import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { GET, POST } from '../../../app/api/v1/conversations/route';
import type { CorePersistenceTx, StoredIdempotencyRecord } from '@/http';
import { CorePersistenceUnavailableError } from '@/http/core-persistence';
import {
  buildExecutionModePolicy,
  ConversationDomainError,
  type ConversationThread,
  type CreateConversationInput,
} from '@/domain/conversations';

const http = vi.hoisted(() => ({
  getRuntimeState: vi.fn(),
  requireAuthContext: vi.fn(),
  ensureCoreStateHydratedFromPg: vi.fn(),
  withCorePersistenceTransaction: vi.fn(),
  loseOriginalOnCloneRead: false,
  cloneReads: 0,
}));

vi.mock('@/http', async () => {
  const errors = await import('@/http/errors');
  const { mapCorePersistenceErrorToResponse } = await import('@/http/core-persistence');
  return {
    ...errors,
    mapCorePersistenceErrorToResponse,
    getRuntimeState: http.getRuntimeState,
    requireAuthContext: http.requireAuthContext,
    ensureCoreStateHydratedFromPg: http.ensureCoreStateHydratedFromPg,
    withCorePersistenceTransaction: http.withCorePersistenceTransaction,
    apiSuccessResponse: (...params: Parameters<typeof errors.apiSuccessResponse>) => {
      const response = errors.apiSuccessResponse(...params);
      if (http.loseOriginalOnCloneRead) {
        response.clone = () => {
          const copy = errors.apiSuccessResponse(...params);
          const readCopy = copy.json.bind(copy);
          copy.json = async () => {
            const body: unknown = await readCopy();
            http.cloneReads++;
            // Disturb the actual original stream when the synthetic copy is read.
            await response.arrayBuffer();
            return body;
          };
          return copy;
        };
      }
      return response;
    },
  };
});

const date = '2026-01-01T00:00:00.000Z';
const actor = {
  tenantId: 'tenant_synthetic',
  actorId: 'actor_synthetic',
  allowedProjectIds: ['project_default', 'project_explicit', 'project_derived', 'project_matching'],
};
const session = { sessionId: 'session_synthetic' };

type Mode = ConversationThread['executionMode'];
type Client = NonNullable<ConversationThread['byosClient']>;
type Body = {
  title?: string;
  projectId?: string;
  opportunityId?: string | null;
  executionMode?: Mode;
  byosClient?: Client;
  selectedModelId?: string;
  botId?: string;
};

type ProjectCase = {
  input: Pick<Body, 'projectId' | 'opportunityId'>;
  projectId: string;
  opportunityId: string | null;
};
const projects: ProjectCase[] = [
  { input: {}, projectId: 'project_default', opportunityId: null },
  { input: { projectId: 'project_explicit', opportunityId: null }, projectId: 'project_explicit', opportunityId: null },
  { input: { opportunityId: 'opp_derived' }, projectId: 'project_derived', opportunityId: 'opp_derived' },
  { input: { projectId: 'project_matching', opportunityId: 'opp_matching' }, projectId: 'project_matching', opportunityId: 'opp_matching' },
];
const modes: { input: Pick<Body, 'executionMode' | 'byosClient'>; mode: Mode; client: Client | null }[] = [
  { input: {}, mode: 'byok', client: null },
  { input: { executionMode: 'n1x_vllm' }, mode: 'n1x_vllm', client: null },
  { input: { executionMode: 'byos_internal_self_use', byosClient: 'agy' }, mode: 'byos_internal_self_use', client: 'agy' },
  { input: { executionMode: 'byos_internal_self_use', byosClient: 'codex' }, mode: 'byos_internal_self_use', client: 'codex' },
];
const titles = [undefined, 'A', '中文标题', 'Quote " and slash \\', 'Two\nlines', 'Escalation review', '🧪 synthesis', 'Z'.repeat(160)];
const models = [undefined, 'model_analysis', 'model_review', 'model_summary'];
const bots = [undefined, 'bot_reviewer'];

function post(body: Body | string, requestId: string, key?: string): Promise<Response> {
  return POST(new Request('http://synthetic.invalid/api/v1/conversations', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId,
      'x-operation-id': 'operation_synthetic',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

function expectedModePolicy(mode: Mode, client: Client | null) {
  const internal = mode === 'byos_internal_self_use';
  return {
    executionMode: mode,
    ...(client ? { byosClient: client } : {}),
    internalSelfUseNotice: internal ? INTERNAL_SELF_USE_NOTICE : null,
    retryInterceptionSupported: !internal,
    rawProviderCaptureRequired: !internal,
    externalCustomerDeliveryBlocked: internal,
    explicitReauthRequiredOnSwitch: true as const,
    silentFallbackForbidden: true as const,
  };
}

function threadFor(input: CreateConversationInput): ConversationThread {
  return {
    conversationId: 'conversation_synthetic',
    tenantId: input.tenantId,
    actorId: input.actorId,
    projectId: input.projectId,
    opportunityId: input.opportunityId ?? null,
    botId: input.botId,
    title: input.title,
    executionMode: input.executionMode ?? 'byok',
    byosClient: input.byosClient ?? null,
    selectedModelId: input.selectedModelId ?? 'model_default',
    modePolicy: buildExecutionModePolicy(input.executionMode ?? 'byok', input.byosClient),
    modelCallCount: 0,
    version: 7,
    policyEpoch: input.policyEpoch ?? 1,
    controlEpoch: input.controlEpoch ?? 1,
    messages: [],
    auditEvents: [],
    createdAt: date,
    updatedAt: date,
  };
}

type Tx = Pick<CorePersistenceTx, 'reserveIdempotencyInFlight' | 'upsertConversation' | 'finalizeIdempotency'>;
type Reservation = Parameters<CorePersistenceTx['reserveIdempotencyInFlight']>[0];

function harness() {
  const steps: string[] = [];
  let committed: StoredIdempotencyRecord | undefined;
  let reserved = false;
  const tx = {
    reserveIdempotencyInFlight: vi.fn<Tx['reserveIdempotencyInFlight']>(async () => {
      steps.push('durable reserve');
      return { kind: 'reserved' };
    }),
    upsertConversation: vi.fn<Tx['upsertConversation']>(async () => { steps.push('durable insert'); }),
    finalizeIdempotency: vi.fn<Tx['finalizeIdempotency']>(async () => { steps.push('durable receipt'); }),
  } satisfies Tx;
  const runtime = {
    tenant: { defaultExecutionMode: 'byok' },
    getActiveSession: vi.fn((): { actor: typeof actor; session: typeof session } | null => ({ actor, session })),
    getAuthorizedOpportunity: vi.fn((_actor: typeof actor, id: string) => {
      if (id === 'opp_derived') return { projectId: 'project_derived' };
      if (id === 'opp_matching') return { projectId: 'project_matching' };
      return null;
    }),
    policy: { canAccessProject: vi.fn((_actor: typeof actor, id: string) => actor.allowedProjectIds.includes(id)) },
    getTenantPolicyEpoch: vi.fn(() => 3),
    controlPlane: { getControlEpoch: vi.fn(() => 4) },
    createBoundConversationGuard: vi.fn(() => ({ checkSync: vi.fn() })),
    canAccessConversation: vi.fn((_actorId: string, thread: { projectId: string }) => thread.projectId !== 'project_hidden'),
    reserveIdempotencyInFlight: vi.fn((params: Reservation) => {
      if (committed?.idempotencyKey === params.idempotencyKey) {
        if (committed.paramsHash === params.paramsHash) return { kind: 'replay', record: committed };
        return { kind: 'conflict', reason: 'Synthetic parameters changed' };
      }
      if (reserved) return { kind: 'conflict', reason: 'Synthetic reservation is already in flight' };
      reserved = true;
      steps.push('local reserve');
      return { kind: 'reserved' };
    }),
    releaseIdempotencyInFlight: vi.fn(() => { reserved = false; steps.push('local release'); }),
    recordIdempotency: vi.fn((record: StoredIdempotencyRecord) => {
      steps.push('local receipt');
      committed = structuredClone(record);
      reserved = false;
    }),
    conversations: {
      createConversationAsync: vi.fn(async (input: CreateConversationInput) => {
        steps.push('stage');
        return { thread: threadFor(input), preSelectZeroCall: true, modelCallsExecuted: 0 };
      }),
      removeThreadIfUncommitted: vi.fn(() => { steps.push('discard'); }),
      publishThread: vi.fn(() => { steps.push('publish'); }),
      listConversations: vi.fn<() => ConversationThread[]>(() => []),
    },
  };
  http.getRuntimeState.mockReturnValue(runtime);
  http.requireAuthContext.mockReturnValue({ ok: true, context: { actor, session } });
  http.withCorePersistenceTransaction.mockImplementation(async (_runtime, run: (tx: Tx) => Promise<void>) => {
    steps.push('begin');
    await run(tx);
    steps.push('commit');
    return true;
  });
  function resetCase() {
    steps.length = 0;
    committed = undefined;
    reserved = false;
    vi.clearAllMocks();
  }
  return { runtime, steps, tx, resetCase };
}

beforeEach(() => {
  vi.resetAllMocks();
  http.loseOriginalOnCloneRead = false;
  http.cloneReads = 0;
  http.ensureCoreStateHydratedFromPg.mockResolvedValue(true);
});

function expectedReceipt(fields: {
  title: string; projectId: string; opportunityId: string | null; mode: Mode;
  client: Client | null; model: string; bot: string;
}, requestId: string) {
  const policy = expectedModePolicy(fields.mode, fields.client);
  return {
    ok: true,
    status: 201,
    requestId,
    operationId: 'operation_synthetic',
    meta: {
      workRev: 7, planRev: 1, graphRev: 1, nodeRev: 1,
      policyEpoch: 3, controlEpoch: 4,
      allowedActions: ['preselect_mode', 'send_message'], blockingReasons: [],
    },
    data: {
      conversation: {
        conversationId: 'conversation_synthetic',
        tenantId: 'tenant_synthetic', actorId: 'actor_synthetic',
        projectId: fields.projectId, opportunityId: fields.opportunityId,
        botId: fields.bot, title: fields.title, executionMode: fields.mode,
        byosClient: fields.client, selectedModelId: fields.model, modePolicy: policy,
        modelCallCount: 0, version: 7, policyEpoch: 3, controlEpoch: 4,
        messages: [], auditEvents: [], createdAt: date, updatedAt: date,
      },
      preSelectZeroCall: true, modelCallsExecuted: 0, modePolicy: policy,
    },
  };
}

function expectHeaders(response: Response, requestId: string, etag?: string, replay = false) {
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-request-id': requestId,
    ...(etag ? { etag } : {}),
    ...(replay ? { 'x-idempotency-replayed': 'true' } : {}),
  });
}

const successSteps = ['local reserve', 'stage', 'begin', 'durable reserve', 'durable insert', 'durable receipt', 'commit', 'publish', 'local receipt'];

it('normal control returns a readable first receipt and a byte-identical local replay after commit', async () => {
  const { runtime, tx, steps } = harness();
  const waitingForCommit = Promise.withResolvers<void>();
  const allowCommit = Promise.withResolvers<void>();
  http.withCorePersistenceTransaction.mockImplementation(async (_runtime, run: (tx: Tx) => Promise<void>) => {
    steps.push('begin');
    await run(tx);
    waitingForCommit.resolve();
    await allowCommit.promise;
    steps.push('commit');
    return true;
  });

  const key = randomUUID();
  let returned = false;
  const pending = post({}, 'req_control_first', key).then((response) => {
    returned = true;
    return response;
  });
  try {
    await Promise.race([waitingForCommit.promise, pending]);
    expect(returned).toBe(false);
    expect(runtime.conversations.publishThread).not.toHaveBeenCalled();
    expect(runtime.recordIdempotency).not.toHaveBeenCalled();
  } finally {
    allowCommit.resolve();
  }
  const first = await pending;
  expect(first.status).toBe(201);
  expectHeaders(first, 'req_control_first', '"v7"');
  expect(first.bodyUsed).toBe(false);
  const original = await first.text();
  expect(JSON.parse(original)).toEqual(expectedReceipt({
    title: '主助手工作对话', projectId: 'project_default', opportunityId: null,
    mode: 'byok', client: null, model: 'model_default', bot: 'bot_main_assistant',
  }, 'req_control_first'));
  const replay = await post({}, 'req_control_repeat', key);
  expect(replay.status).toBe(201);
  expectHeaders(replay, 'req_control_repeat', '"v7"', true);
  expect(await replay.text()).toBe(original);
  expect(steps).toEqual(successSteps);
});

const cases = titles.flatMap((title) => projects.flatMap((project) => modes.flatMap((mode) =>
  models.flatMap((selectedModelId) => bots.map((botId) => ({
    input: { title, ...project.input, ...mode.input, selectedModelId, botId },
    expected: {
      title: title ?? '主助手工作对话',
      projectId: project.projectId,
      opportunityId: project.opportunityId,
      mode: mode.mode,
      client: mode.client,
      model: selectedModelId ?? 'model_default',
      bot: botId ?? 'bot_main_assistant',
    },
  }))),
)));

it('preserves the first readable receipt and idempotent replay across 1024 distinct inputs when clone reads lose the original', async () => {
  http.loseOriginalOnCloneRead = true;
  const inputs = new Set<string>();
  const businessOutcomes = new Set<string>();
  let spentFirstBodies = 0;
  let failedFirstReads = 0;
  const { runtime, tx, steps, resetCase } = harness();

  for (const { input, expected } of cases) {
    resetCase();
    const key = randomUUID();
    const receipt = expectedReceipt(expected, 'req_matrix_first');
    inputs.add(JSON.stringify(input));
    businessOutcomes.add(JSON.stringify(expected));

    const first = await post(input, 'req_matrix_first', key);
    expect(first.status).toBe(201);
    expectHeaders(first, 'req_matrix_first', '"v7"');
    if (first.bodyUsed) spentFirstBodies++;
    try {
      expect(await first.json()).toEqual(receipt);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      failedFirstReads++;
    }

    const replay = await post(input, 'req_matrix_repeat', key);
    expect(replay.status).toBe(201);
    expectHeaders(replay, 'req_matrix_repeat', '"v7"', true);
    expect(replay.bodyUsed).toBe(false);
    expect(await replay.json()).toEqual(receipt);

    const record = {
      tenantId: 'tenant_synthetic', actorId: 'actor_synthetic',
      scope: `conversations:post:${expected.projectId}`, idempotencyKey: key,
      operationId: 'operation_synthetic', paramsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      outcomeStatus: 'completed', status: 201, etagVersion: 7,
      body: receipt, createdAt: expect.any(String),
    };
    expect(steps).toEqual(successSteps);
    expect(runtime.conversations.createConversationAsync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      stageOnly: true, sessionId: 'session_synthetic', abortSignal: expect.any(AbortSignal),
      boundRevocationCheckSync: expect.any(Function),
    }));
    expect(tx.upsertConversation).toHaveBeenCalledExactlyOnceWith(receipt.data.conversation, { isCreate: true });
    expect(tx.finalizeIdempotency).toHaveBeenCalledExactlyOnceWith(record);
    expect(runtime.recordIdempotency).toHaveBeenCalledExactlyOnceWith(record);
  }

  console.log(`R9C_CASES=${inputs.size}`);
  console.log(`R9C_SPENT_FIRST_BODIES=${spentFirstBodies} R9C_FAILED_FIRST_READS=${failedFirstReads} R9C_CLONE_READS=${http.cloneReads}`);
  expect(inputs.size).toBe(1024);
  expect(businessOutcomes.size).toBe(cases.length);
  expect({ spentFirstBodies, failedFirstReads }).toEqual({ spentFirstBodies: 0, failedFirstReads: 0 });
}, 30_000);

it.each([undefined, 12])('returns a durable replay and discards the staged candidate (ETag version %s)', async (etagVersion) => {
  const { tx, steps } = harness();
  http.loseOriginalOnCloneRead = true;
  const body = { requestId: 'req_original_pg', data: { original: true } };
  tx.reserveIdempotencyInFlight.mockImplementation(async (params) => {
    steps.push('durable reserve');
    return {
      kind: 'replay',
      record: { ...params, outcomeStatus: 'completed', runId: null, auditEventId: null, body, status: 202, etagVersion, createdAt: date },
    };
  });
  const replay = await post({}, 'req_durable_replay', randomUUID());
  expect(replay.status).toBe(202);
  expectHeaders(replay, 'req_durable_replay', etagVersion === undefined ? undefined : '"v12"', true);
  expect(replay.bodyUsed).toBe(false);
  expect(await replay.json()).toEqual(body);
  expect(steps).toEqual(['local reserve', 'stage', 'begin', 'durable reserve', 'commit', 'discard', 'local release']);
});

it('preserves rollback cleanup, the mapped error, and absence of write retries when commit fails', async () => {
  const { runtime, tx, steps } = harness();
  http.loseOriginalOnCloneRead = true;
  http.withCorePersistenceTransaction.mockImplementation(async (_runtime, run: (tx: Tx) => Promise<void>) => {
    steps.push('begin');
    await run(tx);
    steps.push('rollback');
    throw new CorePersistenceUnavailableError('Synthetic commit failed');
  });
  const response = await post({}, 'req_commit_failure', randomUUID());
  expect(response.status).toBe(503);
  expect(response.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
  expect(await response.json()).toEqual({
    ok: false, status: 503, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', message: 'Synthetic commit failed',
    requestId: 'req_commit_failure', operationId: 'operation_synthetic', clearClientCache: false,
  });
  expect(steps).toEqual(['local reserve', 'stage', 'begin', 'durable reserve', 'durable insert', 'durable receipt', 'rollback', 'discard', 'local release']);
  expect(http.withCorePersistenceTransaction).toHaveBeenCalledTimes(1);
  expect(runtime.conversations.publishThread).not.toHaveBeenCalled();
  expect(runtime.recordIdempotency).not.toHaveBeenCalled();
});

it('keeps the first receipt and local replay readable when the synthetic adapter has no durable transaction', async () => {
  const { steps } = harness();
  http.loseOriginalOnCloneRead = true;
  http.withCorePersistenceTransaction.mockResolvedValue(false);
  const key = randomUUID();
  const response = await post({ title: 'Local receipt' }, 'req_local_first', key);
  const replay = await post({ title: 'Local receipt' }, 'req_local_replay', key);
  expect(replay.status).toBe(201);
  expectHeaders(replay, 'req_local_replay', '"v7"', true);
  expect(await replay.json()).toMatchObject({ requestId: 'req_local_first', data: { conversation: { title: 'Local receipt' } } });
  expect(steps).toEqual(['local reserve', 'stage', 'publish', 'local receipt']);
  expect(response.status).toBe(201);
  expectHeaders(response, 'req_local_first', '"v7"');
  const firstBody = await response.json();
  expect(firstBody).toEqual(expectedReceipt({
    title: 'Local receipt', projectId: 'project_default', opportunityId: null,
    mode: 'byok', client: null, model: 'model_default', bot: 'bot_main_assistant',
  }, 'req_local_first'));
});

it('rejects altered idempotent parameters without writing again', async () => {
  const { steps } = harness();
  const key = randomUUID();
  const first = await post({ title: 'Original' }, 'req_conflict_first', key);
  expect(await first.json()).toMatchObject({ ok: true });
  const conflict = await post({ title: 'Changed' }, 'req_conflict_repeat', key);
  expect(conflict.status).toBe(409);
  expectHeaders(conflict, 'req_conflict_repeat');
  expect(await conflict.json()).toEqual({
    ok: false, status: 409, code: 'CONFLICT_PARAMS_OR_INVALIDATED', message: 'Synthetic parameters changed',
    requestId: 'req_conflict_repeat', operationId: 'operation_synthetic', clearClientCache: false,
  });
  expect(steps).toEqual(successSteps);
});

it.each([
  ['{', 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
  [{ title: '' }, 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
  [{ opportunityId: 'opp_unknown' }, 404, 'NOT_FOUND'],
  [{ projectId: 'project_forbidden' }, 404, 'NOT_FOUND'],
  [{ opportunityId: 'opp_derived', projectId: 'project_matching' }, 404, 'NOT_FOUND'],
] satisfies [Body | string, number, string][])('rejects invalid input %j before reservation or write', async (input, status, code) => {
  const { steps } = harness();
  const response = await post(input, 'req_validation', randomUUID());
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code });
  expect(steps).toEqual([]);
});

it('requires a current session and an idempotency key before reserving', async () => {
  const { runtime, steps } = harness();
  runtime.getActiveSession.mockReturnValueOnce(null);
  const revoked = await post({}, 'req_revoked_session', randomUUID());
  expect(revoked.status).toBe(401);
  expect(await revoked.json()).toMatchObject({ code: 'UNAUTHENTICATED_CLEAR_SCREEN', clearClientCache: true });
  const withoutKey = await post({}, 'req_missing_key');
  expect(withoutKey.status).toBe(400);
  expect(await withoutKey.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  expect(steps).toEqual([]);
});

it('leaves the domain abort response and reservation release intact', async () => {
  const { runtime, steps } = harness();
  runtime.conversations.createConversationAsync.mockRejectedValueOnce(new ConversationDomainError('TURN_ABORTED', 'Synthetic abort'));
  const response = await post({}, 'req_domain_abort', randomUUID());
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: 'CONFLICT_PARAMS_OR_INVALIDATED', message: 'Conversation creation aborted by client request',
  });
  expect(steps).toEqual(['local reserve', 'local release']);
});

it('keeps GET list responses readable and counts only visible conversations', async () => {
  const { runtime, steps } = harness();
  const visible = threadFor({
    tenantId: actor.tenantId, actorId: actor.actorId, projectId: 'project_default', botId: 'bot_reader', title: 'Visible',
  });
  runtime.conversations.listConversations.mockReturnValue([visible, { ...visible, projectId: 'project_hidden' }]);
  http.loseOriginalOnCloneRead = true;
  const response = await GET(new Request('http://synthetic.invalid/api/v1/conversations?botId=%20bot_reader%20', {
    headers: { 'x-request-id': 'req_list_conversations' },
  }));
  expect(response.status).toBe(200);
  expectHeaders(response, 'req_list_conversations');
  expect(response.bodyUsed).toBe(false);
  expect(await response.json()).toMatchObject({ ok: true, data: { count: 1, conversations: [visible] } });
  expect(runtime.conversations.listConversations).toHaveBeenCalledExactlyOnceWith(actor.tenantId, actor.actorId, 'bot_reader');
  expect(steps).toEqual([]);
});
