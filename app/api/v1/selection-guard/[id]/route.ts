import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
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
import { getSelectionIsolationStore } from '@/artifacts/selection-isolation-g2';

export const dynamic = 'force-dynamic';

const PatchSelectionBundleBodySchema = z.object({
  action: z.literal('remove_item'),
  operationId: z.string().min(6).max(128).optional(),
  itemId: z.string().min(2).max(128),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const store = getSelectionIsolationStore();
  const lookup = store.lookupBundleConstantWork(actor, id, requestId);

  if (!lookup.foundAndAuthorized) {
    return uniformNotFoundResponse(requestId);
  }

  const bundle = lookup.value;
  return apiSuccessResponse({
    requestId,
    etagVersion: bundle.version,
    meta: buildDefaultMeta({
      policyEpoch: bundle.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: bundle.outboundBlocked
        ? []
        : ['remove_selection_item', 'dispatch_isolated_round'],
      blockingReasons: bundle.outboundBlocked
        ? ['selection_isolation_unprovable_zero_outbound']
        : [],
    }),
    data: {
      bundle,
      proof: bundle.proof,
      metrics: bundle.metrics,
    },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor, session } = auth.context;
  const store = getSelectionIsolationStore();
  const lookup = store.lookupBundleConstantWork(actor, id, requestId);

  if (!lookup.foundAndAuthorized) {
    return uniformNotFoundResponse(requestId);
  }

  const currentBundle = lookup.value;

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

  const operationId = extractOperationId(
    request,
    rawBody && typeof rawBody === 'object'
      ? (rawBody as Record<string, unknown>)['operationId']
      : undefined,
  );

  // P1-7: Mandatory Idempotency-Key
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for selection-guard mutations',
      operationId,
    );
  }

  const parsed = PatchSelectionBundleBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid selection-guard patch payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const scope = `selection-guard:${id}:patch:remove_item`;
  const paramsHash = computeCanonicalParamsHash({
    bundleId: id,
    action: body.action,
    itemId: body.itemId,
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

  // P1-7: Mandatory If-Match matching bundle.version
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentBundle.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentBundle.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentBundle.version}"`,
      requestId,
      operationId,
    });
  }

  // P0-2: C01 revocation + heartbeat fail-closed fence
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      session?.controlEpoch,
    );
  } catch (err) {
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }

  const updated = store.removeItemFromBundle({
    actor,
    bundleId: id,
    ifMatchVersion: ifMatch.version,
    itemId: body.itemId,
  });

  if (!updated.ok) {
    if (updated.status === 404) return uniformNotFoundResponse(requestId);
    const codeMap = {
      412: 'PRECONDITION_VERSION_MISMATCH',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: updated.status,
      code: codeMap[updated.status],
      message: `${updated.code}: ${updated.message}`,
      requestId,
      operationId,
    });
  }

  const response = apiSuccessResponse({
    status: 200,
    requestId,
    operationId,
    etagVersion: updated.bundle.version,
    meta: buildDefaultMeta({
      policyEpoch: updated.bundle.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: updated.bundle.outboundBlocked
        ? []
        : ['remove_selection_item', 'dispatch_isolated_round'],
      blockingReasons: updated.bundle.outboundBlocked
        ? ['selection_isolation_unprovable_zero_outbound']
        : [],
    }),
    data: {
      bundle: updated.bundle,
      proof: updated.bundle.proof,
      metrics: updated.bundle.metrics,
    },
  });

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
    etagVersion: updated.bundle.version,
    createdAt: new Date().toISOString(),
  });

  return response;
}
