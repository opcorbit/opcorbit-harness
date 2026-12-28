import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import {
  InsufficientBalanceError,
  MeteringLedgerError,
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
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const ReconcileReleaseBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  reconciliationRef: z
    .string()
    .trim()
    .min(4, 'Formal provider billing reconciliationRef (>= 4 chars) is required')
    .max(128),
  reconciledCostMicros: z.number().int().nonnegative(),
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

  const target = metering.getAuthorizedReservation(actor, reservationId);
  if (!target) {
    return uniformNotFoundResponse(requestId);
  }

  if (actor.role !== 'sme_owner' && actor.role !== 'opportunity_approver') {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message: `Actor role "${actor.role}" is not authorized to execute formal reconciliation release; only owner or responsible lead is permitted`,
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

  const parsed = ReconcileReleaseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid reconcile-release payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `metering:reconcile-release:${reservationId}`;
  const paramsHash = computeCanonicalParamsHash({
    reservationId,
    reconciliationRef: parsed.data.reconciliationRef,
    reconciledCostMicros: parsed.data.reconciledCostMicros,
    executionMode: parsed.data.executionMode,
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

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  try {
    const outcome = metering.reconcileReleaseReservation({
      reservationId,
      reconciliationRef: parsed.data.reconciliationRef,
      reconciledCostMicros: parsed.data.reconciledCostMicros,
      reconciledBy: actor.actorId,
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
        resourceVersion: 3,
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
        allowedActions: ['view_usage_summary'],
      }),
      data: {
        reservation: outcome.reservation,
        contractReservation: outcome.contractReservation,
        accountSnapshot: outcome.accountSnapshot,
        permanentlyExcludedOperationId: outcome.permanentlyExcludedOperationId,
        excludedFromTicketIssuance:
          outcome.reservation.excludedFromTicketIssuance,
      },
    });

    if (idempotencyKey) {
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
    }

    return response;
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return apiErrorResponse({
        status: 409,
        code: 'QUOTA_OR_BUDGET_EXCEEDED',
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
      message:
        err instanceof Error ? err.message : 'Reconciliation release failed',
      requestId,
      operationId,
    });
  }
}
