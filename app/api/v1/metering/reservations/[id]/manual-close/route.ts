import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import {
  MeteringLedgerError,
  UnauthorizedManualCloseError,
  getMeteringRuntime,
} from '@/ai/metering';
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

const ManualCloseBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  riskAcceptanceNote: z
    .string()
    .trim()
    .min(10, 'riskAcceptanceNote must be at least 10 characters')
    .max(1000),
  unknownCostUpperBoundMicros: z
    .number()
    .int()
    .positive('unknownCostUpperBoundMicros must be > 0 (unknown cost is never 0)'),
  independentBranchIds: z.array(z.string().min(3).max(64)).default([]),
  executionMode: ExecutionModeSchema.default('byok'),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const { id: reservationId } = await context.params;
  const metering = getMeteringRuntime();

  // First check existence & project scope (G05 uniform 404 for unknown/out-of-scope IDs)
  const target = metering.getAuthorizedReservation(actor, reservationId);
  if (!target) {
    return uniformNotFoundResponse(requestId);
  }

  // C02 Responsible-Person RBAC enforcement: non-responsible actors receive 403
  if (actor.role !== 'sme_owner' && actor.role !== 'opportunity_approver') {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message: `Actor role "${actor.role}" is not authorized to execute C02 manual_closed; only owner or responsible lead (sme_owner / opportunity_approver) is permitted`,
      requestId,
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

  const parsed = ManualCloseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid manual-close payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  const scope = `metering:manual-close:${reservationId}`;
  const paramsHash = computeCanonicalParamsHash({
    reservationId,
    riskAcceptanceNote: parsed.data.riskAcceptanceNote,
    unknownCostUpperBoundMicros: parsed.data.unknownCostUpperBoundMicros,
    independentBranchIds: [...parsed.data.independentBranchIds].sort(),
    executionMode: parsed.data.executionMode,
  });

  if (idempotencyKey) {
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
        },
      });
    }
  }

  // P1-7: Unconditional mandatory If-Match (412)
  const expectedReservationVersion =
    target.reservation.status === 'pending_remote_unknown' ? 1 : 2;
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedReservationVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedReservationVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedReservationVersion}"`,
      requestId,
      operationId,
    });
  }

  // P1-7: Unconditional mandatory Idempotency-Key (400; zero synthetic-op-fallback fallback)
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for C02 manual-close mutations',
      operationId,
    );
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  try {
    const outcome = metering.manualCloseReservation({
      reservationId,
      manualClosedBy: actor.actorId,
      actorRole: actor.role,
      riskAcceptanceNote: parsed.data.riskAcceptanceNote,
      unknownCostUpperBoundMicros: parsed.data.unknownCostUpperBoundMicros,
      independentBranchIds: parsed.data.independentBranchIds,
      executionMode: parsed.data.executionMode,
      policyEpoch,
      controlEpoch,
    });

    runtime.sseBus.publish(
      {
        tenantId: actor.tenantId,
        projectId: target.projectId,
        eventType: 'usage.updated',
        resourceId: reservationId,
        resourceVersion: 2,
        policyEpoch,
        controlEpoch,
        projectForActor: (subscriber) => ({
          authorized: runtime.policy.canAccessProject(
            subscriber,
            target.projectId,
          ),
          authorizedVisibleCount: metering.listAuthorizedReservations(subscriber)
            .length,
        }),
      },
      Array.from(runtime.actors.values()),
    );

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch,
        allowedActions: ['reconcile_release_reservation', 'view_usage_summary'],
        blockingReasons: [
          '原预占金额继续锁定，禁止自动释放，须待正式账单对账核销后释放',
        ],
      }),
      data: {
        reservation: outcome.result.reservation,
        contractReservation: outcome.contractReservation,
        auditEntry: outcome.result.auditEntry,
        accountSnapshot: outcome.accountSnapshot,
        permanentlyExcludedOperationId:
          outcome.result.permanentlyExcludedOperationId,
        unfreezableIndependentBranches:
          outcome.result.unfreezableIndependentBranches,
        autoReleaseForbidden: outcome.result.reservation.autoReleaseForbidden,
        excludedFromTicketIssuance:
          outcome.result.reservation.excludedFromTicketIssuance,
      },
    });

    const cloned = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 200,
      body: cloned,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof UnauthorizedManualCloseError) {
      return apiErrorResponse({
        status: 403,
        code: 'FORBIDDEN_ACTION',
        message: err.message,
        requestId,
        operationId,
      });
    }
    if (err instanceof MeteringLedgerError) {
      const status =
        err.code === 'INVALID_STATE_TRANSITION' ? 409 : 422;
      return apiErrorResponse({
        status,
        code:
          status === 409
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Manual close failed',
      requestId,
      operationId,
    });
  }
}
