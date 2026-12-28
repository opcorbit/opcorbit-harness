import { NextResponse } from 'next/server';
import { z } from 'zod';
import { BillingSourceMirrorRecordSchema } from '@contracts/reconciliation';
import { ExecutionModeSchema, ProjectIdSchema } from '@contracts/identity';
import {
  getReconciliationService,
  K2QuotaLedgerSnapshotEntrySchema,
  ReconciliationDomainError,
} from '@/domain/reconciliation';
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

const ReconcilePostBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  periodLabel: z.string().min(4).max(64),
  defaultExecutionMode: ExecutionModeSchema.optional(),
  executionModeByDelegation: z.record(z.string(), ExecutionModeSchema).optional(),
  records: z.array(BillingSourceMirrorRecordSchema),
  quotaLedgerSnapshot: z.array(K2QuotaLedgerSnapshotEntrySchema).optional(),
  syntheticOnly: z.literal(true),
  generatedAt: z.iso.datetime().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();
  const version = service.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'reconcile_source_mirrors',
        'inspect_capability_inventory',
        'dispatch_dual_target_handoff',
      ],
    }),
    data: {
      runs: service.listReconciliationRuns(actor.tenantId),
      handoffs: service.listHandoffLedgers(actor.tenantId),
      quotaLedgerMutated: false,
      version,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();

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

  const parsed = ReconcilePostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid reconciliation payload (syntheticOnly=true required)',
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
  const scope = `reconciliation:${actor.tenantId}:mirrors:post`;
  const paramsHash = computeCanonicalParamsHash({
    projectId: parsed.data.projectId,
    periodLabel: parsed.data.periodLabel,
    records: parsed.data.records,
    quotaLedgerSnapshot: parsed.data.quotaLedgerSnapshot ?? [],
    syntheticOnly: parsed.data.syntheticOnly,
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
    const { result, version } = service.runSourceMirrorReconciliation({
      tenantId: actor.tenantId,
      projectId: parsed.data.projectId,
      periodLabel: parsed.data.periodLabel,
      actorId: actor.actorId,
      defaultExecutionMode: parsed.data.defaultExecutionMode,
      executionModeByDelegation: parsed.data.executionModeByDelegation,
      records: parsed.data.records,
      quotaLedgerSnapshot: parsed.data.quotaLedgerSnapshot,
      syntheticOnly: parsed.data.syntheticOnly,
      generatedAt: parsed.data.generatedAt,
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
        allowedActions: ['view_reconciliation_diff'],
      }),
      data: {
        reconciliation: result,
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
    if (err instanceof ReconciliationDomainError) {
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 409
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
      message: err instanceof Error ? err.message : 'Reconciliation failed',
      requestId,
      operationId,
    });
  }
}
