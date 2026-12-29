import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import { ArtifactIdSchema, ReleaseIdSchema } from '@contracts/releases';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  idempotencyKeyRequiredResponse,
  mapCorePersistenceErrorToResponse,
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
  type StoredIdempotencyRecord,
} from '@/http';
import { getArtifactVault } from '@/artifacts';
import { getDeliverableStore } from '@/domain/marketing';
import { constantTimeSha256Equals, sha256Bytes } from '@/domain/releases';

export const dynamic = 'force-dynamic';

const RegisterArtifactBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    artifactId: ArtifactIdSchema.optional(),
    projectId: z.string().min(3).max(64),
    opportunityId: z.string().min(3).max(64),
    releaseId: ReleaseIdSchema,
    artifactKind: z
      .enum(['brand_onepager_04', 'evidence_export', 'audit_pack'])
      .default('brand_onepager_04'),
    contentUtf8: z.string().optional(),
    contentBase64: z.string().optional(),
    expectedSha256: Sha256HexSchema.optional(),
    visibleToOperator: z.boolean().optional(),
  })
  .refine(
    (v) =>
      (typeof v.contentUtf8 === 'string' && v.contentUtf8.length > 0) ||
      (typeof v.contentBase64 === 'string' && v.contentBase64.length > 0),
    { message: 'Either non-empty contentUtf8 or contentBase64 is required' },
  );

export async function GET(request: Request) {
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
  const { actor } = auth.context;
  const artifacts = vault.listAuthorizedArtifacts(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['preview_artifact', 'download_artifact', 'verify_reopen'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      artifacts,
      authorizedVisibleCount: artifacts.length,
    },
  });
}

/**
 * F04 Immutable Artifact Registration Endpoint:
 * Persists immutable `artifactId`, server-authoritative `originalReleaseEpoch`,
 * `contentSha256`, `sessionId`, and revocation association in PostgreSQL 18.
 */
export async function POST(request: Request) {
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

  const parsed = RegisterArtifactBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid artifact registration payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for F04 artifact registration',
      operationId,
    );
  }

  const contentBytes: Uint8Array =
    body.contentBase64 !== undefined
      ? new Uint8Array(Buffer.from(body.contentBase64, 'base64'))
      : new TextEncoder().encode(body.contentUtf8 ?? '');

  if (contentBytes.byteLength === 0) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Artifact bytes cannot be empty',
      requestId,
      operationId,
    });
  }

  const computedSha256 = sha256Bytes(contentBytes);
  if (
    body.expectedSha256 &&
    !constantTimeSha256Equals(computedSha256, body.expectedSha256)
  ) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'DIGEST_MISMATCH: Provided expectedSha256 does not match uploaded bytes',
      requestId,
      operationId,
    });
  }

  const scope = `artifacts:post:${body.releaseId}`;
  const paramsHash = computeCanonicalParamsHash({
    artifactId: body.artifactId ?? null,
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    releaseId: body.releaseId,
    artifactKind: body.artifactKind,
    computedSha256,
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

  // C01 fail-closed revocation check BEFORE registering F04 artifact
  const expectedControlEpoch =
    auth.context.session?.controlEpoch ??
    runtime.controlPlane.getControlEpoch(actor.tenantId, body.opportunityId);
  try {
    runtime.assertMutationAllowedSync(actor.tenantId, null, expectedControlEpoch);
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      body.opportunityId,
      expectedControlEpoch,
    );
  } catch (err) {
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    throw err;
  }

  const originalReleaseEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    body.opportunityId,
  );

  const registered = vault.registerF04Artifact({
    actor,
    artifactId: body.artifactId,
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    releaseId: body.releaseId,
    artifactKind: body.artifactKind,
    content: contentBytes,
    originalReleaseEpoch,
    sessionId: session?.sessionId ?? null,
    visibleToOperator: body.visibleToOperator,
  });

  if (!registered.ok) {
    if (registered.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: registered.status,
      code: codeMap[registered.status],
      message: `${registered.code}: ${registered.message}`,
      requestId,
      operationId,
    });
  }

  const responseBody = {
    ok: true,
    status: 201,
    requestId,
    operationId,
    meta: buildDefaultMeta({
      workRev: registered.entry.record.evidenceVersion,
      policyEpoch: registered.entry.record.policyEpoch,
      controlEpoch: originalReleaseEpoch,
      allowedActions: ['verify_reopen', 'download_artifact'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      artifact: registered.entry.record,
      originalReleaseEpoch: registered.entry.originalReleaseEpoch,
      contentSha256: registered.entry.record.sha256Digest,
      revokedAt: registered.entry.revokedAt,
      sessionId: registered.entry.sessionId,
      receipt: registered.receipt,
    },
  } as const;

  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    outcomeStatus: 'completed',
    status: responseBody.status,
    body: responseBody,
    etagVersion: registered.entry.record.version,
    createdAt: registered.entry.record.createdAt,
  } satisfies StoredIdempotencyRecord;

  // Serialize the idempotency payload for the client before starting durable writes.
  const response = NextResponse.json(idemRec.body, {
    status: idemRec.status,
    headers: {
      'Cache-Control': 'no-store',
      'x-request-id': responseBody.requestId,
      'X-Content-SHA256': responseBody.data.contentSha256,
      'X-Server-Release-Receipt': responseBody.data.receipt.serverReleaseReceiptId,
      ETag: `"v${idemRec.etagVersion}"`,
    },
  });

  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      await tx.upsertArtifact(registered.entry);
      await tx.insertArtifactReceipt(registered.receipt);
      await tx.upsertIdempotency(idemRec);
    });
  } catch (err) {
    vault.restoreEntrySnapshot(
      registered.entry.record.artifactId,
      null,
      registered.receipt.serverReleaseReceiptId,
    );
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  runtime.recordIdempotency(idemRec);
  return response;
}
