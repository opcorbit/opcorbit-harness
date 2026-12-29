import { randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { ArtifactVaultService } from '@/artifacts';
import { ReleaseStore } from '@/domain/releases';
import { DeliverableStore, type ManagedDeliverableDraft } from '@/domain/marketing';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  RuntimeState,
  type CorePersistenceTx,
  type StoredIdempotencyRecord,
} from '@/http';
import { POST } from '../../../app/api/v1/deliverables/[id]/return/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const isolated = vi.hoisted(() => ({
  failAfterCloneRead: false,
  getStore: vi.fn(),
  getRuntime: vi.fn(),
  hydrate: vi.fn<typeof import('@/http').ensureCoreStateHydratedFromPg>(),
  transact: vi.fn<typeof import('@/http').withCorePersistenceTransaction>(),
}));

vi.mock('@/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/http')>()),
  getRuntimeState: isolated.getRuntime,
  ensureCoreStateHydratedFromPg: isolated.hydrate,
  withCorePersistenceTransaction: isolated.transact,
}));

vi.mock('@/domain/marketing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/domain/marketing')>()),
  getDeliverableStore: isolated.getStore,
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();

  function simulateCloneInvalidation(response: Response): void {
    if (!isolated.failAfterCloneRead) return;
    const clone = response.clone.bind(response);
    vi.spyOn(response, 'clone').mockImplementation(() => {
      const copy = clone();
      const readJson = copy.json.bind(copy);
      vi.spyOn(copy, 'json').mockImplementation(async () => {
        const data: unknown = await readJson();
        // Model the original stream becoming unusable once the clone was read.
        await response.arrayBuffer();
        return data;
      });
      return copy;
    });
  }

  return {
    ...actual,
    NextResponse: class extends actual.NextResponse {
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        super(body, init);
        simulateCloneInvalidation(this);
      }

      static json<JsonBody>(body: JsonBody, init?: ResponseInit) {
        const response = actual.NextResponse.json(body, init);
        simulateCloneInvalidation(response);
        return response;
      }
    },
  };
});

const id = 'drf_synthetic_r9k';
const releaseId = 'rel_synthetic_r9k';
const requestId = 'req_synthetic_first';
const replayRequestId = 'req_synthetic_repeat';
const scope = `deliverables:${id}:return`;
const actorId = 'reviewer_b';
const controlEpoch = 2;
const timestamp = '2026-12-28T00:00:00.000Z';

interface ReturnCase {
  version: number;
  evidenceVersion: number;
  policyEpoch: number;
  returnReason: string;
  requiredChanges: string[];
  versionInHeader: boolean;
  operationId?: string;
}

const example: ReturnCase = {
  version: 3,
  evidenceVersion: 5,
  policyEpoch: 8,
  returnReason: '补充内部审阅的边界说明',
  requiredChanges: ['补充报价范围', '修正术语'],
  versionInHeader: true,
  operationId: 'op_synthetic_example',
};

function makeRuntime(): RuntimeState {
  const passcodes = Object.fromEntries(
    loadSyntheticFixtures().actors.map(({ actorId }) => [actorId, randomUUID()]),
  );
  vi.stubEnv('OPCORBIT_ACTOR_PASSCODES_JSON', JSON.stringify(passcodes));
  try {
    const runtime = new RuntimeState({ authSecret: randomBytes(32).toString('hex') });
    runtime.controlPlane.bumpControlEpoch(runtime.tenant.tenantId, 'opp_alpha_001');
    return runtime;
  } finally {
    vi.unstubAllEnvs();
  }
}

function setup() {
  const runtime = makeRuntime();
  const releases = new ReleaseStore();
  const store = new DeliverableStore(releases, new ArtifactVaultService(releases));
  const headers = createSignedAuthHeaders(actorId, {}, runtime);
  isolated.getRuntime.mockReturnValue(runtime);
  isolated.getStore.mockReturnValue(store);
  isolated.hydrate.mockResolvedValue(false);
  return { runtime, store, headers };
}

function seedDraft(store: DeliverableStore, item: ReturnCase): ManagedDeliverableDraft {
  const draft: ManagedDeliverableDraft = {
    record: {
      draftId: id,
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      opportunityId: 'opp_alpha_001',
      releaseId,
      artifactId: null,
      version: item.version,
      status: 'draft_pending_review',
      title: '合成内部审阅交付件',
      sections: [
        { sectionKey: 'deliverable_scope_boundary', heading: '边界', bodyMarkdown: '仅限内部审阅' },
      ],
      renderedSha256: '0'.repeat(64),
      evidenceVersion: item.evidenceVersion,
      policyEpoch: item.policyEpoch,
      externalDistributionForbidden: true,
      returnReason: null,
      reviewerActorId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    markdown: '## 边界\n仅限内部审阅',
    visibleToOperator: true,
    priorDraftId: null,
    revisionIntent: null,
    requiredChanges: [],
    approvalDecision: null,
    stage03HistoryInherited: false,
  };
  store.drafts.set(id, draft);
  return draft;
}

function makeRequest(
  authHeaders: HeadersInit,
  key: string | null,
  item: ReturnCase,
  options: { trace?: string; ifMatch?: string; rawBody?: string; release?: string } = {},
): Request {
  const headers = new Headers(authHeaders);
  headers.set('x-request-id', options.trace ?? requestId);
  if (key !== null) headers.set('idempotency-key', key);
  if (options.ifMatch !== undefined || item.versionInHeader) {
    headers.set('if-match', options.ifMatch ?? `"v${item.version}"`);
  }
  return new Request(`http://r9k.invalid/api/v1/deliverables/${id}/return`, {
    method: 'POST',
    headers,
    body: options.rawBody ?? JSON.stringify({
      operationId: item.operationId,
      releaseId: options.release ?? releaseId,
      returnReason: item.returnReason,
      requiredChanges: item.requiredChanges,
      ifMatchVersion: item.versionInHeader ? item.version + 1 : item.version,
    }),
  });
}

const call = (request: Request, draftId = id) =>
  POST(request, { params: Promise.resolve({ id: draftId }) });

type PgReservation = Awaited<ReturnType<CorePersistenceTx['reserveIdempotencyInFlight']>>;
type ReturnTx = Pick<CorePersistenceTx,
  'reserveIdempotencyInFlight' | 'lockReleaseForUpdate' |
  'assertDeliverableDraftMutableForReturn' | 'upsertDeliverableDraft' | 'finalizeIdempotency'
>;

function stubTransaction(
  store: DeliverableStore,
  { reservation, commitError }: { reservation?: PgReservation; commitError?: Error } = {},
) {
  const events: string[] = [];
  const assertStillPending = () => {
    expect(store.drafts.get(id)?.record.status).toBe('draft_pending_review');
  };
  const tx = {
    reserveIdempotencyInFlight: vi.fn<ReturnTx['reserveIdempotencyInFlight']>(async () => {
      events.push('reserve');
      return reservation ?? { kind: 'reserved' };
    }),
    lockReleaseForUpdate: vi.fn<ReturnTx['lockReleaseForUpdate']>(async () => {
      events.push('release lock');
      return null;
    }),
    assertDeliverableDraftMutableForReturn: vi.fn<ReturnTx['assertDeliverableDraftMutableForReturn']>(
      async () => {
        events.push('draft lock');
        assertStillPending();
        return null;
      },
    ),
    upsertDeliverableDraft: vi.fn<ReturnTx['upsertDeliverableDraft']>(async () => {
      events.push('upsert');
      assertStillPending();
    }),
    finalizeIdempotency: vi.fn<ReturnTx['finalizeIdempotency']>(async () => {
      events.push('finalize');
      assertStillPending();
    }),
  } satisfies ReturnTx;
  const returnTx: ReturnTx = tx;
  isolated.transact.mockImplementation(async (_runtime, action) => {
    events.push('begin');
    await action(returnTx as CorePersistenceTx);
    assertStillPending();
    if (commitError) {
      events.push('rollback');
      throw commitError;
    }
    events.push('commit');
    return true;
  });
  return { tx, events };
}

const jsonHeaders = {
  'cache-control': 'no-store',
  'content-type': 'application/json',
};

function expectError(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.bodyUsed).toBe(false);
  return response.json();
}

async function checkFirstAndReplay(fixture: ReturnType<typeof setup>, item: ReturnCase) {
  const { store, runtime, headers } = fixture;
  const seed = seedDraft(store, item);
  const key = randomUUID();
  const { tx, events } = stubTransaction(store);
  const start = Date.now();
  const first = await call(makeRequest(headers, key, item));
  const published = store.drafts.get(id);
  expect(events).toEqual(['begin', 'reserve', 'release lock', 'draft lock', 'upsert', 'finalize', 'commit']);
  expect(published?.record.status).toBe('returned_for_revision');
  expect(tx.lockReleaseForUpdate).toHaveBeenCalledExactlyOnceWith(releaseId);
  expect(tx.assertDeliverableDraftMutableForReturn).toHaveBeenCalledExactlyOnceWith(id, item.version);
  expect(first.status).toBe(200);
  expect(Object.fromEntries(first.headers)).toEqual({
    ...jsonHeaders,
    etag: `"v${item.version}"`,
    'x-request-id': requestId,
  });

  const returnedAt = published?.record.updatedAt ?? '';
  expect(new Date(returnedAt).toISOString()).toBe(returnedAt);
  expect(Date.parse(returnedAt)).toBeGreaterThanOrEqual(start);
  expect(Date.parse(returnedAt)).toBeLessThanOrEqual(Date.now());
  const expectedDraft = {
    ...seed,
    record: {
      ...seed.record,
      status: 'returned_for_revision',
      returnReason: item.returnReason,
      reviewerActorId: actorId,
      updatedAt: returnedAt,
    },
    requiredChanges: item.requiredChanges,
  };
  const expected = {
    ok: true,
    status: 200,
    requestId,
    operationId: item.operationId ?? null,
    meta: {
      workRev: item.evidenceVersion,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: item.policyEpoch,
      controlEpoch,
      allowedActions: ['redraft_deliverable_version'],
      blockingReasons: ['returned_for_revision_download_blocked'],
    },
    data: { deliverable: expectedDraft },
  };
  expect(published).toEqual(expectedDraft);
  expect(tx.upsertDeliverableDraft).toHaveBeenCalledExactlyOnceWith(expectedDraft, {
    enforceMonotonicUpdate: true,
    stagedArtifactEntry: null,
  });
  expect(tx.finalizeIdempotency).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    body: expected,
    status: 200,
    outcomeStatus: 'completed',
    scope,
    expectedVersion: item.version,
    etagVersion: item.version,
  }));
  const replay = await call(makeRequest(headers, key, item, { trace: replayRequestId }));
  expect(replay.status).toBe(200);
  expect(Object.fromEntries(replay.headers)).toEqual({
    ...jsonHeaders,
    'x-idempotency-replayed': 'true',
  });
  expect(replay.bodyUsed).toBe(false);
  expect(await replay.json()).toEqual(expected);
  expect(events).toEqual(['begin', 'reserve', 'release lock', 'draft lock', 'upsert', 'finalize', 'commit']);
  expect(runtime.checkIdempotencyInFlight({
    tenantId: seed.record.tenantId,
    actorId,
    scope,
    idempotencyKey: key,
    operationId: item.operationId ?? null,
    paramsHash: '',
  }).kind).toBe('none');

  const wasUsed = first.bodyUsed;
  await expect(
    first.json(),
    `first receipt must be readable after commit (bodyUsed before read: ${wasUsed})`,
  ).resolves.toEqual(expected);
  expect(wasUsed).toBe(false);
  expect(first.bodyUsed).toBe(true);
}

describe('R9K deliverable return route', () => {
  beforeEach(() => {
    isolated.failAfterCloneRead = false;
    vi.clearAllMocks();
    isolated.transact.mockReset();
    isolated.hydrate.mockReset();
  });

  it('normal control reads the committed first receipt and replays without writing', async () => {
    await checkFirstAndReplay(setup(), example);
  });

  it('fault control makes the original response unreadable after reading a clone', async () => {
    isolated.failAfterCloneRead = true;
    const response = NextResponse.json({ ok: true });
    expect(response.bodyUsed).toBe(false);
    expect(await response.clone().json()).toEqual({ ok: true });
    expect(response.bodyUsed).toBe(true);
    await expect(response.json()).rejects.toBeInstanceOf(TypeError);
  });

  it('reads the first committed receipt and replays across 1024 semantic cases with clone invalidation', async () => {
    isolated.failAfterCloneRead = true;
    const fixture = setup();
    const reasons = [
      '补充内部评审边界', '请对齐审批条款', '补齐交付物范围', '修订不实措辞 🧪',
      '统一术语及格式', '纠正复核结论', '请补全审阅记录', '调整章节顺序与注释',
    ];
    const changes = [
      '补充水印', '注明审批人', '添加版本说明', '移除不适用段落',
      '说明内部流转范围', '修正表格图例', '补做无障碍标注', '区分前提与限制',
    ];
    const reviewNotes = ['更新清单', '核对附件', '加入“仅供审阅”', '分两行\n说明'];
    const semanticCases = new Set<string>();
    for (const returnReason of reasons) {
      for (const change of changes) {
        for (const note of reviewNotes) {
          for (const version of [1, 2, 9, 42]) {
            const requiredChanges = [change, note];
            semanticCases.add(JSON.stringify({ returnReason, requiredChanges, version }));
            const index = semanticCases.size;
            await checkFirstAndReplay(fixture, {
              version,
              evidenceVersion: 2 + (index % 13),
              policyEpoch: 3 + (index % 5),
              returnReason,
              requiredChanges,
              versionInHeader: index % 2 === 0,
              operationId: index % 3 === 0 ? `op_synth_case_${index}` : undefined,
            });
          }
        }
      }
    }
    expect(semanticCases.size).toBe(1024);
    console.log(`R9K_CASES=${semanticCases.size}`);
  }, 30_000);

  it('returns a readable durable replay without finalizing or publishing the staged draft', async () => {
    isolated.failAfterCloneRead = true;
    const { store, runtime, headers } = setup();
    const seed = seedDraft(store, example);
    const key = randomUUID();
    const body = { ok: true, requestId: 'req_already_committed', data: { note: '已退回' } };
    const stored: StoredIdempotencyRecord = {
      tenantId: seed.record.tenantId,
      actorId,
      scope,
      idempotencyKey: key,
      operationId: example.operationId ?? null,
      paramsHash: '',
      expectedVersion: example.version,
      outcomeStatus: 'completed',
      status: 202,
      body,
      createdAt: timestamp,
    };
    const { events, tx } = stubTransaction(store, {
      reservation: {
        kind: 'replay',
        record: { ...stored, outcomeStatus: 'completed', runId: null, auditEventId: null },
      },
    });
    const record = vi.spyOn(runtime, 'recordIdempotency');
    const response = await call(makeRequest(headers, key, example));
    expect(response.status).toBe(202);
    expect(Object.fromEntries(response.headers)).toEqual({
      ...jsonHeaders,
      'x-idempotency-replayed': 'true',
    });
    expect(response.bodyUsed).toBe(false);
    expect(await response.json()).toEqual(body);
    expect(events).toEqual(['begin', 'reserve', 'commit']);
    expect(tx.upsertDeliverableDraft).not.toHaveBeenCalled();
    expect(tx.finalizeIdempotency).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(store.drafts.get(id)).toEqual(seed);
    expect(runtime.checkIdempotencyInFlight({
      tenantId: seed.record.tenantId,
      actorId,
      scope,
      idempotencyKey: key,
      operationId: stored.operationId,
      paramsHash: '',
    }).kind).toBe('none');
  });

  it('keeps authentication, lookup, payload and version failures readable and write-free', async () => {
    isolated.failAfterCloneRead = true;
    const { store, runtime, headers } = setup();
    const seed = seedDraft(store, example);
    const key = randomUUID();
    const record = vi.spyOn(runtime, 'recordIdempotency');
    expect(await expectError(await call(makeRequest({}, key, example)), 401)).toMatchObject({
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      requestId,
    });
    const notFound = await call(makeRequest(headers, key, example), 'drf_not_present');
    expect(await expectError(notFound, 404)).toEqual({
      ok: false,
      status: 404,
      code: 'RESOURCE_NOT_FOUND',
      message: 'Resource not found',
      requestId,
    });
    expect(Object.fromEntries(notFound.headers)).toEqual({
      ...jsonHeaders,
      'content-type': 'application/json; charset=utf-8',
    });
    expect(await expectError(await call(makeRequest(headers, key, example, { rawBody: '{' })), 422))
      .toMatchObject({ message: 'Invalid JSON request body', requestId });
    expect(await expectError(await call(makeRequest(headers, key, { ...example, requiredChanges: [] })), 422))
      .toMatchObject({ code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH', requestId });
    expect(await expectError(await call(makeRequest(headers, null, example)), 400))
      .toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED', requestId });
    expect(await expectError(await call(makeRequest(headers, key, example, { ifMatch: 'W/"v3"' })), 412))
      .toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH', message: 'Invalid If-Match header format' });
    expect(await expectError(await call(makeRequest(headers, key, example, { ifMatch: '"v2"' })), 412))
      .toMatchObject({ code: 'PRECONDITION_VERSION_MISMATCH', message: expect.stringContaining('expected v3') });
    expect(await expectError(await call(makeRequest(headers, key, example, { release: 'rel_wrong_release' })), 422))
      .toMatchObject({ message: 'FORGED_OR_INVALID_RELEASE: releaseId does not match target deliverable draft' });
    expect(isolated.transact).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(store.drafts.get(id)).toEqual(seed);
  });

  it('rejects changed business parameters for a completed key without repeating the write', async () => {
    isolated.failAfterCloneRead = true;
    const { store, headers } = setup();
    seedDraft(store, example);
    const { events } = stubTransaction(store);
    const key = randomUUID();
    await call(makeRequest(headers, key, example));
    const conflict = await call(makeRequest(headers, key, {
      ...example, requiredChanges: [...example.requiredChanges, '重新核对条款'],
    }));
    expect(await expectError(conflict, 409)).toMatchObject({
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      requestId,
    });
    expect(events).toEqual(['begin', 'reserve', 'release lock', 'draft lock', 'upsert', 'finalize', 'commit']);
  });

  it('keeps mapped hydrate and rollback errors readable without publishing or recording completion', async () => {
    isolated.failAfterCloneRead = true;
    const { store, runtime, headers } = setup();
    const seed = seedDraft(store, example);
    const record = vi.spyOn(runtime, 'recordIdempotency');
    const key = randomUUID();
    isolated.hydrate.mockRejectedValueOnce(new CorePersistenceUnavailableError('synthetic hydrate failure'));
    const unavailable = await call(makeRequest(headers, key, example));
    expect(await expectError(unavailable, 503)).toMatchObject({
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      requestId,
    });
    expect(unavailable.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
    expect(isolated.transact).not.toHaveBeenCalled();

    const { events } = stubTransaction(store, {
      commitError: new DurableVersionConflictError(
        412, 'PRECONDITION_VERSION_MISMATCH', 'synthetic commit failure',
      ),
    });
    const rollback = await call(makeRequest(headers, key, example));
    expect(await expectError(rollback, 412)).toMatchObject({
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'synthetic commit failure',
      requestId,
      operationId: example.operationId,
    });
    expect(events).toEqual(['begin', 'reserve', 'release lock', 'draft lock', 'upsert', 'finalize', 'rollback']);
    expect(record).not.toHaveBeenCalled();
    expect(store.drafts.get(id)).toEqual(seed);
    expect(runtime.checkIdempotencyInFlight({
      tenantId: seed.record.tenantId,
      actorId,
      scope,
      idempotencyKey: key,
      operationId: example.operationId ?? null,
      paramsHash: '',
    }).kind).toBe('none');
  });
});
