import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  getIncidentService,
  IncidentDomainError,
  SyntheticIncidentAlertInputSchema,
} from '@/domain/incidents';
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
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const IngestAlertsBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  syntheticOnly: z.literal(true),
  autoRemediationEnabled: z.literal(false).default(false),
  alerts: z.array(SyntheticIncidentAlertInputSchema).min(1),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getIncidentService();
  const version = service.getTenantVersion(actor.tenantId);
  const incidents = service.listTenantIncidents(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['ingest_synthetic_alerts', 'close_verified_incident'],
    }),
    data: {
      incidents,
      count: incidents.length,
      diagnosticsReadOnly: true,
      autoRemediationExecuted: false,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getIncidentService();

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

  const parsed = IngestAlertsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid incident alerts payload (syntheticOnly=true & autoRemediationEnabled=false required)',
      requestId,
    });
  }

  // Enforce tenant boundary: all alerts ingested by caller must belong to caller's tenant
  const crossTenantAlert = parsed.data.alerts.find(
    (a) => a.tenantId !== actor.tenantId,
  );
  if (crossTenantAlert) {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message: 'Cannot ingest synthetic alerts for another tenant',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  if (!operationId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'operationId (body or x-operation-id header) is required',
      requestId,
    });
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `incidents:${actor.tenantId}:ingest:post`;
  const paramsHash = computeCanonicalParamsHash({
    syntheticOnly: parsed.data.syntheticOnly,
    autoRemediationEnabled: parsed.data.autoRemediationEnabled,
    alerts: parsed.data.alerts,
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
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    const { result, version } = service.ingestSyntheticAlerts({
      syntheticOnly: parsed.data.syntheticOnly,
      autoRemediationEnabled: parsed.data.autoRemediationEnabled,
      alerts: parsed.data.alerts,
    });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['acknowledge_incident', 'close_verified_incident'],
      }),
      data: {
        dedupResult: result,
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
      status: 201,
      body: clonedBody,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof IncidentDomainError) {
      return apiErrorResponse({
        status: err.httpStatus,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Incident ingest failed',
      requestId,
      operationId,
    });
  }
}
