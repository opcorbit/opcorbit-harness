import { NextResponse } from 'next/server';
import { z } from 'zod';
import { BudgetGuardError, getMeteringRuntime } from '@/ai/metering';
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

const UpdateBudgetLimitBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    limitId: z.string().min(3).max(64),
    hardBudgetCapMicros: z.number().int().positive().optional(),
    perTurnMaxCostMicros: z.number().int().positive().optional(),
    maxToolCallsPerTurn: z.number().int().positive().max(100).optional(),
    maxModelRequestsPerTurn: z.number().int().positive().max(100).optional(),
    maxOutputTokensPerRequest: z.number().int().positive().max(262_144).optional(),
    allowSilentAccountFallback: z.boolean().optional(),
    allowSilentPathFallback: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.allowSilentAccountFallback === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowSilentAccountFallback'],
        message:
          'BYOK 独立计费禁止静默切换付款账户（allowSilentAccountFallback 必须保持 false）',
      });
    }
    if (val.allowSilentPathFallback === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowSilentPathFallback'],
        message:
          '禁止静默回落到订阅或其他执行路径（allowSilentPathFallback 必须保持 false）',
      });
    }
    if (
      val.hardBudgetCapMicros === undefined &&
      val.perTurnMaxCostMicros === undefined &&
      val.maxToolCallsPerTurn === undefined &&
      val.maxModelRequestsPerTurn === undefined &&
      val.maxOutputTokensPerRequest === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['limitId'],
        message: 'At least one budget or quota limit field must be provided',
      });
    }
  });

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId')?.trim() || null;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const metering = getMeteringRuntime();
  const limits = metering.budgetGuard.listLimits({
    tenantId: actor.tenantId,
    allowedProjectIds: actor.allowedProjectIds,
    projectId,
  });
  const accounts = metering
    .listAuthorizedAccounts(actor)
    .filter((a) => (projectId ? a.projectId === projectId : true));

  const maxVersion = limits.reduce((acc, item) => Math.max(acc, item.version), 1);
  const canEdit =
    actor.role === 'sme_owner' || actor.role === 'opportunity_approver';

  return apiSuccessResponse({
    requestId,
    etagVersion: maxVersion,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: canEdit
        ? ['view_budget_limits', 'update_budget_limits']
        : ['view_budget_limits'],
    }),
    data: {
      limits,
      accounts,
      enforcedInvariants: {
        silentAccountFallbackForbidden: true,
        silentPathFallbackForbidden: true,
        unknownCostCountedAsZeroForbidden: true,
      },
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;

  if (actor.role !== 'sme_owner' && actor.role !== 'opportunity_approver') {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message:
        'Only an authorized responsible lead or owner (sme_owner / opportunity_approver) may modify budget limits',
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

  const parsed = UpdateBudgetLimitBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid budget limit payload',
      requestId,
    });
  }

  const metering = getMeteringRuntime();
  const existing = metering.budgetGuard.getLimit(parsed.data.limitId);
  if (
    !existing ||
    existing.tenantId !== actor.tenantId ||
    !runtime.policy.canAccessProject(actor, existing.projectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `metering:limits:post:${existing.limitId}`;
  const paramsHash = computeCanonicalParamsHash({
    limitId: parsed.data.limitId,
    hardBudgetCapMicros: parsed.data.hardBudgetCapMicros ?? null,
    perTurnMaxCostMicros: parsed.data.perTurnMaxCostMicros ?? null,
    maxToolCallsPerTurn: parsed.data.maxToolCallsPerTurn ?? null,
    maxModelRequestsPerTurn: parsed.data.maxModelRequestsPerTurn ?? null,
    maxOutputTokensPerRequest: parsed.data.maxOutputTokensPerRequest ?? null,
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

  try {
    const updated = metering.budgetGuard.updateLimit({
      limitId: existing.limitId,
      expectedVersion: ifMatch.version,
      hardBudgetCapMicros: parsed.data.hardBudgetCapMicros,
      perTurnMaxCostMicros: parsed.data.perTurnMaxCostMicros,
      maxToolCallsPerTurn: parsed.data.maxToolCallsPerTurn,
      maxModelRequestsPerTurn: parsed.data.maxModelRequestsPerTurn,
      maxOutputTokensPerRequest: parsed.data.maxOutputTokensPerRequest,
      updatedBy: actor.actorId,
    });

    const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
    const controlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      null,
    );

    runtime.sseBus.publish(
      {
        tenantId: actor.tenantId,
        projectId: updated.projectId,
        eventType: 'usage.updated',
        resourceId: updated.limitId,
        resourceVersion: updated.version,
        policyEpoch,
        controlEpoch,
        projectForActor: (subscriber) => ({
          authorized: runtime.policy.canAccessProject(
            subscriber,
            updated.projectId,
          ),
          authorizedVisibleCount: metering.budgetGuard.listLimits({
            tenantId: subscriber.tenantId,
            allowedProjectIds: subscriber.allowedProjectIds,
          }).length,
        }),
      },
      Array.from(runtime.actors.values()),
    );

    const accountSnapshot = metering.ledger.getAccountSnapshot(updated.accountId);
    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: updated.version,
      meta: buildDefaultMeta({
        workRev: updated.version,
        policyEpoch,
        controlEpoch,
        allowedActions: ['view_budget_limits', 'update_budget_limits'],
      }),
      data: {
        limit: updated,
        accountSnapshot,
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
        etagVersion: updated.version,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    if (err instanceof BudgetGuardError && err.code === 'VERSION_CONFLICT') {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to update budget limit',
      requestId,
      operationId,
    });
  }
}
