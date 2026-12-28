import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  S2DispatchError,
  getS2DualSlotStore,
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

const PatchS2RunBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('insert_urgent'),
    operationId: z.string().min(6).max(128).optional(),
    task: z.object({
      nodeId: z.string().min(3).max(128),
      title: z.string().min(1).max(240),
      readOnly: z.boolean(),
      executionMode: z.string().min(1).max(64),
      sideEffectKind: z
        .enum(['none', 'db_write', 'external_write', 'file_mutation', 'message_send'])
        .optional(),
      estimatedCostCents: z.number().int().nonnegative().optional(),
    }),
  }),
  z.object({
    action: z.literal('downgrade_s1'),
    operationId: z.string().min(6).max(128).optional(),
    trigger: z.enum(['revocation', 'quota_breach', 'fault', 'manual_operator']),
    reason: z.string().min(3).max(240),
  }),
  z.object({
    action: z.literal('revoke_abort'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(3).max(240).default('control_plane_revocation_abort'),
  }),
]);

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { runId } = await context.params;
  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const run = store.getRun(runId);

  if (
    !run ||
    run.tenantId !== actor.tenantId ||
    !runtime.policy.canAccessProject(actor, run.projectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: run.version,
    meta: buildDefaultMeta({
      graphRev: store.getSchedulerRev(actor.tenantId),
      nodeRev: run.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: run.downgradedToS1
        ? ['view_s2_run']
        : ['view_s2_run', 'insert_urgent_task', 'downgrade_s1'],
    }),
    data: { run },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { runId } = await context.params;
  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const run = store.getRun(runId);

  if (
    !run ||
    run.tenantId !== actor.tenantId ||
    !runtime.policy.canAccessProject(actor, run.projectId)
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

  const parsed = PatchS2RunBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid S2 run mutation payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for S2 run mutations',
      operationId,
    );
  }

  const scope = `dispatch:s2:runs:${runId}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    runId,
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
      `If-Match header is required (expected "v${run.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== run.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${run.version}"`,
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
    let updated;
    if (parsed.data.action === 'insert_urgent') {
      updated = store.applyRunMutation(runId, {
        kind: 'insert_urgent',
        task: {
          nodeId: parsed.data.task.nodeId,
          title: parsed.data.task.title,
          readOnly: parsed.data.task.readOnly,
          executionMode: parsed.data.task.executionMode,
          sideEffectKind: parsed.data.task.sideEffectKind as S2SideEffectKind | undefined,
          priority: 'urgent',
          estimatedCostCents: parsed.data.task.estimatedCostCents,
        },
      });
    } else if (parsed.data.action === 'downgrade_s1') {
      updated = store.applyRunMutation(runId, {
        kind: 'downgrade_s1',
        trigger: parsed.data.trigger,
        reason: parsed.data.reason,
      });
    } else {
      updated = store.applyRunMutation(runId, {
        kind: 'revoke_abort',
        reason: parsed.data.reason,
      });
    }

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: updated.version,
      meta: buildDefaultMeta({
        graphRev: store.getSchedulerRev(actor.tenantId),
        nodeRev: updated.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: updated.downgradedToS1
          ? ['view_s2_run']
          : ['view_s2_run', 'insert_urgent_task', 'downgrade_s1'],
      }),
      data: { run: updated },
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
      etagVersion: updated.version,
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
      message: err instanceof Error ? err.message : 'S2 run mutation failed',
      requestId,
      operationId,
    });
  }
}
