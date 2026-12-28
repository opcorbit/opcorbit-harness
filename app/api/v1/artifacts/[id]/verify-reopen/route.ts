import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  requireAuthContext,
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const VerifyReopenBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  releaseId: z.string().min(6).max(128),
  serverReleaseReceiptId: z.string().min(6).max(128),
  reopenedContentUtf8: z.string().optional(),
  reopenedContentBase64: z.string().optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  getDeliverableStore();
  const vault = getArtifactVault();
  const { id } = await context.params;
  const { actor } = auth.context;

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
    serverReleaseReceiptId: body.serverReleaseReceiptId,
    reopenedContentUtf8: body.reopenedContentUtf8 ?? null,
    reopenedContentBase64: body.reopenedContentBase64 ?? null,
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

  if (idem.kind === 'replay') {
    return NextResponse.json(idem.record.body, {
      status: idem.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
      },
    });
  }

  const reopenedBytes: Uint8Array =
    body.reopenedContentBase64 !== undefined
      ? new Uint8Array(Buffer.from(body.reopenedContentBase64, 'base64'))
      : new TextEncoder().encode(body.reopenedContentUtf8 ?? '');

  const result = vault.verifyReopenedBytes(
    {
      actor,
      artifactId: id,
      releaseId: body.releaseId,
      serverReleaseReceiptId: body.serverReleaseReceiptId,
      reopenedBytes,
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
          requestId,
          operationId,
          clearClientCache: false,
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

  const response = apiSuccessResponse({
    requestId,
    operationId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [],
      blockingReasons: result.verification.verified
        ? ['external_distribution_forbidden']
        : ['reopened_file_digest_mismatch'],
    }),
    data: {
      verification: result.verification,
    },
  });

  if (idempotencyKey) {
    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 200,
      body: clonedBody,
      createdAt: new Date().toISOString(),
    });
  }

  return response;
}
