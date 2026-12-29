import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../../app/api/v1/inbox/[id]/read/route';
import { SESSION_COOKIE_NAME, signSessionCookieValue } from '@/http/auth-context';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  type CorePersistenceTx,
} from '@/http/core-persistence';
import {
  RuntimeState,
  type RuntimeInboxItem,
  type StoredIdempotencyRecord,
} from '@/http/runtime-state';

const inboxId = 'inb_r9n_fixture';
const actorId = 'approver_a';
const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const scope = `inbox:${inboxId}:read:post`;
const paramsHash = createHash('sha256')
  .update(JSON.stringify({ action: 'mark_read', inboxId }))
  .digest('hex');
const firstRequestId = 'req_r9n_first';
const repeatRequestId = 'req_r9n_repeat';

type InboxPersistence = Pick<
  CorePersistenceTx,
  'reserveIdempotencyInFlight' | 'upsertInboxItem' | 'finalizeIdempotency'
>;
let runtime: RuntimeState;
let cookie: string;
let persistence: InboxPersistence;
let events: string[];
let recorded: StoredIdempotencyRecord | undefined;
let cloneFault: boolean;
let hydrationError: Error | undefined;
let commitError: Error | undefined;

vi.mock('@/http', async (importOriginal) => {
  const http = await importOriginal<typeof import('@/http')>();
  return {
    ...http,
    getRuntimeState: () => runtime,
    ensureCoreStateHydratedFromPg: async () => {
      if (hydrationError) throw hydrationError;
      return true;
    },
    withCorePersistenceTransaction: async (
      state: RuntimeState,
      mutate: (tx: InboxPersistence) => Promise<void>,
    ) => {
      expect(state).toBe(runtime);
      const beforeCommit = structuredClone(state.inboxItems.get(inboxId));
      events.push('begin');
      await mutate(persistence);
      expect(state.inboxItems.get(inboxId)).toEqual(beforeCommit);
      expect(events).not.toContain('publish');
      expect(events).not.toContain('record');
      if (commitError) {
        events.push('rollback');
        throw commitError;
      }
      events.push('commit');
      return true;
    },
    apiSuccessResponse: (options: Parameters<typeof http.apiSuccessResponse>[0]) => {
      const response = http.apiSuccessResponse(options);
      if (cloneFault) {
        // Simulate the Node failure on this response alone after the clone JSON is read.
        const cloneResponse = response.clone.bind(response);
        response.clone = () => {
          const clone = cloneResponse();
          const readJson = clone.json.bind(clone);
          clone.json = async () => {
            const json: unknown = await readJson();
            await response.arrayBuffer();
            return json;
          };
          return clone;
        };
      }
      return response;
    },
  };
});

beforeEach(() => {
  runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
  runtime.inboxItems.clear();
  const session = runtime.createSession({ actorId, tenantId });
  if (!session) throw new Error('Synthetic session creation failed');
  cookie = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(session.sessionId, runtime.getAuthSecret())}`;

  events = [];
  recorded = undefined;
  cloneFault = false;
  hydrationError = undefined;
  commitError = undefined;
  persistence = {
    reserveIdempotencyInFlight: async () => {
      events.push('reserve');
      return { kind: 'reserved' };
    },
    upsertInboxItem: async () => {
      events.push('upsert');
    },
    finalizeIdempotency: async (record) => {
      events.push('finalize');
      recorded = structuredClone(record);
    },
  };
  const publish = runtime.publishInboxItem.bind(runtime);
  vi.spyOn(runtime, 'publishInboxItem').mockImplementation((item) => {
    events.push('publish');
    publish(item);
  });
  const remember = runtime.recordIdempotency.bind(runtime);
  vi.spyOn(runtime, 'recordIdempotency').mockImplementation((record) => {
    events.push('record');
    remember(record);
  });
});

function seedInbox(overrides: Partial<RuntimeInboxItem> = {}): RuntimeInboxItem {
  const item: RuntimeInboxItem = {
    inboxId, tenantId, projectId,
    recipientActorId: actorId,
    sourceResourceType: 'work_item',
    sourceResourceId: 'source_r9n_fixture',
    sourceVersion: 1,
    category: 'approval_required',
    title: 'Synthetic approval',
    summary: 'Review the evidence',
    isRead: false,
    closed: false,
    approvalSigned: false,
    revokedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  runtime.inboxItems.set(item.inboxId, structuredClone(item));
  return item;
}

function markRead(
  item: RuntimeInboxItem,
  idempotencyKey: string,
  operationId: string | null,
  requestId = firstRequestId,
  overrideHeaders?: (headers: Headers) => void,
) {
  const headers = new Headers({
    cookie,
    'idempotency-key': idempotencyKey,
    'if-match': `"v${item.sourceVersion}"`,
    'x-request-id': requestId,
  });
  if (operationId !== null) headers.set('x-operation-id', operationId);
  overrideHeaders?.(headers);
  return POST(new Request(`https://inbox.invalid/api/v1/inbox/${item.inboxId}/read`, {
    method: 'POST',
    headers,
  }), { params: Promise.resolve({ id: item.inboxId }) });
}

function expectHeaders(response: Response, requestId: string, etag?: number, replayed = false) {
  expect(Object.fromEntries(response.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-request-id': requestId,
    ...(etag === undefined ? {} : { etag: `"v${etag}"` }),
    ...(replayed ? { 'x-idempotency-replayed': 'true' } : {}),
  });
}

async function checkReceipt(item: RuntimeInboxItem, operationId: string | null) {
  events = [];
  const idempotencyKey = randomUUID();
  const reserve = vi.spyOn(persistence, 'reserveIdempotencyInFlight');
  const upsert = vi.spyOn(persistence, 'upsertInboxItem');
  const finalize = vi.spyOn(persistence, 'finalizeIdempotency');
  const before = Date.now();
  const first = await markRead(item, idempotencyKey, operationId);
  const after = Date.now();

  expect(first.status).toBe(200);
  expectHeaders(first, firstRequestId, item.sourceVersion);
  const usedBeforeRead = first.bodyUsed;
  const firstRead = await first.json().catch((error: Error) => ({ readError: error.message }));

  // Derive expected fields from the input. Only the server-generated time is observed.
  const persistedAt = recorded?.createdAt ?? '';
  expect(new Date(persistedAt).toISOString()).toBe(persistedAt);
  expect(Date.parse(persistedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(persistedAt)).toBeLessThanOrEqual(after);
  const readItem = { ...item, isRead: true, closed: false, approvalSigned: false };
  const expected = {
    ok: true,
    status: 200,
    requestId: firstRequestId,
    operationId,
    meta: {
      workRev: item.sourceVersion,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: 1,
      controlEpoch: 1,
      allowedActions: ['open_source_resource'],
      blockingReasons: ['read_does_not_close_or_sign_approval'],
    },
    data: {
      item: readItem,
      readDoesNotClose: true,
      closed: false,
      approvalSigned: false,
      persistedAt,
    },
  };
  const reservation = {
    tenantId, actorId, scope, idempotencyKey, operationId, paramsHash,
    expectedVersion: item.sourceVersion,
    createdAt: persistedAt,
  };
  expect(reserve.mock.calls).toEqual([[reservation]]);
  expect(upsert.mock.calls).toEqual([[readItem, persistedAt]]);
  expect(finalize.mock.calls).toEqual([[{
    ...reservation, outcomeStatus: 'completed', status: 200, body: expected,
    etagVersion: item.sourceVersion,
  }]]);
  reserve.mockRestore();
  upsert.mockRestore();
  finalize.mockRestore();
  expect(runtime.inboxItems.get(inboxId)).toEqual(readItem);

  const replay = await markRead(item, idempotencyKey, operationId, repeatRequestId);
  expect(replay.status).toBe(200);
  expectHeaders(replay, repeatRequestId, item.sourceVersion, true);
  expect(replay.bodyUsed).toBe(false);
  expect(await replay.json()).toEqual(expected);
  expect(events).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'commit', 'publish', 'record']);
  expect({ usedBeforeRead, body: firstRead }, 'First response after commit and verified replay')
    .toEqual({ usedBeforeRead: false, body: expected });
}

describe('R9N inbox read route', () => {
  it('normal control: commits and returns a readable receipt and memory replay', async () => {
    await checkReceipt(seedInbox(), randomUUID());
  });

  it('keeps the first receipt readable after commit when reading a clone would invalidate the original', async () => {
    cloneFault = true;
    const sources = [
      { sourceResourceType: 'opportunity', category: 'evidence_invalidated' },
      { sourceResourceType: 'work_item', category: 'approval_required' },
      { sourceResourceType: 'handoff', category: 'handoff_reply' },
      { sourceResourceType: 'deliverable_draft', category: 'approval_required' },
    ] as const satisfies readonly Pick<RuntimeInboxItem, 'sourceResourceType' | 'category'>[];
    const revisions = [1, 2, 7, 12, 32, 99, 256, 1024];
    const messages = [
      { title: 'Review', summary: 'Plain ASCII' },
      { title: '证据到齐', summary: '请复核并确认' },
      { title: 'Handoff 📬', summary: 'Office 👩‍💻' },
      { title: 'Quotes "review"', summary: 'first line\nsecond line\t\\path' },
      { title: 'Cafe\u0301', summary: 'Combining marks' },
      { title: 'Bid / A&B', summary: '<draft> normalized?' },
      { title: 'Review ready', summary: '' },
      { title: 'Long evidence', summary: '段落\n'.repeat(256) },
    ];
    const scenarios = [
      { isRead: false, operation: true },
      { isRead: false, operation: false },
      { isRead: true, operation: true },
      { isRead: true, operation: false },
    ];
    const matrix = sources.flatMap((source) =>
      revisions.flatMap((sourceVersion) =>
        messages.flatMap((message) =>
          scenarios.map(({ isRead, operation }) => ({
            item: { ...source, ...message, sourceVersion, isRead },
            operation,
          })),
        ),
      ),
    );
    const checked = new Set<string>();
    for (const { item, operation } of matrix) {
      const signature = JSON.stringify([item, operation]);
      expect(checked.has(signature)).toBe(false);
      await checkReceipt(seedInbox(item), operation ? randomUUID() : null);
      checked.add(signature);
    }
    expect(checked.size).toBe(1024);
    console.info(`R9N_CASES=${checked.size}`);
  }, 30_000);

  it.each([37, undefined])('returns the durable replay status, body and optional ETag (%s)', async (etagVersion) => {
    cloneFault = true;
    const item = seedInbox();
    const idempotencyKey = randomUUID();
    const operationId = randomUUID();
    const originalBody = { ok: true, status: 202, requestId: 'req_r9n_durable', data: { original: ['旧回执'] } };
    persistence.reserveIdempotencyInFlight = async () => {
      events.push('replay');
      return {
        kind: 'replay',
        record: {
          tenantId, actorId, scope, idempotencyKey, operationId, paramsHash,
          status: 202, body: originalBody, etagVersion, expectedVersion: item.sourceVersion,
          outcomeStatus: 'completed', runId: null, auditEventId: null, createdAt: item.createdAt,
        },
      };
    };

    for (const requestId of [firstRequestId, repeatRequestId]) {
      const response = await markRead(item, idempotencyKey, operationId, requestId);
      expect(response.status).toBe(202);
      expectHeaders(response, requestId, etagVersion, true);
      expect(response.bodyUsed).toBe(false);
      expect(await response.json()).toEqual(originalBody);
    }
    expect(events).toEqual(['begin', 'replay', 'commit', 'begin', 'replay', 'commit']);
    expect(runtime.inboxItems.get(inboxId)).toEqual(item);
  });

  it('enforces auth, uniform 404, preconditions, keys and revocation before returning a cached body', async () => {
    cloneFault = true;
    const item = seedInbox();
    const key = randomUUID();
    const operationId = randomUUID();
    expect((await markRead(item, key, operationId)).status).toBe(200);
    events = [];
    const cases: Array<{
      status: number;
      code: string;
      mutate: (headers: Headers) => void;
      clearClientCache: boolean;
    }> = [
      { status: 401, code: 'UNAUTHENTICATED_CLEAR_SCREEN', mutate: (h) => h.delete('cookie'), clearClientCache: true },
      { status: 412, code: 'PRECONDITION_REQUIRED', mutate: (h) => h.delete('if-match'), clearClientCache: false },
      { status: 412, code: 'PRECONDITION_VERSION_MISMATCH', mutate: (h) => h.set('if-match', 'W/"v1"'), clearClientCache: false },
      { status: 412, code: 'PRECONDITION_VERSION_MISMATCH', mutate: (h) => h.set('if-match', '"v2"'), clearClientCache: false },
      { status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED', mutate: (h) => h.delete('idempotency-key'), clearClientCache: false },
    ];
    for (const { status, code, mutate, clearClientCache } of cases) {
      const response = await markRead(item, key, operationId, repeatRequestId, mutate);
      expect(response.status).toBe(status);
      expectHeaders(response, repeatRequestId);
      expect(await response.json()).toMatchObject({
        ok: false, status, code, requestId: repeatRequestId, clearClientCache,
      });
    }

    const inaccessible = seedInbox({ recipientActorId: 'unauthorized_c' });
    const denied = await markRead(inaccessible, key, operationId, repeatRequestId);
    const missing = await markRead({ ...item, inboxId: 'inb_r9n_missing' }, key, operationId);
    for (const response of [denied, missing]) {
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');
    }
    expect(denied.headers.get('x-request-id')).toBe(repeatRequestId);
    expect(missing.headers.get('x-request-id')).toBe(firstRequestId);

    seedInbox();
    runtime.controlPlane.bumpControlEpoch(tenantId, null);
    const revoked = await markRead(item, key, operationId, repeatRequestId);
    expect(revoked.status).toBe(409);
    expectHeaders(revoked, repeatRequestId);
    expect(await revoked.json()).toMatchObject({
      code: 'CONTROL_EPOCH_STALE', operationId, clearClientCache: true,
    });
    expect(events).toEqual([]);
  });

  it('preserves idempotency conflict, stage-time 404 and persistence errors without publishing or retrying', async () => {
    cloneFault = true;
    const item = seedInbox();
    const key = randomUUID();
    const operationId = randomUUID();
    const assertError = async (status: number, code: string) => {
      const response = await markRead(item, key, operationId);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code, requestId: firstRequestId });
      expect(response.headers.has('x-idempotency-replayed')).toBe(false);
      return response;
    };

    hydrationError = new CorePersistenceUnavailableError('Synthetic hydration failure');
    const unavailable = await assertError(503, 'CHANNEL_UNAVAILABLE_NO_FALLBACK');
    expect(unavailable.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
    expect(events).toEqual([]);
    hydrationError = undefined;

    const stage = vi.spyOn(runtime, 'stageMarkInboxRead').mockReturnValueOnce(null);
    const missing = await markRead(item, key, operationId);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ code: 'NOT_FOUND', message: 'Resource not found' });
    expect(events).toEqual([]);
    stage.mockRestore();

    commitError = new DurableVersionConflictError(412, 'PRECONDITION_VERSION_MISMATCH', 'Synthetic durable version conflict');
    await assertError(412, 'PRECONDITION_VERSION_MISMATCH');
    expect(events).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'rollback']);
    expect(runtime.inboxItems.get(inboxId)).toEqual(item);

    events = [];
    const retryAfterFailure = await markRead(item, key, operationId);
    expect(retryAfterFailure.status).toBe(412);
    expect(await retryAfterFailure.json()).toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH' });
    expect(events).toEqual(['begin', 'reserve', 'upsert', 'finalize', 'rollback']);
    expect(runtime.inboxItems.get(inboxId)).toEqual(item);

    if (!recorded) throw new Error('Expected a staged idempotency record');
    runtime.recordIdempotency({ ...recorded, paramsHash: 'different-parameters' });
    events = [];
    await assertError(409, 'CONFLICT_PARAMS_OR_INVALIDATED');
    expect(events).toEqual([]);
  });
});
