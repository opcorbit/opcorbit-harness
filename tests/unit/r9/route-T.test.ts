import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import type { DownloadReceiptRecord, StoredArtifactEntry } from '@/artifacts/vault-service';
import {
  CorePersistenceUnavailableError,
  RuntimeState,
  type CorePersistenceTx,
  type StoredIdempotencyRecord,
} from '@/http';
import { SESSION_COOKIE_NAME, signSessionCookieValue } from '@/http/auth-context';
import { GET, POST } from '../../../app/api/v1/artifacts/route';

let invalidateOriginal = false;

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  class TestNextResponse extends actual.NextResponse {
    static override json<JsonBody>(body: JsonBody, init?: ResponseInit) {
      const response = actual.NextResponse.json(body, init);
      if (invalidateOriginal) {
        const clone = response.clone.bind(response);
        response.clone = () => {
          const branch = clone();
          const json = branch.json.bind(branch);
          // Model the original stream becoming disturbed after clone.json() completes.
          branch.json = async () => {
            const value: unknown = await json();
            if (!response.bodyUsed) await response.arrayBuffer();
            return value;
          };
          return branch;
        };
      }
      return response;
    }
  }
  return { ...actual, NextResponse: TestNextResponse };
});

type Vault = ReturnType<typeof import('@/artifacts')['getArtifactVault']>;
const vault = {
  registerF04Artifact: vi.fn<Vault['registerF04Artifact']>(),
  restoreEntrySnapshot: vi.fn<Vault['restoreEntrySnapshot']>(),
  listAuthorizedArtifacts: vi.fn<Vault['listAuthorizedArtifacts']>(),
};
vi.mock('@/artifacts', () => ({ getArtifactVault: () => vault }));
vi.mock('@/domain/marketing', () => ({ getDeliverableStore: vi.fn() }));

let runtime: RuntimeState;
let authCookie: string;
let sessionId: string;
let idempotencyNamespace: string;
const hydrate = vi.fn<() => Promise<boolean>>();
const artifactWrite = vi.fn<CorePersistenceTx['upsertArtifact']>();
const receiptWrite = vi.fn<CorePersistenceTx['insertArtifactReceipt']>();
const idempotencyWrite = vi.fn<CorePersistenceTx['upsertIdempotency']>();
const events: string[] = [];
type ArtifactWrites = Pick<CorePersistenceTx, 'upsertArtifact' | 'insertArtifactReceipt' | 'upsertIdempotency'>;
const transaction = vi.fn<(rt: RuntimeState, write: (tx: ArtifactWrites) => Promise<void>) => Promise<boolean>>();
const tx = {
  upsertArtifact: artifactWrite,
  insertArtifactReceipt: receiptWrite,
  upsertIdempotency: idempotencyWrite,
} satisfies ArtifactWrites;

vi.mock('@/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/http')>(),
  getRuntimeState: () => runtime,
  ensureCoreStateHydratedFromPg: () => hydrate(),
  withCorePersistenceTransaction: (...args: Parameters<typeof transaction>) => transaction(...args),
}));

const actorId = 'approver_a';
const tenantId = 'tenant_synth_001';
const projectId = 'proj_synth_pilot_a';
const opportunityId = 'opp_alpha_001';
const releaseId = 'rel_test_receipt';
const url = 'http://r9t.invalid/api/v1/artifacts';
const timestamp = '2026-12-29T00:00:00.000Z';

beforeEach(() => {
  vi.resetAllMocks();
  invalidateOriginal = false;
  events.length = 0;
  const authSecret = randomBytes(32).toString('hex');
  runtime = new RuntimeState({ authSecret });
  const session = runtime.createSession({ actorId });
  if (!session) throw new Error('Synthetic actor session unavailable');
  sessionId = session.sessionId;
  authCookie = `${SESSION_COOKIE_NAME}=${signSessionCookieValue(sessionId, authSecret)}`;
  idempotencyNamespace = randomUUID();
  hydrate.mockResolvedValue(true);
  artifactWrite.mockImplementation(async () => { events.push('artifact'); });
  receiptWrite.mockImplementation(async () => { events.push('receipt'); });
  idempotencyWrite.mockImplementation(async () => { events.push('idempotency'); });
  transaction.mockImplementation(async (rt, write) => {
    expect(rt).toBe(runtime);
    events.push('begin');
    await write(tx);
    events.push('commit');
    return true;
  });
  const record = runtime.recordIdempotency.bind(runtime);
  vi.spyOn(runtime, 'recordIdempotency').mockImplementation((value) => {
    events.push('publish');
    record(value);
  });
});

const variants = [
  { expectedKind: 'brand_onepager_04', artifactKind: undefined, base64: false, visible: true },
  { expectedKind: 'evidence_export', artifactKind: 'evidence_export', base64: true, visible: false },
  { expectedKind: 'audit_pack', artifactKind: 'audit_pack', base64: false, visible: false },
  { expectedKind: 'brand_onepager_04', artifactKind: 'brand_onepager_04', base64: true, visible: true },
] as const;

function makeCase(index: number) {
  const quantity = (index % 16) + 1;
  const retentionDays = (Math.floor(index / 16) % 16) + 15;
  const variant = variants[Math.floor(index / 256) % variants.length]!;
  const content = `数量=${quantity}\n保留天数=${retentionDays}\n${variant.base64 ? '\0底稿' : '摘要'}`;
  const bytes = Buffer.from(content, 'utf8');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const artifactId = `art_r9t_${index}`;
  const requestId = `req_r9t_${index}`;
  const operationId = index % 8 === 0 ? null : `operation_r9t_${index}`;
  const key = `${idempotencyNamespace}-${index}`;
  const body = {
    operationId: operationId ?? undefined,
    artifactId,
    projectId,
    opportunityId,
    releaseId,
    artifactKind: variant.artifactKind,
    ...(variant.base64 ? { contentBase64: bytes.toString('base64') } : { contentUtf8: content }),
    expectedSha256: index % 2 === 0 ? hash : undefined,
    visibleToOperator: variant.visible,
  };
  const artifact = {
    artifactId,
    tenantId,
    projectId,
    opportunityId,
    releaseId,
    artifactKind: variant.expectedKind,
    version: 1 + (index % 5),
    sha256Digest: hash,
    byteLength: bytes.length,
    storageZone: 'isolated_immutable_vault',
    evidenceVersion: 2 + (index % 3),
    policyEpoch: 1 + (index % 7),
    approvalStatus: 'approved_internal_only',
    externalDistributionForbidden: true,
    createdAt: timestamp,
  } satisfies StoredArtifactEntry['record'];
  const entry: StoredArtifactEntry = {
    record: artifact,
    bytes: new Uint8Array(bytes),
    visibleToOperator: variant.visible,
    originalReleaseEpoch: 1,
    controlEpoch: 1,
    sessionId,
    supersededByArtifactId: null,
    revokedAt: null,
    revocationReason: null,
  };
  const receipt: DownloadReceiptRecord = {
    serverReleaseReceiptId: `rcpt_r9t_${index}`,
    artifactId,
    releaseId,
    tenantId,
    projectId,
    requestedByActorId: actorId,
    serverReleasedSha256: hash,
    byteLength: bytes.length,
    originalReleaseEpoch: 1,
    sessionId,
    serverReceiptOnlyDoesNotProveLocalSave: true,
    issuedAt: timestamp,
  };
  const envelope = {
    ok: true,
    status: 201,
    requestId,
    operationId,
    meta: {
      workRev: artifact.evidenceVersion,
      planRev: 1,
      graphRev: 1,
      nodeRev: 1,
      policyEpoch: artifact.policyEpoch,
      controlEpoch: 1,
      allowedActions: ['verify_reopen', 'download_artifact'],
      blockingReasons: ['external_distribution_forbidden'],
    },
    data: {
      artifact: { ...artifact },
      originalReleaseEpoch: 1,
      contentSha256: hash,
      revokedAt: null,
      sessionId,
      receipt: { ...receipt },
    },
  };
  return { body, requestId, key, operationId, artifact, entry, receipt, envelope, quantity, retentionDays };
}

type Case = ReturnType<typeof makeCase>;

function makeRequest(
  sample: Case,
  body = JSON.stringify(sample.body),
  options: { authenticated?: boolean; key?: string | null; requestId?: string } = {},
) {
  const headers = new Headers({ 'x-request-id': options.requestId ?? sample.requestId });
  if (options.authenticated !== false) headers.set('cookie', authCookie);
  if (options.key !== null) headers.set('idempotency-key', options.key ?? sample.key);
  return new Request(url, { method: 'POST', headers, body });
}

async function verifyRegistration(sample: Case) {
  events.length = 0;
  vault.registerF04Artifact.mockReturnValueOnce({ ok: true, entry: sample.entry, receipt: sample.receipt });
  const first = await POST(makeRequest(sample));
  expect(events).toEqual(['begin', 'artifact', 'receipt', 'idempotency', 'commit', 'publish']);
  expect(first.status).toBe(201);
  expect(Object.fromEntries(first.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    etag: `"v${sample.artifact.version}"`,
    'x-content-sha256': sample.artifact.sha256Digest,
    'x-request-id': sample.requestId,
    'x-server-release-receipt': sample.receipt.serverReleaseReceiptId,
  });
  expect(first.bodyUsed, '201 body after transaction commit').toBe(false);
  const firstJson: unknown = await first.json();
  expect(firstJson).toEqual(sample.envelope);

  expect(vault.registerF04Artifact).toHaveBeenLastCalledWith({
    actor: expect.objectContaining({ actorId, tenantId }),
    artifactId: sample.artifact.artifactId,
    projectId,
    opportunityId,
    releaseId,
    artifactKind: sample.artifact.artifactKind,
    content: sample.entry.bytes,
    originalReleaseEpoch: 1,
    sessionId,
    visibleToOperator: sample.body.visibleToOperator,
  });
  expect(artifactWrite).toHaveBeenLastCalledWith(sample.entry);
  expect(receiptWrite).toHaveBeenLastCalledWith(sample.receipt);
  const paramsHash = createHash('sha256').update(JSON.stringify({
    artifactId: sample.artifact.artifactId,
    artifactKind: sample.artifact.artifactKind,
    computedSha256: sample.artifact.sha256Digest,
    opportunityId,
    projectId,
    releaseId,
  })).digest('hex');
  const expectedRecord = {
    tenantId,
    actorId,
    scope: `artifacts:post:${releaseId}`,
    idempotencyKey: sample.key,
    operationId: sample.operationId,
    paramsHash,
    outcomeStatus: 'completed',
    status: 201,
    body: sample.envelope,
    etagVersion: sample.artifact.version,
    createdAt: timestamp,
  } satisfies StoredIdempotencyRecord;
  expect(idempotencyWrite).toHaveBeenLastCalledWith(expectedRecord);
  expect(runtime.recordIdempotency).toHaveBeenLastCalledWith(expectedRecord);

  events.length = 0;
  const replay = await POST(makeRequest(sample, undefined, { requestId: 'req_r9t_replay' }));
  expect(replay.status).toBe(201);
  expect(Object.fromEntries(replay.headers)).toEqual({
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-idempotency-replayed': 'true',
  });
  expect(replay.bodyUsed).toBe(false);
  expect(await replay.json()).toEqual(sample.envelope);
  expect(events).toEqual([]);
}

it('returns a readable first receipt and replay with normal response behavior', async () => {
  expectTypeOf<Awaited<ReturnType<typeof POST>>>().toExtend<Response>();
  expectTypeOf<Case['envelope']>().toExtend<StoredIdempotencyRecord['body']>();
  expectTypeOf<Response>().not.toExtend<StoredIdempotencyRecord['body']>();
  await verifyRegistration(makeCase(0));
  expect(vault.registerF04Artifact).toHaveBeenCalledTimes(1);
  expect(transaction).toHaveBeenCalledTimes(1);
});

it('models a consumed original stream only after the instance clone is read', async () => {
  invalidateOriginal = true;
  const original = NextResponse.json({ synthetic: true });
  const clone = original.clone();
  expect(original.bodyUsed).toBe(false);
  expect(await clone.json()).toEqual({ synthetic: true });
  expect(original.bodyUsed).toBe(true);
  await expect(original.json()).rejects.toThrow(TypeError);
});

it('keeps first receipts readable after commit and replays 1024 distinct business inputs under stream failure', async () => {
  invalidateOriginal = true;
  const semantics = new Set<string>();
  const expectedOutputs = new Set<string>();
  for (let index = 0; index < 1024; index += 1) {
    const sample = makeCase(index);
    semantics.add(JSON.stringify([
      sample.quantity, sample.retentionDays, sample.artifact.artifactKind,
      'contentBase64' in sample.body, sample.body.visibleToOperator,
    ]));
    expectedOutputs.add(sample.artifact.sha256Digest + ':' + sample.artifact.artifactKind);
    await verifyRegistration(sample);
  }
  expect(semantics.size).toBe(1024);
  expect(expectedOutputs.size).toBe(semantics.size);
  expect(transaction).toHaveBeenCalledTimes(semantics.size);
  expect(vault.registerF04Artifact).toHaveBeenCalledTimes(semantics.size);
  expect(artifactWrite).toHaveBeenCalledTimes(semantics.size);
  expect(receiptWrite).toHaveBeenCalledTimes(semantics.size);
  expect(idempotencyWrite).toHaveBeenCalledTimes(semantics.size);
  expect(runtime.recordIdempotency).toHaveBeenCalledTimes(semantics.size);
  expect(vault.restoreEntrySnapshot).not.toHaveBeenCalled();
  console.log(`R9T_CASES=${semantics.size}`);
}, 30_000);

it('waits for the transaction before publishing idempotency or returning the receipt', async () => {
  const staged = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const sample = makeCase(1);
  vault.registerF04Artifact.mockReturnValueOnce({ ok: true, entry: sample.entry, receipt: sample.receipt });
  transaction.mockImplementationOnce(async (_rt, write) => {
    await write(tx);
    staged.resolve();
    await commit.promise;
    events.push('commit');
    return true;
  });
  let returned = false;
  const first = POST(makeRequest(sample)).then((response) => {
    returned = true;
    return response;
  });
  await staged.promise;
  try {
    expect(returned).toBe(false);
    expect(runtime.recordIdempotency).not.toHaveBeenCalled();
    expect(events).toEqual(['artifact', 'receipt', 'idempotency']);
  } finally {
    commit.resolve();
  }
  expect(await (await first).json()).toEqual(sample.envelope);
  expect(events.slice(-2)).toEqual(['commit', 'publish']);
});

it('returns the original idempotency conflict for changed content without another write', async () => {
  const sample = makeCase(1);
  await verifyRegistration(sample);
  const response = await POST(makeRequest(sample, JSON.stringify({
    ...sample.body,
    contentUtf8: '已改变的合成工件',
    expectedSha256: undefined,
  })));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    ok: false,
    status: 409,
    code: 'CONFLICT_PARAMS_OR_INVALIDATED',
    message: 'Idempotency-Key was previously used with different request parameters or scope',
    requestId: sample.requestId,
    operationId: sample.operationId,
    clearClientCache: false,
  });
  expect(events).toEqual([]);
  expect(vault.registerF04Artifact).toHaveBeenCalledTimes(1);
  expect(transaction).toHaveBeenCalledTimes(1);
});

it('preserves validation, missing-key and unauthenticated errors before registration', async () => {
  const sample = makeCase(0);
  const responses = [
    [makeRequest(sample, undefined, { authenticated: false }), 401, 'UNAUTHENTICATED_CLEAR_SCREEN'],
    [makeRequest(sample, '{'), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [makeRequest(sample, '{}'), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [makeRequest(sample, undefined, { key: null }), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
    [makeRequest(sample, JSON.stringify({ ...sample.body, contentBase64: '=', contentUtf8: undefined })), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
    [makeRequest(sample, JSON.stringify({ ...sample.body, expectedSha256: '0'.repeat(64) })), 422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
  ] as const;
  for (const [request, status, code] of responses) {
    const response = await POST(request);
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe(sample.requestId);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ ok: false, status, code, requestId: sample.requestId });
  }
  expect(vault.registerF04Artifact).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});

it('rejects a stale control epoch before any registration or transaction', async () => {
  const sample = makeCase(1);
  runtime.controlPlane.bumpControlEpoch(tenantId, opportunityId);
  const response = await POST(makeRequest(sample));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    ok: false, code: 'CONTROL_EPOCH_STALE', operationId: sample.operationId, clearClientCache: true,
  });
  expect(vault.registerF04Artifact).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});

it('keeps vault failure mappings and the uniform 404 body', async () => {
  const sample = makeCase(1);
  const errors = [
    [403, 'FORBIDDEN_ACTION'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT_PARAMS_OR_INVALIDATED'],
    [422, 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH'],
  ] as const;
  for (const [status, code] of errors) {
    vault.registerF04Artifact.mockReturnValueOnce({ ok: false, status, code: 'SYNTHETIC', message: 'vault refused' });
    const response = await POST(makeRequest(sample));
    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe(sample.requestId);
    if (status === 404) {
      expect(await response.text()).toBe('{"code":"NOT_FOUND","message":"Resource not found"}');
    } else {
      expect(await response.json()).toMatchObject({ status, code, message: 'SYNTHETIC: vault refused' });
    }
  }
  expect(transaction).not.toHaveBeenCalled();
  expect(runtime.recordIdempotency).not.toHaveBeenCalled();
});

it('restores the vault and never publishes or retries after a transaction failure', async () => {
  const sample = makeCase(1);
  vault.registerF04Artifact.mockReturnValueOnce({ ok: true, entry: sample.entry, receipt: sample.receipt });
  const failure = new CorePersistenceUnavailableError('synthetic transaction failure');
  receiptWrite.mockRejectedValueOnce(failure);
  const response = await POST(makeRequest(sample));
  expect(response.status).toBe(503);
  expect(response.headers.get('x-opcorbit-error-reason')).toBe('PG_CORE_PERSISTENCE_UNAVAILABLE');
  expect(await response.json()).toMatchObject({
    ok: false, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', operationId: sample.operationId,
  });
  expect(vault.restoreEntrySnapshot).toHaveBeenCalledExactlyOnceWith(
    sample.artifact.artifactId, null, sample.receipt.serverReleaseReceiptId,
  );
  expect(events).toEqual(['begin', 'artifact']);
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(idempotencyWrite).not.toHaveBeenCalled();
  expect(runtime.recordIdempotency).not.toHaveBeenCalled();
});

it('keeps the authenticated GET response readable and maps hydration failure before writes', async () => {
  const sample = makeCase(1);
  vault.listAuthorizedArtifacts.mockReturnValueOnce([sample.artifact]);
  const request = new Request(url, { headers: { cookie: authCookie, 'x-request-id': sample.requestId } });
  const response = await GET(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true, status: 200, requestId: sample.requestId,
    data: { artifacts: [sample.artifact], authorizedVisibleCount: 1 },
  });
  hydrate.mockRejectedValueOnce(new CorePersistenceUnavailableError('synthetic hydration failure'));
  const post = await POST(makeRequest(sample));
  expect(post.status).toBe(503);
  expect(await post.json()).toMatchObject({ ok: false, code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', operationId: null });
  expect(vault.registerF04Artifact).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});
