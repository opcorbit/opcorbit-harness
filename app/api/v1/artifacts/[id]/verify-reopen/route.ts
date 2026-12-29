import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import {
  apiErrorResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  persistIdempotencyToPg,
  requireAuthContext,
  idempotencyKeyRequiredResponse,
  type StoredIdempotencyRecord,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';
import { constantTimeSha256Equals } from '@/domain/releases';

export const dynamic = 'force-dynamic';

const VerifyReopenBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  releaseId: z.string().min(6).max(128),
  serverReleaseReceiptId: z.string().min(6).max(128).optional(),
  reopenedContentUtf8: z.string().optional(),
  reopenedContentBase64: z.string().optional(),
  reopenedSha256: Sha256HexSchema.optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  getDeliverableStore();
  const vault = getArtifactVault();
  const { id } = await context.params;
  const { actor, session } = auth.context;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const parsed = VerifyReopenBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid reopen verification payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `artifacts:${id}:verify-reopen`;
  const paramsHash = computeCanonicalParamsHash({
    artifactId: id,
    releaseId: body.releaseId,
    serverReleaseReceiptId: body.serverReleaseReceiptId ?? null,
    reopenedContentUtf8: body.reopenedContentUtf8 ?? null,
    reopenedContentBase64: body.reopenedContentBase64 ?? null,
    reopenedSha256: body.reopenedSha256 ?? null,
  });

  const idem = runtime.checkIdempotency({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (idem.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: idem.reason,
      requestId,
      operationId,
    });
  }

  const reopenedBytes: Uint8Array =
    body.reopenedContentBase64 !== undefined
      ? new Uint8Array(Buffer.from(body.reopenedContentBase64, 'base64'))
      : new TextEncoder().encode(body.reopenedContentUtf8 ?? '');

  // Query authoritative server controlEpoch & session revocation state (NEVER trust client epoch!)
  // P1-3: Always execute live C01/revocation/release/digest verification BEFORE allowing any
  // Idempotency-Key replay so a revoked artifact can NEVER replay a stale `verified: true`!
  const entrySnapshot = vault.getEntrySnapshot(id);
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    entrySnapshot?.record.opportunityId ?? null,
  );

  const result = vault.verifyReopenedBytes(
    {
      actor,
      artifactId: id,
      releaseId: body.releaseId,
      serverReleaseReceiptId: body.serverReleaseReceiptId,
      reopenedBytes,
      currentControlEpoch,
      callerSessionId: session?.sessionId ?? null,
      isSessionRevoked: (sid) =>
        runtime.controlPlane.isSessionRevoked(sid) ||
        runtime.getActiveSession(sid) === null,
    },
    requestId,
  );

  if (!result.ok) {
    if (result.status === 404) {
      return new NextResponse(result.serializedBody, {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    if (result.status === 410) {
      return NextResponse.json(
        {
          ok: false,
          status: 410,
          code: result.code,
          message: result.message,
          verified: false,
          requestId,
          operationId,
          clearClientCache: result.code === 'CONTROL_EPOCH_REVOKED',
        },
        { status: 410, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return apiErrorResponse({
      status: result.status,
      code:
        result.status === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: `${result.code}: ${result.message}`,
      requestId,
      operationId,
    });
  }

  // Fail-closed on byte tamper or client-reported SHA-256 mismatch (NEVER return 200 on tampered bytes!)
  const clientHashMismatch =
    body.reopenedSha256 !== undefined &&
    !constantTimeSha256Equals(
      body.reopenedSha256,
      result.verification.reopenedLocalSha256,
    );

  if (!result.verification.verified || clientHashMismatch) {
    return NextResponse.json(
      {
        ok: false,
        status: 409,
        code: 'DIGEST_MISMATCH',
        message:
          '重开文件字节 SHA-256 与服务端持久化不可变工件摘要不匹配，已拒绝核验',
        verified: false,
        requestId,
        operationId,
        clearClientCache: false,
        data: {
          verification: result.verification,
        },
      },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (idem.kind === 'replay') {
    return NextResponse.json(idem.record.body, {
      status: idem.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
      },
    });
  }

  const receipt = {
    ok: true,
    status: 200,
    requestId,
    operationId,
    meta: buildDefaultMeta({
      policyEpoch: Math.max(
        runtime.getTenantPolicyEpoch(actor.tenantId),
        entrySnapshot?.record.policyEpoch ?? 1,
      ),
      controlEpoch: currentControlEpoch,
      allowedActions: [],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      verification: result.verification,
      originalReleaseEpoch: result.verification.originalReleaseEpoch ?? 1,
      currentControlEpoch,
    },
  } as const;

  const response = NextResponse.json(receipt, {
    status: receipt.status,
    headers: {
      'Cache-Control': 'no-store',
      'x-request-id': requestId,
    },
  });
  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    outcomeStatus: 'completed',
    status: receipt.status,
    body: receipt,
    createdAt: result.verification.verifiedAt,
  } satisfies StoredIdempotencyRecord;
  try {
    await persistIdempotencyToPg(runtime, idemRec);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(
      err,
      requestId,
      operationId,
    );
    if (mapped) return mapped;
    throw err;
  }
  runtime.recordIdempotency(idemRec);

  return response;
}
