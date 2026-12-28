import { NextResponse } from 'next/server';
import { z } from 'zod';
import { IsoTimestampSchema } from '@contracts/identity';
import {
  HOST_OFFLINE_UNAVAILABLE,
  getHostContinuityRegistry,
} from '@/dispatch/host-continuity-d1a';
import {
  MissedRunRecoveryError,
  MissedRunRecoveryInputSchema,
  getMissedRunRecoveryEngine,
  resolveDstSafeLocalWallClock,
} from '@/dispatch/missed-run-recovery-d4a';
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

const RecoverMissedRunActionSchema = MissedRunRecoveryInputSchema.omit({
  tenantId: true,
}).extend({
  action: z.literal('recover').default('recover'),
  operationId: z.string().min(6).max(128).optional(),
  continuityId: z.string().min(4).max(128).optional(),
});

const ChangeTimezoneActionSchema = z.object({
  action: z.literal('change_timezone'),
  operationId: z.string().min(6).max(128).optional(),
  jobId: z.string().min(3).max(128),
  newTimezone: z.string().min(3).max(64),
  effectiveFromUtc: IsoTimestampSchema.optional(),
});

const RecordClosedBatchActionSchema = z.object({
  action: z.literal('record_closed_batch'),
  operationId: z.string().min(6).max(128).optional(),
  jobId: z.string().min(3).max(128),
  batchKey: z.string().min(3).max(128),
  originalRunId: z.string().min(4).max(128),
  closedUnderTimezone: z.string().min(3).max(64),
  scheduledLocalWallClock: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  closedAt: IsoTimestampSchema.optional(),
  finalStatus: z.enum(['closed_executed', 'closed_skipped']),
});

const PostMissedRunBodySchema = z.union([
  ChangeTimezoneActionSchema,
  RecordClosedBatchActionSchema,
  RecoverMissedRunActionSchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getMissedRunRecoveryEngine();
  const url = new URL(request.url);
  const jobId = url.searchParams.get('jobId')?.trim() || undefined;
  const originalRunId =
    url.searchParams.get('originalRunId')?.trim() || undefined;
  const previewTimezone = url.searchParams.get('previewTimezone')?.trim();
  const previewWallClock = url.searchParams.get('previewWallClock')?.trim();

  let dstPreview = null;
  if (previewTimezone && previewWallClock) {
    try {
      dstPreview = resolveDstSafeLocalWallClock(
        previewWallClock,
        previewTimezone,
      );
    } catch (err) {
      if (err instanceof MissedRunRecoveryError) {
        return apiErrorResponse({
          status: 422,
          code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
          message: err.message,
          requestId,
        });
      }
      throw err;
    }
  }

  const checkpoints = engine.listCheckpoints(actor.tenantId, {
    jobId,
    originalRunId,
  });
  const closedBatches = engine.listClosedHistoricalBatches(
    actor.tenantId,
    jobId,
  );
  const timezonePolicy = jobId
    ? engine.getJobTimezonePolicy(actor.tenantId, jobId)
    : null;
  const tenantVersion = engine.getTenantVersion(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  return apiSuccessResponse({
    requestId,
    etagVersion: tenantVersion,
    meta: buildDefaultMeta({
      workRev: tenantVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch,
      allowedActions: ['recover_missed_run', 'change_timezone'],
    }),
    data: {
      checkpoints,
      closedBatches,
      timezonePolicy,
      dstPreview,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );
  if (session && session.controlEpoch < currentControlEpoch) {
    return apiErrorResponse({
      status: 409,
      code: 'CONTROL_EPOCH_STALE',
      message: 'Session control epoch is stale after revocation',
      requestId,
      clearClientCache: true,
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

  const parsed = PostMissedRunBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid missed-run recovery payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for missed-run recovery mutations',
      operationId,
    );
  }

  const scope = `host-continuity:missed-runs:${actor.tenantId}:post`;
  const paramsHash = computeCanonicalParamsHash({
    tenantId: actor.tenantId,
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

  const engine = getMissedRunRecoveryEngine();
  const currentVersion = engine.getTenantVersion(actor.tenantId);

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
    if (parsed.data.action === 'change_timezone') {
      const tzResult = engine.changeJobTimezone({
        tenantId: actor.tenantId,
        jobId: parsed.data.jobId,
        newTimezone: parsed.data.newTimezone,
        actorId: actor.actorId,
        effectiveFromUtc: parsed.data.effectiveFromUtc,
        expectedVersion: ifMatch.version,
      });

      const nextVersion = engine.getTenantVersion(actor.tenantId);
      const response = apiSuccessResponse({
        status: 200,
        requestId,
        operationId,
        etagVersion: nextVersion,
        meta: buildDefaultMeta({
          workRev: nextVersion,
          policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
          controlEpoch: currentControlEpoch,
          allowedActions: ['recover_missed_run', 'change_timezone'],
        }),
        data: tzResult,
      });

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
        etagVersion: nextVersion,
        createdAt: new Date().toISOString(),
      });
      return response;
    }

    if (parsed.data.action === 'record_closed_batch') {
      const batch = engine.recordClosedHistoricalBatch({
        tenantId: actor.tenantId,
        jobId: parsed.data.jobId,
        batchKey: parsed.data.batchKey,
        originalRunId: parsed.data.originalRunId,
        closedUnderTimezone: parsed.data.closedUnderTimezone,
        scheduledLocalWallClock: parsed.data.scheduledLocalWallClock,
        closedAt: parsed.data.closedAt ?? new Date().toISOString(),
        finalStatus: parsed.data.finalStatus,
      });

      const nextVersion = engine.getTenantVersion(actor.tenantId);
      const response = apiSuccessResponse({
        status: 201,
        requestId,
        operationId,
        etagVersion: nextVersion,
        meta: buildDefaultMeta({
          workRev: nextVersion,
          policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
          controlEpoch: currentControlEpoch,
          allowedActions: ['change_timezone', 'recover_missed_run'],
        }),
        data: { batch },
      });

      const cloned = (await response.clone().json()) as Record<string, unknown>;
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 201,
        body: cloned,
        etagVersion: nextVersion,
        createdAt: new Date().toISOString(),
      });
      return response;
    }

    // Default action: 'recover'
    const {
      action: _action,
      operationId: _opId,
      continuityId,
      ...recoveryInput
    } = parsed.data;

    let hostContinuity = undefined;
    if (continuityId) {
      const registry = getHostContinuityRegistry();
      const found = registry.getById(actor.tenantId, continuityId);
      if (!found) {
        return uniformNotFoundResponse(requestId);
      }
      hostContinuity = found;
    }

    const result = await engine.recoverMissedRun(
      {
        ...recoveryInput,
        tenantId: actor.tenantId,
      },
      {
        hostContinuity,
      },
    );

    const nextVersion = engine.getTenantVersion(actor.tenantId);
    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: currentControlEpoch,
        allowedActions: ['recover_missed_run', 'change_timezone'],
        blockingReasons:
          result.errorCode === HOST_OFFLINE_UNAVAILABLE
            ? [HOST_OFFLINE_UNAVAILABLE]
            : [],
      }),
      data: result,
    });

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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });
    return response;
  } catch (err) {
    if (err instanceof MissedRunRecoveryError) {
      const code =
        err.code === 'PRECONDITION_VERSION_MISMATCH'
          ? 'PRECONDITION_VERSION_MISMATCH'
          : err.code === 'REAUTHORIZATION_REQUIRED'
            ? 'CONFLICT_PARAMS_OR_INVALIDATED'
            : err.code === HOST_OFFLINE_UNAVAILABLE
              ? 'CHANNEL_UNAVAILABLE_NO_FALLBACK'
              : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus === 400 ? 422 : err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }
}
