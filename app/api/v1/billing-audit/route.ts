import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  BillingAuditDomainError,
  CrossPeriodSplitAccountingInputSchema,
  MonthlyUsageCoverageInputSchema,
  WeeklySubscriptionReconcileInputSchema,
  getBillingP8L2Service,
} from '@/domain/reconciliation/billing-p8-l2';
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

const WeeklyActionSchema = WeeklySubscriptionReconcileInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('weekly_reconcile'),
  operationId: z.string().min(6).max(128).optional(),
});

const SplitActionSchema = CrossPeriodSplitAccountingInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('split_accounting'),
  operationId: z.string().min(6).max(128).optional(),
});

const MonthlyActionSchema = MonthlyUsageCoverageInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('monthly_coverage'),
  operationId: z.string().min(6).max(128).optional(),
});

const BillingAuditPostBodySchema = z.discriminatedUnion('action', [
  WeeklyActionSchema,
  SplitActionSchema,
  MonthlyActionSchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getBillingP8L2Service();
  const version = service.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'weekly_reconcile',
        'split_accounting',
        'monthly_coverage',
      ],
    }),
    data: {
      tenantId: actor.tenantId,
      version,
      weeklyReports: service.listWeeklyReports(actor.tenantId),
      splitAccountingRuns: service.listSplitAccountingRuns(actor.tenantId),
      monthlyReports: service.listMonthlyReports(actor.tenantId),
      autoRenewEnabled: false,
      unknownCostRankHidden: true,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;
  const service = getBillingP8L2Service();

  // C01 out-of-loop revocation / heartbeat fail-closed guard
  try {
    runtime.controlPlane.assertNotRevokedSync?.(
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
      });
    }
    throw err;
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

  const parsed = BillingAuditPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid billing audit payload (syntheticOnly=true required)',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for billing audit mutations',
      operationId,
    );
  }

  const scope = `billing-audit:${actor.tenantId}:${parsed.data.action}:post`;
  const paramsHash = computeCanonicalParamsHash(parsed.data);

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

  // Mandatory If-Match precondition on ALL mutation requests
  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentVersion}")`,
      operationId,
    );
  }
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
    let responseData: Record<string, unknown>;
    let nextVersion: number;

    if (parsed.data.action === 'weekly_reconcile') {
      const { action: _action, operationId: _opId, ...rest } = parsed.data;
      const out = service.runWeeklyReconciliation({
        ...rest,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
      });
      nextVersion = out.version;
      responseData = {
        action: 'weekly_reconcile',
        weeklyReport: out.result,
      };
    } else if (parsed.data.action === 'split_accounting') {
      const { action: _action, operationId: _opId, ...rest } = parsed.data;
      const out = service.runSplitAccounting({
        ...rest,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
      });
      nextVersion = out.version;
      responseData = {
        action: 'split_accounting',
        splitAccounting: out.result,
      };
    } else {
      const { action: _action, operationId: _opId, ...rest } = parsed.data;
      const out = service.runMonthlyCoverage({
        ...rest,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
      });
      nextVersion = out.version;
      responseData = {
        action: 'monthly_coverage',
        monthlyReport: out.result,
      };
    }

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: [
          'weekly_reconcile',
          'split_accounting',
          'monthly_coverage',
        ],
      }),
      data: responseData,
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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof BillingAuditDomainError) {
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 409
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : err.httpStatus === 403
              ? 'FORBIDDEN_ACTION'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Billing audit failed',
      requestId,
      operationId,
    });
  }
}
