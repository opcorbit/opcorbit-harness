import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  S2DispatchError,
  createReadOnlyChecklistItems,
  getS2DualSlotStore,
  partitionChecklistIntoSubGraphs,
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

const ChecklistItemBodySchema = z.object({
  itemId: z.string().min(3).max(128),
  title: z.string().min(1).max(240),
  readOnly: z.boolean(),
  executionMode: z.string().min(1).max(64),
  sideEffectKind: z
    .enum(['none', 'db_write', 'external_write', 'file_mutation', 'message_send'])
    .optional(),
  priority: z.enum(['normal', 'urgent']).optional(),
  estimatedCostCents: z.number().int().nonnegative().optional(),
});

const PartitionChecklistBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  planId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  workGraphId: z.string().min(3).max(128),
  /** Optional shorthand to generate N synthetic read-only BYOK checklist items (e.g. 122) */
  generateReadOnlyCount: z.number().int().min(1).max(500).optional(),
  items: z.array(ChecklistItemBodySchema).optional(),
  maxNodesPerSubGraph: z.number().int().min(1).max(32).optional(),
  /** Intentionally accepted as boolean here so `autoChain: true` returns explicit S2_AUTO_CHAIN_FORBIDDEN */
  autoChain: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const schedulerRev = store.getSchedulerRev(actor.tenantId);

  const plans = store.listPlansForTenant(actor.tenantId, (projectId) =>
    runtime.policy.canAccessProject(actor, projectId),
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: schedulerRev,
    meta: buildDefaultMeta({
      graphRev: schedulerRev,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['partition_s2_checklist_122', 'approve_s2_batch'],
    }),
    data: {
      schedulerRev,
      plans,
      authorizedTotalCount: plans.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;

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

  const parsed = PartitionChecklistBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid checklist partition payload',
      requestId,
    });
  }

  const projectId = parsed.data.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for checklist partitioning mutations',
      operationId,
    );
  }

  const scope = `dispatch:s2:checklists:post:${actor.tenantId}:${projectId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId,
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

  const store = getS2DualSlotStore();
  const currentSchedulerRev = store.getSchedulerRev(actor.tenantId);

  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentSchedulerRev}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentSchedulerRev) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentSchedulerRev}"`,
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

  try {
    const items =
      parsed.data.items && parsed.data.items.length > 0
        ? parsed.data.items.map((i) => ({
            itemId: i.itemId,
            title: i.title,
            readOnly: i.readOnly,
            executionMode: i.executionMode,
            sideEffectKind: i.sideEffectKind as S2SideEffectKind | undefined,
            priority: i.priority,
            estimatedCostCents: i.estimatedCostCents,
          }))
        : createReadOnlyChecklistItems(parsed.data.generateReadOnlyCount ?? 122);

    const plan = partitionChecklistIntoSubGraphs({
      planId: parsed.data.planId,
      tenantId: actor.tenantId,
      projectId,
      workGraphId: parsed.data.workGraphId,
      items,
      maxNodesPerSubGraph: parsed.data.maxNodesPerSubGraph,
      autoChain: parsed.data.autoChain,
    });

    store.savePlan(plan);
    const nextSchedulerRev = store.bumpSchedulerRev(actor.tenantId);

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: plan.version,
      headers: {
        'X-S2-Scheduler-Rev': `v${nextSchedulerRev}`,
      },
      meta: buildDefaultMeta({
        graphRev: nextSchedulerRev,
        planRev: plan.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['approve_s2_batch', 'insert_urgent_checklist_item'],
      }),
      data: {
        plan,
        schedulerRev: nextSchedulerRev,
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
      etagVersion: plan.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof S2DispatchError) {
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
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to partition checklist',
      requestId,
      operationId,
    });
  }
}
