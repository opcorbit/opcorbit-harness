import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { POST } from '../../../app/api/v1/conversations/[id]/reopen/route';
import { ConversationDomainError } from '@/domain/conversations';
import type { IdempotencyLookupResult, StoredIdempotencyRecord } from '@/http';

vi.mock('@/http', async () => {
  const errors = await import('@/http/errors');
  return {
    ...errors,
    apiSuccessResponse: (input: Parameters<typeof errors.apiSuccessResponse>[0]) => {
      const response = errors.apiSuccessResponse(input);
      if (fixture.loseOriginalOnCloneRead) simulateCloneLoss(response);
      return response;
    },
    getRuntimeState: () => fixture.runtime,
    ensureCoreStateHydratedFromPg: async () => false,
    requireAuthContext: () => ({
      ok: true,
      context: {
        actor: { tenantId: 'tenant-fixture', actorId: 'actor-fixture', role: 'operator' },
        session: { sessionId: 'session-fixture' },
      },
    }),
    mapCorePersistenceErrorToResponse: (
      error: unknown, requestId: string, operationId?: string,
    ) => error === fixture.commitError
      ? errors.apiErrorResponse({
          status: 503,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message: 'Synthetic commit failed',
          requestId,
          operationId,
          headers: { 'x-opcorbit-error-reason': 'PG_CORE_PERSISTENCE_UNAVAILABLE' },
        })
      : null,
    withCorePersistenceTransaction: (
      _runtime: unknown, run: (tx: typeof fixture.tx) => Promise<void>,
    ) => fixture.transact(run),
  };
});

vi.mock('@/domain/conversations', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/domain/conversations')>(),
  getMultiTurnEngine: () => fixture.engine,
  getModelSwitchCoordinator: () => fixture.coordinator,
}));

function simulateCloneLoss(response: Response) {
  const nativeClone = response.clone.bind(response);
  // Fault injection applies only to this success response, after the cloned JSON is read.
  Object.defineProperty(response, 'clone', {
    value: () => {
      const clone = nativeClone();
      const readClone = clone.json.bind(clone);
      Object.defineProperty(clone, 'json', {
        value: async () => {
          const body: unknown = await readClone();
          if (!response.bodyUsed) await response.arrayBuffer();
          return body;
        },
      });
      return clone;
    },
  });
}

const modes = ['reopen_thread', 'rerun_turn_with_model', 'resume_from_human_pause'] as const;
const reasons = [
  '核对新版报价', '补充客户签收', '重新确认预算', '合并两份纪要',
  '纠正交付日期', '确认风险说明', '补全审核结果', '复核合同附件',
];
type ReopenMode = typeof modes[number];

function makeFixture({
  mode = 'reopen_thread' as ReopenMode,
  reason = '补充交付记录',
  version = 7,
  reauthConfirmed = false,
  policyEpoch = 2,
  loseOriginalOnCloneRead = true,
  replayAt,
  replayEtag,
  domainError,
  failCommit = false,
  invalidReceipt = false,
}: {
  mode?: ReopenMode;
  reason?: string;
  version?: number;
  reauthConfirmed?: boolean;
  policyEpoch?: number;
  loseOriginalOnCloneRead?: boolean;
  replayAt?: 'lookup' | 'reserve' | 'transaction';
  replayEtag?: number;
  domainError?: ConversationDomainError;
  failCommit?: boolean;
  invalidReceipt?: boolean;
} = {}) {
  const trace: string[] = [];
  const id = 'conversation-fixture';
  const operationId = 'operation-reopen-fixture';
  const idempotencyKey = randomUUID();
  const initialThread = {
    conversationId: id, opportunityId: 'opportunity-fixture', version,
    executionMode: 'byok', selectedModelId: 'model-fixture', byosClient: null,
  };
  const rerun = mode === 'rerun_turn_with_model';
  const resume = mode === 'resume_from_human_pause';
  const latest = { ...initialThread, version: version + 1, updatedAt: new Date(0) };
  const preservedSnapshot = { versionNumber: version, reason };
  const session = { reason, mode, reauthConfirmed, preservedSnapshots: [preservedSnapshot] };
  const rerunTurnVersion = rerun ? { versionNumber: 2, modelId: 'replacement-model' } : null;
  const resumedQuestion = resume ? { answerText: '按签收版本继续' } : null;
  const leafReceipt = rerun ? { modelId: 'replacement-model', inputTokens: 10 } : null;
  const stagedSwitch = leafReceipt ? { leafReceipt, switchEvent: { reason } } : undefined;
  const historicalReceipt = { modelId: 'model-fixture', inputTokens: 5 };
  const leafReceipts = leafReceipt ? [historicalReceipt, leafReceipt] : [historicalReceipt];
  const usageByModel = rerun
    ? { 'model-fixture': 5, 'replacement-model': 10 }
    : { 'model-fixture': 5 };

  let liveThread = initialThread;
  let recorded: StoredIdempotencyRecord | undefined;
  let reserved = false;
  let locked = false;
  const cachedRecord = {
    tenantId: 'tenant-fixture',
    actorId: 'actor-fixture',
    scope: 'conversation:conversation-fixture:reopen:post',
    idempotencyKey,
    operationId,
    paramsHash: 'fixture-cache-digest',
    expectedVersion: version,
    status: 202,
    body: { ok: true, requestId: 'request-original', data: { retained: '旧回执' } },
    etagVersion: replayEtag,
    createdAt: new Date(0).toISOString(),
  } satisfies StoredIdempotencyRecord;
  const cachedReplay = { kind: 'replay', record: cachedRecord } as const;
  const commitError = new Error('Synthetic commit failed');
  const selectedInput = {
    operationId, mode, reason, reauthConfirmed,
    expectedPolicyEpoch: policyEpoch, expectedControlEpoch: policyEpoch + 10,
    ...(rerun ? { targetModelId: 'replacement-model', targetTurnId: 'turn-fixture' } : {}),
    ...(resume
      ? { questionId: 'question-fixture', selectedOptionId: 'option-fixture', answerText: '按签收版本继续' }
      : {}),
  };
  const tx = {
    reserveIdempotencyInFlight: vi.fn(async () => {
      trace.push('tx:reserve');
      return replayAt === 'transaction' ? cachedReplay : { kind: 'new' };
    }),
    upsertConversation: vi.fn(async () => { trace.push('tx:upsert'); }),
    finalizeIdempotency: vi.fn(async (_record: StoredIdempotencyRecord) => {
      trace.push('tx:finalize');
    }),
  };
  const engine = {
    hydrateFromThread: vi.fn(),
    captureSessionSnapshot: vi.fn(() => null),
    restoreSessionSnapshot: vi.fn(),
    reopenPreservingVersionAsync: vi.fn(async () => {
      trace.push('engine:stage');
      if (domainError) throw domainError;
      return {
        stagedThread: latest, stagedSwitch, session, preservedOldVersion: true,
        preservedSnapshot, previousVersionNumber: version, rerunTurnVersion, leafReceipt,
        sourceMaterialChangedWarning: invalidReceipt ? 1n : undefined,
        resumedQuestion, modelCallsExecuted: rerun ? 1 : 0,
      };
    }),
  };
  const coordinator = {
    captureConversationSnapshot: vi.fn(() => null),
    restoreConversationSnapshot: vi.fn(),
    getReadOnlyActiveSelectionForThread: () => ({
      executionMode: 'byok', modelId: 'model-fixture', byosClient: null,
    }),
    getSwitchHistory: () => [],
    getLeafReceipts: () => [historicalReceipt],
    summarizeUsageFromReceipts: vi.fn(() => usageByModel),
    publishStagedSwitch: vi.fn(() => { trace.push('switch:publish'); }),
  };
  const runtime = {
    getActiveSession: () => ({ sessionId: 'session-fixture' }),
    canAccessConversation: () => true,
    withConversationLock: async (_id: string, run: () => Promise<Response>) => {
      expect(locked).toBe(false);
      locked = true;
      trace.push('lock');
      try {
        return await run();
      } finally {
        locked = false;
        trace.push('unlock');
      }
    },
    conversations: {
      getConversation: () => liveThread,
      captureFullThreadSnapshot: () => initialThread,
      restoreFullThreadSnapshot: vi.fn(),
      preSelectExecutionModeAsync: vi.fn(async () => {
        trace.push('thread:stage');
        return { thread: latest };
      }),
      publishThread: vi.fn((thread: typeof latest) => {
        trace.push('thread:publish');
        liveThread = thread;
      }),
    },
    checkIdempotency: vi.fn((match: { paramsHash: string; expectedVersion: number }): IdempotencyLookupResult => {
      trace.push('lookup');
      if (replayAt === 'lookup') return cachedReplay;
      if (!recorded) return { kind: 'new' };
      if (recorded.expectedVersion !== match.expectedVersion) {
        return { kind: 'version_mismatch', reason: 'Original version required', expectedVersion: version };
      }
      if (recorded.paramsHash !== match.paramsHash) {
        return { kind: 'conflict', reason: 'Parameters differ from the initial request', record: recorded };
      }
      return { kind: 'replay', record: recorded };
    }),
    reserveIdempotencyInFlight: vi.fn(() => {
      trace.push('reserve');
      if (replayAt === 'reserve') return cachedReplay;
      expect(reserved).toBe(false);
      reserved = true;
      return { kind: 'new' };
    }),
    releaseIdempotencyInFlight: vi.fn(() => {
      trace.push('release');
      expect(reserved).toBe(true);
      reserved = false;
    }),
    getTenantPolicyEpoch: () => policyEpoch,
    controlPlane: { getControlEpoch: () => policyEpoch + 10 },
    createBoundConversationGuard: () => ({
      checkSync: () => ({ revoked: false, heartbeatExpired: false }),
    }),
    getExplicitSessionAuthorizedExecutionMode: () => 'byok',
    recordIdempotency: vi.fn((record: StoredIdempotencyRecord) => {
      trace.push('record');
      expect(reserved).toBe(true);
      recorded = record;
      reserved = false;
    }),
  };

  return {
    loseOriginalOnCloneRead, runtime, tx, engine, coordinator, trace, selectedInput,
    cachedRecord, commitError, latest, leafReceipts, preservedSnapshot,
    async transact(run: (transaction: typeof tx) => Promise<void>) {
      expect(locked).toBe(true);
      trace.push('tx:begin');
      await run(tx);
      if (failCommit) {
        trace.push('tx:rollback');
        throw commitError;
      }
      trace.push('tx:commit');
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    request(requestId: string, options: { ifMatch?: string | null; reason?: string; key?: boolean } = {}) {
      const headers = new Headers({ 'content-type': 'application/json', 'x-request-id': requestId });
      const ifMatch = options.ifMatch === undefined ? `"v${version}"` : options.ifMatch;
      if (ifMatch !== null) headers.set('if-match', ifMatch);
      if (options.key !== false) headers.set('idempotency-key', idempotencyKey);
      const body = { ...selectedInput, reason: options.reason ?? reason };
      return POST(new Request(`http://fixture.invalid/api/v1/conversations/${id}/reopen`, {
        method: 'POST', headers, body: JSON.stringify(body),
      }), { params: Promise.resolve({ id }) });
    },
    expectedReceipt(requestId: string) {
      return {
        ok: true, status: 200, requestId, operationId,
        meta: {
          workRev: version + 1, planRev: 1, graphRev: 1, nodeRev: 1,
          policyEpoch, controlEpoch: policyEpoch + 10,
          allowedActions: ['send_message', 'switch_model', 'reopen_conversation'],
          blockingReasons: [],
        },
        data: {
          conversation: {
            conversationId: id, opportunityId: 'opportunity-fixture', version: version + 1,
            executionMode: 'byok', selectedModelId: 'model-fixture', byosClient: null,
            updatedAt: '1970-01-01T00:00:00.000Z',
          },
          session: {
            reason, mode, reauthConfirmed,
            preservedSnapshots: [{ versionNumber: version, reason }],
          },
          preservedOldVersion: true, preservedSnapshot: { versionNumber: version, reason },
          previousVersionNumber: version, newVersionNumber: version + 1,
          rerunTurnVersion, leafReceipt, leafReceipts, usageByModel, resumedQuestion,
          modelCallsExecuted: rerun ? 1 : 0,
        },
      };
    },
  };
}

let fixture: ReturnType<typeof makeFixture>;

function expectHeaders(response: Response, {
  requestId, etag, replayed = false, additional = {},
}: {
  requestId: string;
  etag?: number;
  replayed?: boolean;
  additional?: Record<string, string>;
}) {
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-request-id': requestId,
    ...(etag !== undefined ? { etag: `"v${etag}"` } : {}),
    ...(replayed ? { 'x-idempotency-replayed': 'true' } : {}),
    ...additional,
  });
}

it.each([
  { name: 'normal control', inject: false },
  { name: 'clone loss regression', inject: true },
])('$name: returns a readable first receipt after commit and replays it without writes', async ({ inject }) => {
  const businessCases = new Set<string>();
  const receiptCases = new Set<string>();
  let disturbed = 0;
  let unreadable = 0;

  for (const mode of modes) {
    for (const reason of reasons) {
      for (const version of [1, 3, 4, 8, 13, 21, 34, 55]) {
        for (const reauthConfirmed of [false, true]) {
          for (const policyEpoch of [2, 9, 35]) {
            fixture = makeFixture({ mode, reason, version, reauthConfirmed, policyEpoch, loseOriginalOnCloneRead: inject });
            const first = await fixture.request('request-first');
            const expected = fixture.expectedReceipt('request-first');
            expect(first.status).toBe(200);
            expectHeaders(first, { requestId: 'request-first', etag: version + 1 });
            if (first.bodyUsed) disturbed++;
            const initial = await first.json().then(
              (body: unknown) => ({ ok: true as const, body }),
              (error: unknown) => ({ ok: false as const, error }),
            );
            if (initial.ok) {
              expect(initial.body).toEqual(expected);
              expect(first.bodyUsed).toBe(true);
            } else {
              expect(initial.error).toBeInstanceOf(TypeError);
              unreadable++;
            }

            const repeat = await fixture.request('request-repeat');
            expect(repeat.status).toBe(200);
            expectHeaders(repeat, { requestId: 'request-repeat', etag: version + 1, replayed: true });
            expect(repeat.bodyUsed).toBe(false);
            const replayed = await repeat.json() as typeof expected;
            expect(replayed).toEqual(expected);
            businessCases.add(JSON.stringify([mode, reason, version, reauthConfirmed, policyEpoch]));
            receiptCases.add(JSON.stringify([
              replayed.data.session.mode, replayed.data.session.reason,
              replayed.data.previousVersionNumber, replayed.data.session.reauthConfirmed,
              replayed.meta.policyEpoch,
            ]));

            const isRerun = mode === 'rerun_turn_with_model';
            expect(fixture.engine.reopenPreservingVersionAsync).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({
                ...fixture.selectedInput, preservePreviousVersion: true, currentPolicyEpoch: policyEpoch,
                currentControlEpoch: policyEpoch + 10, stageOnly: true, requireBoundRevocationCheck: true,
              }),
            );
            expect(fixture.tx.upsertConversation).toHaveBeenCalledExactlyOnceWith(fixture.latest, {
              expectedPreviousVersion: version,
              switchHistory: isRerun ? [{ reason }] : [],
              leafReceipts: fixture.leafReceipts,
              preservedSnapshots: [fixture.preservedSnapshot],
            });
            const record = expect.objectContaining({
              status: 200, body: expected, etagVersion: version + 1,
              expectedVersion: version, outcomeStatus: 'completed',
            });
            expect(fixture.tx.finalizeIdempotency).toHaveBeenCalledExactlyOnceWith(record);
            expect(fixture.runtime.recordIdempotency).toHaveBeenCalledExactlyOnceWith(record);
            expect(fixture.trace).toEqual([
              'lock', 'lookup', 'reserve', 'engine:stage', ...(isRerun ? [] : ['thread:stage']),
              'tx:begin', 'tx:reserve', 'tx:upsert', 'tx:finalize', 'tx:commit', 'thread:publish',
              ...(isRerun ? ['switch:publish'] : []), 'record', 'unlock',
              'lock', 'lookup', 'unlock',
            ]);
          }
        }
      }
    }
  }

  console.log(`R9E_CASES=${businessCases.size}`);
  console.log(`R9E_DISTURBED=${disturbed} R9E_UNREADABLE=${unreadable}`);
  expect(businessCases.size).toBe(1152);
  expect(receiptCases.size).toBe(businessCases.size);
  expect({ disturbed, unreadable }).toEqual({ disturbed: 0, unreadable: 0 });
}, 30_000);

it.each([
  { source: 'lookup', etag: 0, trace: ['lock', 'lookup', 'unlock'] },
  { source: 'reserve', etag: undefined, trace: ['lock', 'lookup', 'reserve', 'unlock'] },
  {
    source: 'transaction', etag: 81,
    trace: [
      'lock', 'lookup', 'reserve', 'engine:stage', 'thread:stage',
      'tx:begin', 'tx:reserve', 'tx:commit', 'release', 'unlock',
    ],
  },
] as const)('preserves a readable $source replay with stored status, ETag and JSON', async ({ source, etag, trace }) => {
  fixture = makeFixture({ replayAt: source, replayEtag: etag });
  const response = await fixture.request('request-replay');
  expect(response.status).toBe(202);
  expectHeaders(response, { requestId: 'request-replay', etag, replayed: true });
  expect(response.bodyUsed).toBe(false);
  expect(await response.json()).toEqual(fixture.cachedRecord.body);
  expect(fixture.tx.upsertConversation).not.toHaveBeenCalled();
  expect(fixture.tx.finalizeIdempotency).not.toHaveBeenCalled();
  expect(fixture.runtime.conversations.publishThread).not.toHaveBeenCalled();
  expect(fixture.runtime.recordIdempotency).not.toHaveBeenCalled();
  expect(fixture.trace).toEqual(trace);
});

it('applies mandatory strong If-Match before replay and rejects mismatched keys and versions', async () => {
  fixture = makeFixture();
  const initial = await fixture.request('request-first');
  expect(initial.status).toBe(200);

  for (const { ifMatch, reason, status, code } of [
    { ifMatch: null, status: 412, code: 'PRECONDITION_REQUIRED' },
    { ifMatch: 'W/"v7"', status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
    { ifMatch: '"v8"', status: 412, code: 'PRECONDITION_VERSION_MISMATCH' },
    { ifMatch: '"v7"', reason: '替换合同版本', status: 409, code: 'CONFLICT_PARAMS_OR_INVALIDATED' },
  ]) {
    const response = await fixture.request('request-error', { ifMatch, reason });
    expect(response.status).toBe(status);
    expectHeaders(response, { requestId: 'request-error' });
    expect(await response.json()).toMatchObject({ ok: false, status, code, requestId: 'request-error' });
  }
  // One original lookup and two well-formed repeats; missing or weak ETags never reach replay.
  expect(fixture.runtime.checkIdempotency).toHaveBeenCalledTimes(3);
  expect(fixture.tx.upsertConversation).toHaveBeenCalledTimes(1);
  expect(fixture.tx.finalizeIdempotency).toHaveBeenCalledTimes(1);
  expect(fixture.runtime.conversations.publishThread).toHaveBeenCalledTimes(1);

  fixture = makeFixture();
  const missingKey = await fixture.request('request-missing-key', { key: false });
  expect(missingKey.status).toBe(400);
  expect(await missingKey.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  expect(fixture.engine.reopenPreservingVersionAsync).not.toHaveBeenCalled();
});

it.each([
  { failCommit: true, invalidReceipt: false, status: 503, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK' },
  { failCommit: false, invalidReceipt: true, status: 422, code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' },
])('restores staged state without publishing after a $status failure', async ({
  failCommit, invalidReceipt, status, code,
}) => {
  fixture = makeFixture({ failCommit, invalidReceipt });
  const response = await fixture.request('request-failure');
  expect(response.status).toBe(status);
  expectHeaders(response, {
    requestId: 'request-failure',
    additional: failCommit ? { 'x-opcorbit-error-reason': 'PG_CORE_PERSISTENCE_UNAVAILABLE' } : {},
  });
  expect(await response.json()).toMatchObject({ code, ok: false, status });
  expect(fixture.trace).toEqual([
    'lock', 'lookup', 'reserve', 'engine:stage', 'thread:stage',
    ...(failCommit ? ['tx:begin', 'tx:reserve', 'tx:upsert', 'tx:finalize', 'tx:rollback'] : []),
    'release', 'unlock',
  ]);
  expect(fixture.runtime.conversations.restoreFullThreadSnapshot).toHaveBeenCalledTimes(1);
  expect(fixture.coordinator.restoreConversationSnapshot).toHaveBeenCalledTimes(1);
  expect(fixture.engine.restoreSessionSnapshot).toHaveBeenCalledTimes(2);
  expect(fixture.runtime.conversations.publishThread).not.toHaveBeenCalled();
  expect(fixture.runtime.recordIdempotency).not.toHaveBeenCalled();
});

it('retains timeout status, correlation headers, and the durable outcome on a retry', async () => {
  fixture = makeFixture({
    mode: 'rerun_turn_with_model',
    domainError: new ConversationDomainError('BYOS_EXECUTION_TIMEOUT', 'Synthetic timeout', 504, {
      runId: 'synthetic-run', auditEventId: 'synthetic-audit',
    }),
  });
  const first = await fixture.request('request-timeout');
  expect(first.status).toBe(503);
  expectHeaders(first, {
    requestId: 'request-timeout',
    additional: { 'x-opcorbit-run-id': 'synthetic-run', 'x-opcorbit-audit-event-id': 'synthetic-audit' },
  });
  expect(await first.json()).toMatchObject({
    code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
    message: 'Conversation reopen execution timed out with unknown remote outcome',
  });
  const repeat = await fixture.request('request-retry');
  const outcome = {
    ok: false, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', runId: 'synthetic-run', auditEventId: 'synthetic-audit',
  };
  expect(repeat.status).toBe(504);
  expectHeaders(repeat, { requestId: 'request-retry', replayed: true });
  expect(await repeat.json()).toEqual(outcome);
  expect(fixture.runtime.recordIdempotency).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcomeStatus: 'outcome_unknown', status: 504, body: outcome }),
  );
  expect(fixture.engine.reopenPreservingVersionAsync).toHaveBeenCalledTimes(1);
  expect(fixture.tx.reserveIdempotencyInFlight).not.toHaveBeenCalled();
  expect(fixture.runtime.releaseIdempotencyInFlight).not.toHaveBeenCalled();
  expect(fixture.runtime.conversations.publishThread).not.toHaveBeenCalled();
});
