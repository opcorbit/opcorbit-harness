import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getIncidentService, IncidentDomainError } from '@/domain/incidents';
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
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const CloseIncidentBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  expectedLatestFailureAt: z.iso.datetime(),
  recoveryCheckPassedAt: z.iso.datetime(),
  recoveryVerified: z.boolean().default(true),
  executionReceiptId: z.string().min(4).max(128).nullable().default('exec_rcpt_verified_01'),
  closeRequestedAt: z.iso.datetime(),
  decisionControlEpoch: z.number().int().nonnegative().optional(),
  competingFailure: z
    .object({
      alertId: z.string().min(4).max(128),
      summary: z.string().min(1).max(500),
      observedAt: z.iso.datetime(),
      committedAt: z.iso.datetime(),
    })
    .nullable()
    .optional(),
  syntheticOnly: z.literal(true),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getIncidentService();
  const existing = service.getIncident(actor.tenantId, id);

  if (!existing) {
    // G05: uniform 404 for nonexistent or cross-tenant incident cycle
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

  const parsed = CloseIncidentBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid incident close payload (syntheticOnly=true required)',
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
  const scope = `incidents:${actor.tenantId}:${id}:close`;
  const paramsHash = computeCanonicalParamsHash({
    incidentCycleId: id,
    ...parsed.data,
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

  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== existing.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.version}"`,
      requestId,
      operationId,
    });
  }

  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );
  const actorRole =
    actor.role === 'sme_owner' ||
    actor.role === 'opportunity_approver' ||
    actor.role === 'operator' ||
    actor.role === 'auditor_readonly'
      ? actor.role
      : 'operator';

  try {
    const { resolution, state, linkedNewState } =
      service.attemptCloseOrResolveConflict(actor.tenantId, id, {
        actorId: actor.actorId,
        actorRole,
        actorRevoked: !actor.active,
        decisionControlEpoch:
          parsed.data.decisionControlEpoch ?? currentControlEpoch,
        currentControlEpoch,
        expectedLatestFailureAt: parsed.data.expectedLatestFailureAt,
        recoveryCheckPassedAt: parsed.data.recoveryCheckPassedAt,
        recoveryVerified: parsed.data.recoveryVerified,
        executionReceiptId: parsed.data.executionReceiptId,
        closeRequestedAt: parsed.data.closeRequestedAt,
        competingFailure: parsed.data.competingFailure ?? null,
        syntheticOnly: parsed.data.syntheticOnly,
      });

    if (resolution.outcome === 'rejected_close_blocked') {
      const conflictPayload = {
        ok: false as const,
        status: 409 as const,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED' as const,
        conflictCode: 'NEW_FAILURE_BLOCKS_CLOSE' as const,
        message: resolution.message,
        requestId,
        operationId,
        clearClientCache: false,
        data: {
          resolution,
          incident: state,
        },
      };

      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 409,
        body: conflictPayload,
        etagVersion: state.version,
        createdAt: new Date().toISOString(),
      });

      return NextResponse.json(conflictPayload, {
        status: 409,
        headers: {
          'Cache-Control': 'no-store',
          ETag: `"v${state.version}"`,
        },
      });
    }

    const status: 200 | 201 = resolution.httpStatus;
    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: state.version,
      meta: buildDefaultMeta({
        workRev: state.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: currentControlEpoch,
        allowedActions:
          resolution.outcome === 'opened_linked_recurrence_cycle'
            ? ['triage_linked_recurrence_cycle']
            : ['view_closed_incident'],
      }),
      data: {
        resolution,
        incident: state,
        linkedNewIncident: linkedNewState,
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
      status,
      body: clonedBody,
      etagVersion: state.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof IncidentDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
              ? 'CONTROL_EPOCH_STALE'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Incident close failed',
      requestId,
      operationId,
    });
  }
}
