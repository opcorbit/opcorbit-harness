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

const TakeoverPausedTaskBodySchema = z.object({
  action: z.literal('takeover_paused_task'),
  operationId: z.string().min(6).max(128).optional(),
  takeoverId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  sourceTool: z.enum(['orca', 'external_tool']).default('orca'),
  sourceTaskKey: z.string().min(2).max(128),
  taskTitle: z.string().min(1).max(240),
  externalToolState: z.enum(['running', 'paused_confirmed_stopped', 'stopped']),
  inFlightWorkCount: z.number().int().nonnegative(),
  fromActorId: z.string().min(3).max(64),
  toActorId: z.string().min(3).max(64).optional(),
  oldToolHandoffPoint: z.string().min(1).max(500),
  conclusions: z.array(
    z.object({
      conclusionId: z.string().min(2).max(64),
      text: z.string().min(1).max(1000),
      epistemicStatus: z.enum(['relayed_unverified', 'verified_with_evidence']),
      evidenceRef: z.string().nullable(),
    }),
  ),
  newSideAuthorizationGranted: z.boolean(),
  authorizedScopeTask: z.string().min(1).max(500),
});

const AssessReadinessBodySchema = z.object({
  action: z.literal('assess_readiness'),
  operationId: z.string().min(6).max(128).optional(),
  assessmentId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  minIndependentRateForMigration: z.number().min(0).max(1).optional(),
  samples: z
    .array(
      z.object({
        sampleId: z.string().min(2).max(64),
        workCategory: z.string().min(1).max(120),
        title: z.string().min(1).max(240),
        outcome: z.enum([
          'independently_completed',
          'review_only',
          'returned_to_origin',
          'blocked',
        ]),
        independentlySignedOff: z.boolean(),
        returnStep: z.string().nullable(),
        blockingReason: z.string().nullable(),
        manualMinutesSpent: z.number().nonnegative(),
        inFlightOnOrigin: z.boolean(),
      }),
    )
    .min(1),
});

const CreateMigrationDrillBodySchema = z.object({
  action: z.literal('create_migration_drill'),
  operationId: z.string().min(6).max(128).optional(),
  drillId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  workCategory: z.string().min(1).max(120),
  sourceTool: z.string().min(1).max(120),
  syntheticOnly: z.boolean(),
  oldClientStillRunning: z.boolean(),
  inFlightCleared: z.boolean(),
  initialStopWatermarkSeq: z.number().int().nonnegative().optional(),
  initialPendingTodos: z
    .array(
      z.object({
        todoId: z.string().min(2).max(64),
        businessKey: z.string().min(1).max(128),
        title: z.string().min(1).max(240),
      }),
    )
    .optional(),
});

const PostMigrationDrillBodySchema = z.discriminatedUnion('action', [
  TakeoverPausedTaskBodySchema,
  AssessReadinessBodySchema,
  CreateMigrationDrillBodySchema,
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

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getMigrationDrillService();
  const version = service.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'takeover_paused_task',
        'assess_readiness',
        'create_migration_drill',
      ],
    }),
    data: {
      takeovers: service.listTakeovers(actor.tenantId, actor.allowedProjectIds),
      readinessAssessments: service.listReadinessAssessments(
        actor.tenantId,
        actor.allowedProjectIds,
      ),
      drills: service.listDrills(actor.tenantId, actor.allowedProjectIds),
      syntheticDrillOnly: true,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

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

  const parsed = PostMigrationDrillBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid migrations-drill request payload',
      requestId,
    });
  }

  const data = parsed.data;
  const projectId = data.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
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

  const scope = `migrations-drill:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash({
    projectId,
    payload: data,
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
    let nextVersion: number;

    if (data.action === 'takeover_paused_task') {
      const res = service.takeoverPausedTask({
        takeoverId: data.takeoverId,
        tenantId: actor.tenantId,
        projectId,
        sourceTool: data.sourceTool,
        sourceTaskKey: data.sourceTaskKey,
        taskTitle: data.taskTitle,
        externalToolState: data.externalToolState,
        inFlightWorkCount: data.inFlightWorkCount,
        fromActorId: data.fromActorId,
        toActorId: data.toActorId ?? actor.actorId,
        oldToolHandoffPoint: data.oldToolHandoffPoint,
        conclusions: data.conclusions,
        newSideAuthorizationGranted: data.newSideAuthorizationGranted,
        authorizedScopeTask: data.authorizedScopeTask,
      });
      responseData = { takeover: res.takeover };
      nextVersion = res.tenantVersion;
    } else if (data.action === 'assess_readiness') {
      const res = service.assessCategoryMigrationReadiness({
        assessmentId: data.assessmentId,
        tenantId: actor.tenantId,
        projectId,
        actorId: actor.actorId,
        minIndependentRateForMigration: data.minIndependentRateForMigration,
        samples: data.samples,
      });
      responseData = { assessment: res.assessment };
      nextVersion = res.tenantVersion;
    } else {
      const res = service.createCategoryMigrationDrill({
        drillId: data.drillId,
        tenantId: actor.tenantId,
        projectId,
        workCategory: data.workCategory,
        sourceTool: data.sourceTool,
        actorId: actor.actorId,
        syntheticOnly: data.syntheticOnly,
        oldClientStillRunning: data.oldClientStillRunning,
        inFlightCleared: data.inFlightCleared,
        initialStopWatermarkSeq: data.initialStopWatermarkSeq,
        initialPendingTodos: data.initialPendingTodos,
      });
      responseData = { drill: res.drill };
      nextVersion = res.tenantVersion;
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
          'record_stop_proof',
          'approve_takeover',
          'process_event',
          'rollback_to_original',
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
        err instanceof Error ? err.message : 'Migration drill operation failed',
      requestId,
      operationId,
    });
  }
}
