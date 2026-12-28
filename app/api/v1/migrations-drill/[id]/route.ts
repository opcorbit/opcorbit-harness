import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  MigrationDrillError,
  getMigrationDrillService,
} from '@/orchestration/migration-drill';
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

const PatchMigrationDrillBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('record_stop_proof'),
    operationId: z.string().min(6).max(128).optional(),
    oldTriggerStopped: z.boolean(),
    inFlightCleared: z.boolean(),
    stopWatermarkSeq: z.number().int().nonnegative(),
  }),
  z.object({
    action: z.literal('approve_takeover'),
    operationId: z.string().min(6).max(128).optional(),
    fromActorId: z.string().min(3).max(64),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal('process_event'),
    operationId: z.string().min(6).max(128).optional(),
    side: z.enum(['original_tool', 'new_workbench']),
    businessKey: z.string().min(1).max(128),
    expectedGenerationEpoch: z.number().int().min(1),
    workOutcome: z
      .enum([
        'independently_completed',
        'review_only',
        'returned_to_origin',
        'blocked',
      ])
      .optional(),
  }),
  z.object({
    action: z.literal('rollback_to_original'),
    operationId: z.string().min(6).max(128).optional(),
    returnToActorId: z.string().min(3).max(64),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal('simulate_restart_replay'),
    operationId: z.string().min(6).max(128).optional(),
    replayBusinessKeys: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    action: z.literal('resolve_takeover_disposition'),
    operationId: z.string().min(6).max(128).optional(),
    disposition: z.enum([
      'completed_in_workbench',
      'returned_to_original_tool',
    ]),
  }),
]);

function mapMigrationErrorCode(err: MigrationDrillError) {
  switch (err.httpStatus) {
    case 403:
      return 'FORBIDDEN_ACTION' as const;
    case 409:
      return 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
    case 412:
      return 'PRECONDITION_VERSION_MISMATCH' as const;
    case 404:
      return 'RESOURCE_NOT_FOUND' as const;
    default:
      return 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' as const;
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getMigrationDrillService();

  const drill = service.getDrill(actor.tenantId, id);
  if (drill) {
    if (!runtime.policy.canAccessProject(actor, drill.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    return apiSuccessResponse({
      requestId,
      etagVersion: drill.version,
      meta: buildDefaultMeta({
        workRev: drill.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: drill.readOnlySampleMode
          ? ['record_stop_proof', 'approve_takeover']
          : ['process_event', 'rollback_to_original', 'simulate_restart_replay'],
      }),
      data: { drill },
    });
  }

  const takeover = service.getTakeover(actor.tenantId, id);
  if (takeover) {
    if (!runtime.policy.canAccessProject(actor, takeover.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    return apiSuccessResponse({
      requestId,
      etagVersion: takeover.version,
      meta: buildDefaultMeta({
        workRev: takeover.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['resolve_takeover_disposition'],
      }),
      data: { takeover },
    });
  }

  return uniformNotFoundResponse(requestId);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getMigrationDrillService();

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

  const parsed = PatchMigrationDrillBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid migrations-drill patch payload',
      requestId,
    });
  }

  const data = parsed.data;
  const isTakeoverAction = data.action === 'resolve_takeover_disposition';

  const existingTakeover = isTakeoverAction
    ? service.getTakeover(actor.tenantId, id)
    : null;
  const existingDrill = !isTakeoverAction
    ? service.getDrill(actor.tenantId, id)
    : null;

  const resourceProjectId = isTakeoverAction
    ? existingTakeover?.projectId
    : existingDrill?.projectId;
  const currentVersion = isTakeoverAction
    ? existingTakeover?.version
    : existingDrill?.version;

  if (
    !resourceProjectId ||
    currentVersion === undefined ||
    !runtime.policy.canAccessProject(actor, resourceProjectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for migrations-drill mutations',
      operationId,
    );
  }

  const scope = `migrations-drill:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({ id, payload: data });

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
    let responseData: Record<string, unknown>;
    let nextResourceVersion: number;

    if (data.action === 'record_stop_proof') {
      const res = service.recordStopDispatchProof({
        drillId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        oldTriggerStopped: data.oldTriggerStopped,
        inFlightCleared: data.inFlightCleared,
        stopWatermarkSeq: data.stopWatermarkSeq,
      });
      responseData = { drill: res.drill };
      nextResourceVersion = res.drill.version;
    } else if (data.action === 'approve_takeover') {
      const res = service.approveTakeover({
        drillId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        fromActorId: data.fromActorId,
        reason: data.reason,
      });
      responseData = { drill: res.drill };
      nextResourceVersion = res.drill.version;
    } else if (data.action === 'process_event') {
      const res = service.processCategoryEvent({
        drillId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        side: data.side,
        businessKey: data.businessKey,
        expectedGenerationEpoch: data.expectedGenerationEpoch,
        workOutcome: data.workOutcome,
      });
      responseData = {
        drill: res.drill,
        businessKey: res.businessKey,
        processedNow: res.processedNow,
        deduped: res.deduped,
        totalExecutionCountForKey: res.totalExecutionCountForKey,
      };
      nextResourceVersion = res.drill.version;
    } else if (data.action === 'rollback_to_original') {
      const res = service.rollbackCategoryToOriginalTool({
        drillId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        returnToActorId: data.returnToActorId,
        reason: data.reason,
      });
      responseData = { drill: res.drill };
      nextResourceVersion = res.drill.version;
    } else if (data.action === 'simulate_restart_replay') {
      const res = service.simulateCrashRestartAndReplay({
        drillId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        replayBusinessKeys: data.replayBusinessKeys,
      });
      responseData = {
        drill: res.drill,
        replayedKeys: res.replayedKeys,
        pendingTodosPreservedCount: res.pendingTodosPreservedCount,
        droppedTodosCount: res.droppedTodosCount,
      };
      nextResourceVersion = res.drill.version;
    } else {
      const res = service.resolveTakeoverDisposition({
        takeoverId: id,
        tenantId: actor.tenantId,
        disposition: data.disposition,
      });
      responseData = { takeover: res.takeover };
      nextResourceVersion = res.takeover.version;
    }

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: nextResourceVersion,
      meta: buildDefaultMeta({
        workRev: nextResourceVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: isTakeoverAction
          ? ['resolve_takeover_disposition']
          : [
              'record_stop_proof',
              'approve_takeover',
              'process_event',
              'rollback_to_original',
              'simulate_restart_replay',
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
      status: 200,
      body: clonedBody,
      etagVersion: nextResourceVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof MigrationDrillError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code: mapMigrationErrorCode(err),
        message: `${err.code}: ${err.message}`,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        err instanceof Error ? err.message : 'Migration drill patch failed',
      requestId,
      operationId,
    });
  }
}
