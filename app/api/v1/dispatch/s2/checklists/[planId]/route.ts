import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  S2DispatchError,
  approveChecklistSubGraphBatch,
  executeApprovedChecklistBatch,
  getS2DualSlotStore,
  insertUrgentIntoChecklistPlan,
  type S2SideEffectKind,
} from '@/dispatch/dual-slot-s2';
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

const PatchChecklistPlanBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve_batch'),
    operationId: z.string().min(6).max(128).optional(),
    batchId: z.string().min(3).max(128),
    approvalNote: z.string().min(1).max(300).optional(),
    autoChain: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('execute_batch'),
    operationId: z.string().min(6).max(128).optional(),
    batchId: z.string().min(3).max(128),
    taskDurationMs: z.number().int().min(10).max(500).optional(),
    autoChain: z.boolean().optional(),
    quotaPolicy: z
      .object({
        quotaCapCents: z.number().int().nonnegative(),
        alreadySpentCents: z.number().int().nonnegative().optional(),
      })
      .optional(),
  }),
  z.object({
    action: z.literal('insert_urgent'),
    operationId: z.string().min(6).max(128).optional(),
    item: z.object({
      itemId: z.string().min(3).max(128),
      title: z.string().min(1).max(240),
      readOnly: z.boolean(),
      executionMode: z.string().min(1).max(64),
      sideEffectKind: z
        .enum(['none', 'db_write', 'external_write', 'file_mutation', 'message_send'])
        .optional(),
      estimatedCostCents: z.number().int().nonnegative().optional(),
    }),
  }),
]);

export async function GET(
  request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { planId } = await context.params;
  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const plan = store.getPlan(planId);

  if (
    !plan ||
    plan.tenantId !== actor.tenantId ||
    !runtime.policy.canAccessProject(actor, plan.projectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: plan.version,
    meta: buildDefaultMeta({
      graphRev: store.getSchedulerRev(actor.tenantId),
      planRev: plan.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['approve_s2_batch', 'execute_s2_batch', 'insert_urgent_checklist_item'],
    }),
    data: { plan },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ planId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { planId } = await context.params;
  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const plan = store.getPlan(planId);

  if (
    !plan ||
    plan.tenantId !== actor.tenantId ||
    !runtime.policy.canAccessProject(actor, plan.projectId)
  ) {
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

  const parsed = PatchChecklistPlanBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid checklist plan mutation payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for checklist plan mutations',
      operationId,
    );
  }

  const scope = `dispatch:s2:checklists:${planId}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    planId,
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
      `If-Match header is required (expected "v${plan.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== plan.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${plan.version}"`,
      requestId,
      operationId,
    });
  }

  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      auth.context.session?.controlEpoch,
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

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);

  try {
    let updatedPlan = plan;
    let runReport = null;

    if (parsed.data.action === 'approve_batch') {
      updatedPlan = approveChecklistSubGraphBatch(plan, {
        batchId: parsed.data.batchId,
        approverActorId: actor.actorId,
        approvalNote: parsed.data.approvalNote,
        autoChain: parsed.data.autoChain,
      });
      store.savePlan(updatedPlan);
    } else if (parsed.data.action === 'execute_batch') {
      const result = await executeApprovedChecklistBatch({
        plan,
        batchId: parsed.data.batchId,
        autoChain: parsed.data.autoChain,
        policyEpoch,
        controlEpoch,
        taskDurationMs: parsed.data.taskDurationMs ?? 20,
        quotaPolicy: parsed.data.quotaPolicy,
        revocation: {
          expectedControlEpoch: auth.context.session?.controlEpoch ?? controlEpoch,
          assertNotRevoked: () =>
            runtime.assertMutationAllowedSync(
              actor.tenantId,
              null,
              auth.context.session?.controlEpoch,
            ),
        },
      });
      updatedPlan = result.updatedPlan;
      runReport = result.runReport;
      store.savePlan(updatedPlan);
      store.saveRun(runReport);
    } else {
      updatedPlan = insertUrgentIntoChecklistPlan(plan, {
        itemId: parsed.data.item.itemId,
        title: parsed.data.item.title,
        readOnly: parsed.data.item.readOnly,
        executionMode: parsed.data.item.executionMode,
        sideEffectKind: parsed.data.item.sideEffectKind as S2SideEffectKind | undefined,
        priority: 'urgent',
        estimatedCostCents: parsed.data.item.estimatedCostCents,
      });
      store.savePlan(updatedPlan);
    }

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: updatedPlan.version,
      meta: buildDefaultMeta({
        graphRev: store.getSchedulerRev(actor.tenantId),
        planRev: updatedPlan.version,
        policyEpoch,
        controlEpoch,
        allowedActions: ['approve_s2_batch', 'execute_s2_batch', 'insert_urgent_checklist_item'],
      }),
      data: {
        plan: updatedPlan,
        run: runReport,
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
      etagVersion: updatedPlan.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof S2DispatchError) {
      if (err.status === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.status === 409 ? 409 : 422,
        code:
          err.status === 409
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: `[${err.code}] ${err.message}`,
        requestId,
        operationId,
      });
    }
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Checklist plan mutation failed',
      requestId,
      operationId,
    });
  }
}
