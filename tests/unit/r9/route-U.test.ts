import { createHash, randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { NextResponse } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ArtifactVaultService } from '@/artifacts';
import {
  CorePersistenceUnavailableError,
  DurableVersionConflictError,
  resetRuntimeState,
  type StoredIdempotencyRecord,
} from '@/http';
import { POST } from '../../../app/api/v1/artifacts/[id]/verify-reopen/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const transport = vi.hoisted(() => ({ consumeOriginalOnCloneRead: false }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    NextResponse: class extends actual.NextResponse {
      static override json<T>(body: T, init?: ResponseInit) {
        const response = actual.NextResponse.json(body, init);
        if (transport.consumeOriginalOnCloneRead) {
          // Model the runtime fault on this response instance alone.
          const clone = response.clone.bind(response);
          Object.defineProperty(response, 'clone', {
            value() {
              const copy = clone();
              const json = copy.json.bind(copy);
              Object.defineProperty(copy, 'json', {
                async value() {
                  const value: unknown = await json();
                  await response.arrayBuffer();
                  return value;
                },
              });
              return copy;
            },
          });
        }
        return response;
      }
    },
  };
});

const dependencies = vi.hoisted(() => ({
  hydrate: vi.fn<typeof import('@/http').ensureCoreStateHydratedFromPg>(),
  persist: vi.fn<typeof import('@/http').persistIdempotencyToPg>(),
  verify: vi.fn<ArtifactVaultService['verifyReopenedBytes']>(),
  getEntrySnapshot: vi.fn<ArtifactVaultService['getEntrySnapshot']>(),
}));

vi.mock('@/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/http')>()),
  ensureCoreStateHydratedFromPg: dependencies.hydrate,
  persistIdempotencyToPg: dependencies.persist,
}));

vi.mock('@/artifacts', () => ({
  getArtifactVault: () => ({
    getEntrySnapshot: dependencies.getEntrySnapshot,
    verifyReopenedBytes: dependencies.verify,
  }),
}));

vi.mock('@/domain/marketing', () => ({ getDeliverableStore: vi.fn() }));

const tenantId = 'tenant_synth_001';
const actorId = 'reviewer_b';
const id = 'art_r9u_synthetic';
const releaseId = 'rel_r9u_synthetic';
const receiptId = 'rcpt_r9u_synthetic';
const requestId = 'req_r9u_first';
const verifiedAt = '2026-12-27T12:00:00.000Z';
const variants = [
  ['简报', '详细简报'], ['春季', '冬季'], ['境内', '区域'],
  ['草稿', '定稿'], ['日报', '周报'], ['服务', '交付'],
  ['一次', '持续'], ['表格', '图像'], ['附录', '无附录'], ['α', 'β\n'],
] as const;

function sha256(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}

function createFixture() {
  const runtime = resetRuntimeState({ authSecret: randomBytes(32).toString('hex') });
  const auth = createSignedAuthHeaders(actorId, {}, runtime);
  const record = vi.spyOn(runtime, 'recordIdempotency');
  const epoch = vi.spyOn(runtime.controlPlane, 'getControlEpoch');
  epoch.mockReturnValue(2);
  vi.spyOn(runtime, 'getTenantPolicyEpoch').mockReturnValue(3);
  return { runtime, auth, record, epoch };
}

function send(body: unknown, headers: Record<string, string>, rawBody?: string) {
  return POST(
    new Request(`http://reopen.test/api/v1/artifacts/${id}/verify-reopen`, {
      method: 'POST',
      headers: { 'x-request-id': requestId, ...headers },
      body: rawBody ?? JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function expectHeaders(response: Response, expected: Record<string, string>) {
  expect(Object.fromEntries(response.headers)).toEqual(expected);
}

function configureVault(content: string, index: number) {
  const digest = sha256(content);
  const originalReleaseEpoch = 3 + (index % 7);
  const releasedBytes = Buffer.from(content, 'utf8');
  dependencies.verify.mockImplementation((input) => {
    const reopenedBytes = Buffer.from(
      typeof input.reopenedBytes === 'string'
        ? new TextEncoder().encode(input.reopenedBytes)
        : input.reopenedBytes,
    );
    return {
      ok: true,
      verification: {
        artifactId: input.artifactId,
        releaseId: input.releaseId,
        serverReleaseReceiptId: input.serverReleaseReceiptId ?? `rcpt_vault_${id}`,
        serverReleasedSha256: digest,
        reopenedLocalSha256: sha256(reopenedBytes),
        reopenedByteLength: reopenedBytes.byteLength,
        serverReceiptOnlyDoesNotProveLocalSave: true,
        verified: reopenedBytes.equals(releasedBytes),
        verifiedAt,
        originalReleaseEpoch,
        currentControlEpoch: input.currentControlEpoch,
      },
    };
  });
  return { digest, originalReleaseEpoch, releasedBytes };
}

beforeEach(() => {
  dependencies.hydrate.mockReset().mockResolvedValue(true);
  dependencies.persist.mockReset().mockResolvedValue(undefined);
  dependencies.verify.mockReset();
  dependencies.getEntrySnapshot.mockReset().mockReturnValue(null);
});

afterEach(() => {
  transport.consumeOriginalOnCloneRead = false;
  vi.restoreAllMocks();
});

async function runReceiptMatrix() {
  const { runtime, auth, record } = createFixture();
  const semanticCases = new Set<string>();
  for (let index = 0; index < 1024; index += 1) {
    dependencies.persist.mockClear();
    dependencies.verify.mockClear();
    record.mockClear();
    const content = variants.map((pair, bit) => pair[(index >> bit) & 1]).join(' / ');
    const { digest, originalReleaseEpoch, releasedBytes } = configureVault(content, index);
    const useBase64 = index % 3 !== 0;
    const sendDigest = index % 5 !== 0;
    const sendReceipt = index % 7 !== 0;
    const operationId = index % 11 === 0 ? null : `op_r9u_${index}`;
    const idempotencyKey = `idem_r9u_${index}`;
    const body = {
      releaseId,
      ...(operationId && { operationId }),
      ...(sendReceipt && { serverReleaseReceiptId: receiptId }),
      ...(useBase64
        ? { reopenedContentBase64: releasedBytes.toString('base64'), reopenedContentUtf8: 'ignored when base64 is present' }
        : { reopenedContentUtf8: content }),
      ...(sendDigest && { reopenedSha256: digest }),
    };
    const expectedBody = {
      ok: true,
      status: 200,
      requestId,
      operationId,
      meta: {
        workRev: 1, planRev: 1, graphRev: 1, nodeRev: 1, policyEpoch: 3, controlEpoch: 2,
        allowedActions: [], blockingReasons: ['external_distribution_forbidden'],
      },
      data: {
        verification: {
          artifactId: id,
          releaseId,
          serverReleaseReceiptId: sendReceipt ? receiptId : `rcpt_vault_${id}`,
          serverReleasedSha256: digest,
          reopenedLocalSha256: digest,
          reopenedByteLength: Buffer.byteLength(content, 'utf8'),
          serverReceiptOnlyDoesNotProveLocalSave: true,
          verified: true,
          verifiedAt,
          originalReleaseEpoch,
          currentControlEpoch: 2,
        },
        originalReleaseEpoch,
        currentControlEpoch: 2,
      },
    };
    semanticCases.add(JSON.stringify([
      content,
      expectedBody.data.verification.reopenedLocalSha256,
      expectedBody.data.verification.reopenedByteLength,
      useBase64, sendDigest, sendReceipt, originalReleaseEpoch,
    ]));

    const started = Promise.withResolvers<StoredIdempotencyRecord>();
    const commit = Promise.withResolvers<void>();
    dependencies.persist.mockImplementationOnce(async (_runtime, entry) => {
      started.resolve(entry);
      await commit.promise;
    });
    const headers = { ...auth, 'idempotency-key': idempotencyKey };
    const firstPending = send(body, headers);
    let returned = false;
    const returnedResponse = firstPending.then((response) => {
      returned = true;
      return response;
    });
    try {
      const entry = await Promise.race([started.promise, returnedResponse]);
      expect(entry).toEqual({
        tenantId, actorId, scope: `artifacts:${id}:verify-reopen`, idempotencyKey,
        operationId,
        paramsHash: sha256(JSON.stringify({
          artifactId: id,
          releaseId,
          reopenedContentBase64: 'reopenedContentBase64' in body ? body.reopenedContentBase64 : null,
          reopenedContentUtf8: body.reopenedContentUtf8 ?? null,
          reopenedSha256: sendDigest ? digest : null,
          serverReleaseReceiptId: sendReceipt ? receiptId : null,
        })),
        outcomeStatus: 'completed', status: 200, body: expectedBody, createdAt: verifiedAt,
      });
      expect(dependencies.persist.mock.calls[0]?.[0]).toBe(runtime);
      await setImmediate();
      expect(returned).toBe(false);
      expect(record).not.toHaveBeenCalled();
    } finally {
      commit.resolve();
    }

    const first = await returnedResponse;
    expect(dependencies.persist).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledExactlyOnceWith(dependencies.persist.mock.calls[0]?.[1]);
    expect(first.status).toBe(200);
    expectHeaders(first, {
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-request-id': requestId,
    });
    const firstWasUsed = first.bodyUsed;
    expect(await first.json()).toEqual(expectedBody);
    expect(firstWasUsed).toBe(false);

    const replay = await send(body, { ...headers, 'x-request-id': 'req_r9u_repeat' });
    expect(replay.status).toBe(200);
    expectHeaders(replay, {
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-idempotency-replayed': 'true',
    });
    expect(replay.bodyUsed).toBe(false);
    expect(await replay.json()).toEqual(expectedBody);
    expect(dependencies.persist).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(dependencies.verify).toHaveBeenCalledTimes(2);
    for (const [input] of dependencies.verify.mock.calls) {
      expect(input.reopenedBytes).toEqual(new Uint8Array(releasedBytes));
      expect(input.currentControlEpoch).toBe(2);
    }
  }
  expect(semanticCases.size).toBe(1024);
  console.log(`R9U_CASES=${semanticCases.size}`);
}

it('reads first receipts and repeats 1024 semantic inputs with the normal transport', runReceiptMatrix, 30_000);

it('reads first receipts and repeats 1024 semantic inputs after the clone-read fault', async () => {
  transport.consumeOriginalOnCloneRead = true;
  await runReceiptMatrix();
}, 30_000);

it('consumes only the original instance whose clone was read in the fault model', async () => {
  transport.consumeOriginalOnCloneRead = true;
  const first = NextResponse.json({ receipt: true });
  const other = NextResponse.json({ receipt: false });
  const copy = first.clone();
  expect(first.bodyUsed).toBe(false);
  expect(await copy.json()).toEqual({ receipt: true });
  expect(first.bodyUsed).toBe(true);
  await expect(first.json()).rejects.toBeInstanceOf(TypeError);
  expect(other.bodyUsed).toBe(false);
  expect(await other.json()).toEqual({ receipt: false });
});

it('rejects invalid requests and vault failures without writing receipts', async () => {
  const { auth, record } = createFixture();
  const headers = { ...auth, 'idempotency-key': 'idem_r9u_rejected' };
  const content = '合成重开报告';
  const body = { releaseId, reopenedContentUtf8: content };

  const unauthenticated = await send(body, {});
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toMatchObject({
    code: 'UNAUTHENTICATED_CLEAR_SCREEN', clearClientCache: true,
  });
  const missingKey = await send(body, auth);
  expect(missingKey.status).toBe(400);
  expect(await missingKey.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  const malformed = await send(body, headers, '{');
  expect(malformed.status).toBe(422);
  expect(await malformed.json()).toMatchObject({ message: 'Invalid JSON request body' });
  const invalidDigest = await send({ ...body, reopenedSha256: 'invalid' }, headers);
  expect(invalidDigest.status).toBe(422);
  expect(await invalidDigest.json()).toMatchObject({
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
  });
  expect(dependencies.verify).not.toHaveBeenCalled();

  const notFoundBody = '{"code":"NOT_FOUND","message":"Resource not found"}';
  dependencies.verify.mockReturnValueOnce({
    ok: false, status: 404, code: 'RESOURCE_NOT_FOUND',
    serializedBody: notFoundBody,
    error: { ok: false, status: 404, code: 'RESOURCE_NOT_FOUND', message: 'Resource not found', requestId },
  });
  const notFound = await send(body, headers);
  expect(notFound.status).toBe(404);
  expectHeaders(notFound, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' });
  expect(await notFound.text()).toBe(notFoundBody);

  dependencies.verify.mockReturnValueOnce({
    ok: false, status: 422, code: 'RECEIPT_NOT_FOUND_OR_MISMATCH', message: 'synthetic receipt mismatch',
  });
  const wrongReceipt = await send(body, headers);
  expect(wrongReceipt.status).toBe(422);
  expect(await wrongReceipt.json()).toMatchObject({
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    message: 'RECEIPT_NOT_FOUND_OR_MISMATCH: synthetic receipt mismatch',
  });

  dependencies.verify.mockReturnValueOnce({
    ok: false, status: 409, code: 'SOURCE_UNREADABLE_FROZEN', message: 'synthetic source unavailable',
  });
  const unreadable = await send(body, headers);
  expect(unreadable.status).toBe(409);
  expect(await unreadable.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });

  configureVault(content, 0);
  const tampered = await send({ ...body, reopenedContentUtf8: content + '!' }, headers);
  expect(tampered.status).toBe(409);
  expect(await tampered.json()).toMatchObject({
    code: 'DIGEST_MISMATCH', verified: false, data: { verification: { verified: false } },
  });
  const wrongClientDigest = await send({ ...body, reopenedSha256: sha256('different bytes') }, headers);
  expect(wrongClientDigest.status).toBe(409);
  expect(await wrongClientDigest.json()).toMatchObject({
    code: 'DIGEST_MISMATCH', verified: false, data: { verification: { verified: true } },
  });
  expect(dependencies.persist).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
});

it('rechecks live values on replay and rejects changed parameters before verification', async () => {
  const { auth, record, epoch } = createFixture();
  const headers = { ...auth, 'idempotency-key': 'idem_r9u_revoke' };
  const body = { releaseId, reopenedContentUtf8: '合成撤权报告' };
  configureVault(body.reopenedContentUtf8, 0);

  const first = await send(body, headers);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ ok: true, data: { currentControlEpoch: 2 } });

  const conflict = await send({ ...body, reopenedContentUtf8: 'different bytes' }, headers);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'CONFLICT_PARAMS_OR_INVALIDATED' });
  expect(dependencies.verify).toHaveBeenCalledTimes(1);

  epoch.mockReturnValue(4);
  const message = 'synthetic control epoch advanced';
  dependencies.verify.mockReturnValueOnce({
    ok: false, status: 410, code: 'CONTROL_EPOCH_REVOKED', message,
  });
  const revoked = await send(body, headers);
  expect(revoked.status).toBe(410);
  expectHeaders(revoked, { 'cache-control': 'no-store', 'content-type': 'application/json' });
  expect(await revoked.json()).toEqual({
    ok: false, status: 410, code: 'CONTROL_EPOCH_REVOKED', message,
    verified: false, requestId, operationId: null, clearClientCache: true,
  });
  expect(dependencies.verify.mock.calls[1]?.[0].currentControlEpoch).toBe(4);

  dependencies.verify.mockReturnValueOnce({
    ok: false, status: 410, code: 'ARTIFACT_REVOKED_OR_SUPERSEDED', message: 'synthetic supersession',
  });
  const superseded = await send(body, headers);
  expect(superseded.status).toBe(410);
  expect(await superseded.json()).toMatchObject({
    code: 'ARTIFACT_REVOKED_OR_SUPERSEDED', clearClientCache: false,
  });
  expect(dependencies.persist).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledTimes(1);
});

it('maps persistence errors without publishing or retrying a write', async () => {
  const { auth, record } = createFixture();
  const operationId = 'op_r9u_persistence';
  const headers = { ...auth, 'idempotency-key': 'idem_r9u_persistence' };
  const body = { operationId, releaseId, reopenedContentUtf8: '合成事务报告' };
  configureVault(body.reopenedContentUtf8, 0);
  const unavailable = new CorePersistenceUnavailableError('synthetic persistence unavailable');
  dependencies.hydrate.mockRejectedValueOnce(unavailable);
  const hydrateFailure = await send(body, headers);
  expect(hydrateFailure.status).toBe(503);
  expect(await hydrateFailure.json()).toMatchObject({
    code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', operationId: null,
  });
  expect(dependencies.persist).not.toHaveBeenCalled();

  dependencies.persist.mockRejectedValueOnce(unavailable);
  const writeFailure = await send(body, headers);
  expect(writeFailure.status).toBe(503);
  expectHeaders(writeFailure, {
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-request-id': requestId,
    'x-opcorbit-error-reason': 'PG_CORE_PERSISTENCE_UNAVAILABLE',
  });
  expect(await writeFailure.json()).toMatchObject({
    code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK', message: unavailable.message, operationId, requestId,
  });
  expect(dependencies.persist).toHaveBeenCalledTimes(1);

  dependencies.persist.mockRejectedValueOnce(new DurableVersionConflictError(
    409, 'CONTROL_EPOCH_STALE', 'synthetic concurrent epoch change',
  ));
  const conflict = await send(body, headers);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'CONTROL_EPOCH_STALE', operationId });
  expect(dependencies.persist).toHaveBeenCalledTimes(2);

  const unexpected = new Error('synthetic unexpected write failure');
  dependencies.persist.mockRejectedValueOnce(unexpected);
  await expect(send(body, headers)).rejects.toBe(unexpected);
  expect(dependencies.persist).toHaveBeenCalledTimes(3);
  expect(record).not.toHaveBeenCalled();
});
