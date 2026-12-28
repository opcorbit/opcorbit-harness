import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  DualSlotS2Scheduler,
  S2DispatchError,
  S2_MAX_SUBGRAPH_NODES,
  executeThreePairParallelProof,
  getS2DualSlotStore,
  type S2SideEffectKind,
  type S2TaskInput,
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

const S2TaskBodySchema = z.object({
  nodeId: z.string().min(3).max(128),
  title: z.string().min(1).max(240),
  readOnly: z.boolean(),
  executionMode: z.string().min(1).max(64),
  sideEffectKind: z
    .enum(['none', 'db_write', 'external_write', 'file_mutation', 'message_send'])
    .optional(),
  priority: z.enum(['normal', 'urgent']).optional(),
  estimatedCostCents: z.number().int().nonnegative().optional(),
  workDurationMs: z.number().int().min(1).max(1000).optional(),
  injectFault: z.boolean().optional(),
});

const CreateS2RunBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  runId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  workGraphId: z.string().min(3).max(128),
  mode: z.enum(['three_pair_proof', 'custom_subgraph']).default('three_pair_proof'),
  taskDurationMs: z.number().int().min(10).max(500).optional(),
  requireThreePairOverlap: z.boolean().optional(),
  quotaPolicy: z
    .object({
      quotaCapCents: z.number().int().nonnegative(),
      alreadySpentCents: z.number().int().nonnegative().optional(),
    })
    .optional(),
  tasks: z.array(S2TaskBodySchema).optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const store = getS2DualSlotStore();
  const schedulerRev = store.getSchedulerRev(actor.tenantId);

  const runs = store.listRunsForTenant(actor.tenantId, (projectId) =>
    runtime.policy.canAccessProject(actor, projectId),
  );
  const checklistPlans = store.listPlansForTenant(actor.tenantId, (projectId) =>
    runtime.policy.canAccessProject(actor, projectId),
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: schedulerRev,
    meta: buildDefaultMeta({
      graphRev: schedulerRev,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'run_s2_dual_slot_readonly_byok',
        'partition_s2_checklist_122',
        'downgrade_s2_to_s1',
      ],
    }),
    data: {
      schedulerRev,
      maxConcurrentSlots: 2,
      maxSubGraphNodes: S2_MAX_SUBGRAPH_NODES,
      autoChainAllowed: false,
      runs,
      checklistPlans,
      authorizedRunCount: runs.length,
      authorizedPlanCount: checklistPlans.length,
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

  const parsed = CreateS2RunBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid S2 dual-slot run payload',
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
      'Idempotency-Key header is required for S2 dual-slot dispatch mutations',
      operationId,
    );
  }

  const scope = `dispatch:s2:runs:post:${actor.tenantId}:${projectId}`;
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

  // Lowest write-layer synchronous C01 revocation + heartbeat fail-closed fence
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
  const revocationHook = {
    expectedControlEpoch: auth.context.session?.controlEpoch ?? controlEpoch,
    assertNotRevoked: () =>
      runtime.assertMutationAllowedSync(
        actor.tenantId,
        null,
        auth.context.session?.controlEpoch,
      ),
  };

  try {
    let report;
    if (parsed.data.mode === 'three_pair_proof') {
      report = await executeThreePairParallelProof({
        runId: parsed.data.runId,
        tenantId: actor.tenantId,
        projectId,
        workGraphId: parsed.data.workGraphId,
        taskDurationMs: parsed.data.taskDurationMs ?? 30,
        policyEpoch,
        controlEpoch,
        revocation: revocationHook,
      });
    } else {
      const tasks: S2TaskInput[] = (parsed.data.tasks ?? []).map((t) => ({
        nodeId: t.nodeId,
        title: t.title,
        readOnly: t.readOnly,
        executionMode: t.executionMode,
        sideEffectKind: t.sideEffectKind as S2SideEffectKind | undefined,
        priority: t.priority,
        estimatedCostCents: t.estimatedCostCents,
        workDurationMs: t.workDurationMs,
        injectFault: t.injectFault,
      }));
      const scheduler = new DualSlotS2Scheduler();
      report = await scheduler.executeSubGraph({
        runId: parsed.data.runId,
        tenantId: actor.tenantId,
        projectId,
        workGraphId: parsed.data.workGraphId,
        policyEpoch,
        controlEpoch,
        quotaPolicy: parsed.data.quotaPolicy,
        revocation: revocationHook,
        requireThreePairOverlap: parsed.data.requireThreePairOverlap,
        defaultTaskDurationMs: parsed.data.taskDurationMs ?? 25,
        tasks,
      });
    }

    store.saveRun(report);
    const nextSchedulerRev = store.bumpSchedulerRev(actor.tenantId);

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: report.version,
      headers: {
        'X-S2-Scheduler-Rev': `v${nextSchedulerRev}`,
      },
      meta: buildDefaultMeta({
        graphRev: nextSchedulerRev,
        nodeRev: report.version,
        policyEpoch,
        controlEpoch,
        allowedActions: report.downgradedToS1
          ? ['view_s2_run']
          : ['view_s2_run', 'insert_urgent_task', 'downgrade_s1'],
      }),
      data: {
        run: report,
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
      etagVersion: report.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof S2DispatchError) {
      const apiCode =
        err.status === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.status === 404 ? 404 : err.status === 409 ? 409 : 422,
        code: apiCode,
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
      message: err instanceof Error ? err.message : 'S2 dual-slot execution failed',
      requestId,
      operationId,
    });
  }
}
