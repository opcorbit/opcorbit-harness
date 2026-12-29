import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  SingleActiveSlotError,
  WorkGraphError,
  approveHumanGate,
  completeWorkNode,
  computeLockOrder,
  computeTopologicalOrder,
  dispatchWorkNode,
  failWorkNode,
  pauseBeforeHumanApproval,
  retryFailedBranches,
  tightenWorkGraphToPlanOnly,
  unfreezeIndependentBranches,
} from '@/orchestration';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  persistControlEpochToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  type StoredIdempotencyRecord,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const PatchWorkItemBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('dispatch'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    executionId: z.string().min(6).max(128),
  }),
  z.object({
    action: z.literal('complete'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    deliverableDigest: z.string().optional(),
    sanitizedSummary: z.string().optional(),
  }),
  z.object({
    action: z.literal('fail'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('pause_human'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    reason: z.string().min(1).max(300).default('需要负责人人工确认'),
  }),
  z.object({
    action: z.literal('approve_human'),
    operationId: z.string().min(6).max(128).optional(),
    nodeId: z.string().min(3).max(64),
    mode: z.enum(['queue_for_execution', 'mark_completed']).optional(),
  }),
  z.object({
    action: z.literal('retry_failed'),
    operationId: z.string().min(6).max(128).optional(),
    targetNodeIds: z.array(z.string().min(3).max(64)).optional(),
  }),
  z.object({
    action: z.literal('unfreeze_independent'),
    operationId: z.string().min(6).max(128).optional(),
    blockedNodeId: z.string().min(3).max(64),
    blockedMode: z.enum([
      'pending_reconcile',
      'pending_remote_unknown',
      'manual_closed',
    ]),
  }),
  z.object({
    action: z.enum(['tighten', 'revoke']),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(1).max(300).default('user_stop_or_plan_only'),
  }),
]);

type PatchSuccessReceipt = Readonly<{
  status: 200;
  etagVersion: number;
  headers: Headers;
  json: string;
}>;

async function serializePatchSuccessReceipt(
  params: Omit<Parameters<typeof apiSuccessResponse>[0], 'status' | 'etagVersion'> & {
    etagVersion: number;
  },
): Promise<PatchSuccessReceipt> {
  const status = 200;
  const formatted = apiSuccessResponse({ ...params, status });
  return {
    status,
    etagVersion: params.etagVersion,
    headers: formatted.headers,
    json: await formatted.text(),
  };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);

  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: managed.graph.graphRev,
    meta: buildDefaultMeta({
      workRev: managed.graph.workRev,
      planRev: managed.graph.planRev,
      graphRev: managed.graph.graphRev,
      policyEpoch: managed.policyEpoch,
      controlEpoch: managed.controlEpoch,
      allowedActions: managed.tightenedPlanOnly
        ? ['view_work_item', 'create_handoff_r0']
        : ['dispatch_node', 'retry_failed', 'tighten_plan_only', 'create_handoff_r0'],
    }),
    data: {
      workItem: managed,
      topologicalOrder: computeTopologicalOrder(managed.graph),
      lockOrder: computeLockOrder(managed.graph.nodes),
    },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);

  if (!managed) {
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

  const parsed = PatchWorkItemBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid work-item patch payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for work-item mutations',
      operationId,
    );
  }

  const scope = `work-items:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    workItemId: id,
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

  // P1-7: Mandatory If-Match on ALL mutation requests
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${managed.graph.graphRev}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== managed.graph.graphRev) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${managed.graph.graphRev}"`,
      requestId,
      operationId,
    });
  }

  // P0-2: Lowest write-layer synchronous C01 revocation + heartbeat fail-closed fence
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
    let updated = managed;
    let extra: Record<string, unknown> = {};
    let eventType: 'work.changed' | 'node.changed' = 'node.changed';

    switch (parsed.data.action) {
      case 'dispatch':
        updated = dispatchWorkNode(
          managed,
          parsed.data.nodeId,
          parsed.data.executionId,
        );
        break;
      case 'complete':
        updated = completeWorkNode(managed, parsed.data.nodeId, {
          deliverableDigest: parsed.data.deliverableDigest,
          sanitizedSummary: parsed.data.sanitizedSummary,
        });
        break;
      case 'fail':
        updated = failWorkNode(managed, parsed.data.nodeId, parsed.data.reason);
        break;
      case 'pause_human':
        updated = pauseBeforeHumanApproval(
          managed,
          parsed.data.nodeId,
          parsed.data.reason,
        );
        eventType = 'work.changed';
        break;
      case 'approve_human':
        updated = approveHumanGate(
          managed,
          parsed.data.nodeId,
          actor.actorId,
          parsed.data.mode ?? 'queue_for_execution',
        );
        eventType = 'work.changed';
        break;
      case 'retry_failed': {
        const res = retryFailedBranches(managed, parsed.data.targetNodeIds);
        updated = res.managed;
        extra = {
          retriedNodeIds: res.retriedNodeIds,
          preservedCompletedNodeIds: res.preservedCompletedNodeIds,
          resetDependentNodeIds: res.resetDependentNodeIds,
        };
        eventType = 'work.changed';
        break;
      }
      case 'unfreeze_independent': {
        const res = unfreezeIndependentBranches(
          managed,
          parsed.data.blockedNodeId,
          parsed.data.blockedMode,
        );
        updated = res.managed;
        extra = {
          blockedNodeId: res.blockedNodeId,
          blockedStatus: res.blockedStatus,
          frozenDependentNodeIds: res.frozenDependentNodeIds,
          unfrozenIndependentNodeIds: res.unfrozenIndependentNodeIds,
          closureBlockedByPendingNode: res.closureBlockedByPendingNode,
        };
        eventType = 'work.changed';
        break;
      }
      case 'tighten':
      case 'revoke': {
        updated = tightenWorkGraphToPlanOnly(managed, parsed.data.reason);
        // Grok P1-3: Persist bumped control_epochs in PG18 BEFORE bumping in-memory controlEpoch!
        const nextEpoch =
          runtime.controlPlane.getControlEpoch(actor.tenantId, null) + 1;
        try {
          await persistControlEpochToPg(runtime, {
            tenantId: actor.tenantId,
            opportunityId: null,
            epochValue: nextEpoch,
            actorId: actor.actorId,
            reason: parsed.data.reason ?? `work_item_${parsed.data.action}:${id}`,
          });
        } catch (pgErr) {
          const mapped = mapCorePersistenceErrorToResponse(
            pgErr,
            requestId,
            operationId,
          );
          if (mapped) return mapped;
          throw pgErr;
        }
        runtime.controlPlane.bumpControlEpoch(actor.tenantId, null);
        runtime.conversations.supersedeHandoffsForWorkItem(
          actor.tenantId,
          id,
          updated.graph.workRev,
        );
        eventType = 'work.changed';
        break;
      }
    }

    runtime.saveWorkGraph(updated, eventType);

    const receipt = await serializePatchSuccessReceipt({
      requestId,
      operationId,
      etagVersion: updated.graph.graphRev,
      meta: buildDefaultMeta({
        workRev: updated.graph.workRev,
        planRev: updated.graph.planRev,
        graphRev: updated.graph.graphRev,
        policyEpoch: updated.policyEpoch,
        controlEpoch: updated.controlEpoch,
        allowedActions: updated.tightenedPlanOnly
          ? ['view_work_item']
          : ['dispatch_node', 'retry_failed', 'tighten_plan_only'],
      }),
      data: {
        workItem: updated,
        topologicalOrder: computeTopologicalOrder(updated.graph),
        lockOrder: computeLockOrder(updated.graph.nodes),
        ...extra,
      },
    });

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: receipt.status,
      body: JSON.parse(receipt.json) as StoredIdempotencyRecord['body'],
      etagVersion: receipt.etagVersion,
      createdAt: new Date().toISOString(),
    });

    return new NextResponse(receipt.json, {
      status: receipt.status,
      headers: receipt.headers,
    });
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
    if (err instanceof SingleActiveSlotError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: err.message,
        requestId,
        operationId,
      });
    }
    if (err instanceof WorkGraphError) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Failed to update work item',
      requestId,
      operationId,
    });
  }
}
