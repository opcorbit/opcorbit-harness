import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  HOST_OFFLINE_UNAVAILABLE,
  HostContinuityError,
  UpdateHostContinuityInputSchema,
  getHostContinuityRegistry,
} from '@/dispatch/host-continuity-d1a';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const PatchHostContinuityBodySchema = UpdateHostContinuityInputSchema.extend({
  operationId: z.string().min(6).max(128).optional(),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ continuityId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { continuityId } = await context.params;
  const { actor } = auth.context;
  const registry = getHostContinuityRegistry();
  const record = registry.getById(actor.tenantId, continuityId);

  if (!record) {
    return uniformNotFoundResponse(requestId);
  }

  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: record.version,
    meta: buildDefaultMeta({
      workRev: record.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch,
      allowedActions:
        record.status === HOST_OFFLINE_UNAVAILABLE
          ? ['wait_for_host_wake', 'update_host_continuity']
          : ['update_host_continuity', 'recover_missed_run'],
      blockingReasons: record.blockingReasons,
    }),
    data: {
      record,
      status: record.status,
      errorCode: record.errorCode,
      succeeded: record.succeeded,
      honestOffline: record.status === HOST_OFFLINE_UNAVAILABLE,
    },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ continuityId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { continuityId } = await context.params;
  const { actor, session } = auth.context;
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );
  if (session && session.controlEpoch < currentControlEpoch) {
    return apiErrorResponse({
      status: 409,
      code: 'CONTROL_EPOCH_STALE',
      message: 'Session control epoch is stale after revocation',
      requestId,
      clearClientCache: true,
    });
  }

  const registry = getHostContinuityRegistry();
  const existing = registry.getById(actor.tenantId, continuityId);
  if (!existing) {
    return uniformNotFoundResponse(requestId);
  }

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

  const parsed = PatchHostContinuityBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid host continuity patch payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for host continuity updates',
      operationId,
    );
  }

  const scope = `host-continuity:${actor.tenantId}:${continuityId}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    tenantId: actor.tenantId,
    continuityId,
    payload: parsed.data,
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
        'x-request-id': requestId,
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${existing.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== existing.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.version}"`,
      requestId,
      operationId,
    });
  }

  const { operationId: _opId, ...patch } = parsed.data;

  try {
    const updated = registry.update(
      actor.tenantId,
      continuityId,
      patch,
      ifMatch.version,
    );
    if (!updated) {
      return uniformNotFoundResponse(requestId);
    }

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: updated.version,
      meta: buildDefaultMeta({
        workRev: updated.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: currentControlEpoch,
        allowedActions:
          updated.status === HOST_OFFLINE_UNAVAILABLE
            ? ['wait_for_host_wake', 'update_host_continuity']
            : ['update_host_continuity', 'recover_missed_run'],
        blockingReasons: updated.blockingReasons,
      }),
      data: {
        record: updated,
        status: updated.status,
        errorCode: updated.errorCode,
        succeeded: updated.succeeded,
        honestOffline: updated.status === HOST_OFFLINE_UNAVAILABLE,
      },
    });

    const clonedBody = (await response.clone().json()) as Record<
      string,
      unknown
    >;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 200,
      body: clonedBody,
      etagVersion: updated.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof HostContinuityError) {
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.code === 'PRECONDITION_VERSION_MISMATCH'
            ? 'PRECONDITION_VERSION_MISMATCH'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }
}
