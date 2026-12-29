import { NextResponse } from 'next/server';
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
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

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

  const { id } = await context.params;
  const { actor } = auth.context;

  // Check existence & authorization FIRST (G05 uniform 404 for unauthorized/revoked/nonexistent)
  const existing = runtime
    .listAuthorizedInbox(actor)
    .find((item) => item.inboxId === id);
  if (!existing) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request);
  const idempotencyKey = extractIdempotencyKey(request);
  const scope = `inbox:${id}:read:post`;
  const paramsHash = computeCanonicalParamsHash({
    inboxId: id,
    action: 'mark_read',
  });

  // P1-3 + P1-7: Validate mandatory If-Match AND C01 revocation BEFORE allowing idempotency replay!
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${existing.sourceVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== existing.sourceVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.sourceVersion}"`,
      requestId,
      operationId,
    });
  }

  // P1-7: Unconditional mandatory Idempotency-Key (400)
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for inbox read mutations',
      operationId,
    );
  }

  // C01 fail-closed check BEFORE replay or mutating read state
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      auth.context.session?.controlEpoch,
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
        'x-request-id': requestId,
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  // Codex P1-10 + Grok P0-2: Commit-Before-Publish!
  // Stage read mutation WITHOUT modifying live runtime inbox item until PG18 COMMIT succeeds.
  const staged = runtime.stageMarkInboxRead(actor, id);
  if (!staged) {
    return uniformNotFoundResponse(requestId);
  }

  const readAt = new Date().toISOString();
  const response = apiSuccessResponse({
    requestId,
    operationId,
    etagVersion: staged.sourceVersion,
    meta: buildDefaultMeta({
      workRev: staged.sourceVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['open_source_resource'],
      blockingReasons: ['read_does_not_close_or_sign_approval'],
    }),
    data: {
      item: {
        ...staged,
        approvalSigned: false,
      },
      readDoesNotClose: true,
      closed: false,
      approvalSigned: false,
      persistedAt: readAt,
    },
  });

  const cloned = (await response.clone().json()) as Record<string, unknown>;
  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatch.version,
    outcomeStatus: 'completed' as const,
    status: 200,
    body: cloned,
    etagVersion: staged.sourceVersion,
    createdAt: readAt,
  };

  let pgReplayBody: Record<string, unknown> | null = null;
  let pgReplayStatus = 200;
  let pgReplayEtag: number | undefined;
  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
        createdAt: readAt,
      });
      if (pgRes.kind === 'replay') {
        pgReplayBody = pgRes.record.body;
        pgReplayStatus = pgRes.record.status;
        pgReplayEtag = pgRes.record.etagVersion;
        return;
      }
      await tx.upsertInboxItem(staged, readAt);
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (pgReplayBody !== null) {
    return NextResponse.json(pgReplayBody, {
      status: pgReplayStatus,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        'x-request-id': requestId,
        ...(pgReplayEtag !== undefined ? { ETag: `"v${pgReplayEtag}"` } : {}),
      },
    });
  }

  // Publish into live memory ONLY AFTER PG18 COMMIT succeeded!
  runtime.publishInboxItem(staged);
  runtime.recordIdempotency(idemRec);
  return response;
}
