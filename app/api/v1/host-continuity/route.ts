import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  EvaluateHostContinuityInputSchema,
  HOST_OFFLINE_UNAVAILABLE,
  HostContinuityError,
  HostContinuityTopologySchema,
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
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const PostHostContinuityBodySchema = EvaluateHostContinuityInputSchema.omit({
  tenantId: true,
}).extend({
  operationId: z.string().min(6).max(128).optional(),
  /**
   * When true, evaluating an offline sole configured host returns HTTP 503
   * `CHANNEL_UNAVAILABLE_NO_FALLBACK` with `HOST_OFFLINE_UNAVAILABLE` instead of
   * returning a 201 evaluation record.
   */
  requireOnlineHost: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const registry = getHostContinuityRegistry();
  const url = new URL(request.url);
  const topologyParam = url.searchParams.get('topology');

  let topologyFilter: z.infer<typeof HostContinuityTopologySchema> | undefined;
  if (topologyParam !== null && topologyParam.trim().length > 0) {
    const parsedTopology = HostContinuityTopologySchema.safeParse(
      topologyParam.trim(),
    );
    if (!parsedTopology.success) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: `Unsupported host continuity topology filter: "${topologyParam}"`,
        requestId,
      });
    }
    topologyFilter = parsedTopology.data;
  }

  const records = registry.listByTenant(actor.tenantId, topologyFilter);
  const collectionVersion = registry.getTenantCollectionVersion(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  const summary = {
    total: records.length,
    readyCount: records.filter((r) => r.status === 'CONTINUITY_READY').length,
    partialWaitingCount: records.filter(
      (r) => r.status === 'PARTIAL_EXECUTOR_WAITING',
    ).length,
    failoverCount: records.filter((r) => r.status === 'FAILOVER_ACTIVE').length,
    offlineUnavailableCount: records.filter(
      (r) => r.status === HOST_OFFLINE_UNAVAILABLE,
    ).length,
  };

  return apiSuccessResponse({
    requestId,
    etagVersion: collectionVersion,
    meta: buildDefaultMeta({
      workRev: collectionVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch,
      allowedActions: [
        'evaluate_host_continuity',
        'update_host_continuity',
        'recover_missed_run',
      ],
      blockingReasons:
        summary.offlineUnavailableCount > 0 ? [HOST_OFFLINE_UNAVAILABLE] : [],
    }),
    data: {
      records,
      summary,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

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

  const parsed = PostHostContinuityBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid host continuity evaluation payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for host continuity mutations',
      operationId,
    );
  }

  const scope = `host-continuity:${actor.tenantId}:post`;
  const paramsHash = computeCanonicalParamsHash({
    tenantId: actor.tenantId,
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

  const registry = getHostContinuityRegistry();
  const existingRecord = parsed.data.continuityId
    ? registry.getById(actor.tenantId, parsed.data.continuityId)
    : null;
  const expectedVersion = existingRecord
    ? existingRecord.version
    : registry.getTenantCollectionVersion(actor.tenantId);

  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedVersion}"`,
      requestId,
      operationId,
    });
  }

  const { operationId: _opId, requireOnlineHost, ...evalInput } = parsed.data;

  try {
    const record = registry.registerOrEvaluate(
      {
        ...evalInput,
        tenantId: actor.tenantId,
      },
      ifMatch.version,
    );

    if (requireOnlineHost && record.status === HOST_OFFLINE_UNAVAILABLE) {
      const errorResp = apiErrorResponse({
        status: 503,
        code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: `${HOST_OFFLINE_UNAVAILABLE}: sole configured host "${record.configuredPrimaryHostId}" is offline`,
        requestId,
        operationId,
      });
      const cloned = (await errorResp.clone().json()) as Record<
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
        status: 503,
        body: cloned,
        etagVersion: record.version,
        createdAt: new Date().toISOString(),
      });
      return errorResp;
    }

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: record.version,
      meta: buildDefaultMeta({
        workRev: record.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: currentControlEpoch,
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
      status: 201,
      body: clonedBody,
      etagVersion: record.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof HostContinuityError) {
      const code =
        err.code === 'PRECONDITION_VERSION_MISMATCH'
          ? 'PRECONDITION_VERSION_MISMATCH'
          : err.code === HOST_OFFLINE_UNAVAILABLE
            ? 'CHANNEL_UNAVAILABLE_NO_FALLBACK'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }
}
