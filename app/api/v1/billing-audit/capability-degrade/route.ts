import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  BuildMultiToolInventoryInputSchema,
  CapabilityDegradeDomainError,
  EvaluateQuotaDegradeInputSchema,
  GrokSeparationInputSchema,
  ManualToolEvidenceBackfillSchema,
  executeManualDegradedAction,
  getCapabilityDegradeService,
  inspectManualDegradeView,
  previewOrApplyQuotaRecovery,
} from '@/delegation/common/capability-degrade';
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

const ClassifyGrokActionSchema = GrokSeparationInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('classify_grok'),
  operationId: z.string().min(6).max(128).optional(),
});

const RegisterInventoryActionSchema = BuildMultiToolInventoryInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('register_inventory'),
  operationId: z.string().min(6).max(128).optional(),
});

const BackfillEvidenceActionSchema = ManualToolEvidenceBackfillSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('backfill_tool_evidence'),
  operationId: z.string().min(6).max(128).optional(),
});

const EvaluateQuotaDegradeActionSchema = EvaluateQuotaDegradeInputSchema.omit({
  tenantId: true,
  actorId: true,
}).extend({
  action: z.literal('evaluate_quota_degrade'),
  operationId: z.string().min(6).max(128).optional(),
});

const ExecuteManualActionSchema = z.object({
  action: z.literal('execute_manual_action'),
  operationId: z.string().min(6).max(128).optional(),
  evaluationId: z.string().min(4).max(128),
  actionId: z.string().min(3).max(128),
  originalPermissionGranted: z.boolean(),
  attemptSilentPathSwitch: z.boolean().optional(),
});

const PreviewQuotaRecoveryActionSchema = z.object({
  action: z.literal('preview_quota_recovery'),
  operationId: z.string().min(6).max(128).optional(),
  evaluationId: z.string().min(4).max(128),
  proposedBucketLimitCents: z.number().int().positive().nullable(),
  proposedQuotaKnown: z.boolean(),
  authorizationChanges: z.array(z.string().min(1).max(240)).default([]),
  explicitRecoveryConfirmed: z.boolean().default(false),
});

const CapabilityDegradePostBodySchema = z.discriminatedUnion('action', [
  ClassifyGrokActionSchema,
  RegisterInventoryActionSchema,
  BackfillEvidenceActionSchema,
  EvaluateQuotaDegradeActionSchema,
  ExecuteManualActionSchema,
  PreviewQuotaRecoveryActionSchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getCapabilityDegradeService();
  const version = service.getTenantVersion(actor.tenantId);
  const url = new URL(request.url);
  const inspectEvaluationId = url.searchParams.get('inspectEvaluationId');

  let manualView = null;
  if (inspectEvaluationId) {
    const evalRecord = service.getQuotaEvaluationById(
      actor.tenantId,
      inspectEvaluationId,
    );
    if (!evalRecord) {
      return uniformNotFoundResponse(requestId);
    }
    manualView = inspectManualDegradeView(evalRecord, actor.actorId);
  } else {
    const latest = service.getLatestQuotaEvaluation(actor.tenantId);
    if (latest) {
      manualView = inspectManualDegradeView(latest, actor.actorId);
    }
  }

  // Strictly read-only: NEVER triggers retries, path switch, or connections!
  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'classify_grok',
        'register_inventory',
        'backfill_tool_evidence',
        'evaluate_quota_degrade',
        'preview_quota_recovery',
      ],
    }),
    data: {
      tenantId: actor.tenantId,
      version,
      grokRuns: service.listGrokRuns(actor.tenantId),
      inventory: service.getInventory(actor.tenantId),
      quotaEvaluations: service.listQuotaEvaluations(actor.tenantId),
      manualView,
      autoRetriesTriggered: 0,
      silentPathSwitchTriggered: false,
      connectionsActivatedCount: 0,
      delegationsInitiated: 0,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;
  const service = getCapabilityDegradeService();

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

  const parsed = CapabilityDegradePostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid capability-degrade request payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for capability-degrade mutations',
      operationId,
    );
  }

  const scope = `billing-audit-cap:${actor.tenantId}:${parsed.data.action}:post`;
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
    let nextVersion = currentVersion;
    let status: 200 | 201 = 201;

    switch (parsed.data.action) {
      case 'classify_grok': {
        const { action: _a, operationId: _op, ...rest } = parsed.data;
        const out = service.runGrokSeparation({
          ...rest,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
        });
        nextVersion = out.version;
        responseData = { action: 'classify_grok', grokSeparation: out.result };
        break;
      }
      case 'register_inventory': {
        const { action: _a, operationId: _op, ...rest } = parsed.data;
        const out = service.registerMultiToolInventory({
          ...rest,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
        });
        nextVersion = out.version;
        responseData = { action: 'register_inventory', inventory: out.result };
        break;
      }
      case 'backfill_tool_evidence': {
        const { action: _a, operationId: _op, ...rest } = parsed.data;
        const out = service.backfillToolEvidence({
          ...rest,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
        });
        nextVersion = out.version;
        status = 200;
        responseData = {
          action: 'backfill_tool_evidence',
          inventory: out.result,
        };
        break;
      }
      case 'evaluate_quota_degrade': {
        const { action: _a, operationId: _op, ...rest } = parsed.data;
        const out = service.evaluateQuotaDegrade({
          ...rest,
          tenantId: actor.tenantId,
          actorId: actor.actorId,
        });
        nextVersion = out.version;
        responseData = {
          action: 'evaluate_quota_degrade',
          quotaEvaluation: out.result,
        };
        break;
      }
      case 'execute_manual_action': {
        const evalRecord = service.getQuotaEvaluationById(
          actor.tenantId,
          parsed.data.evaluationId,
        );
        if (!evalRecord) {
          return uniformNotFoundResponse(requestId);
        }
        const execution = executeManualDegradedAction({
          evaluation: evalRecord,
          actionId: parsed.data.actionId,
          actorId: actor.actorId,
          originalPermissionGranted: parsed.data.originalPermissionGranted,
          attemptSilentPathSwitch: parsed.data.attemptSilentPathSwitch,
        });
        status = 200;
        responseData = {
          action: 'execute_manual_action',
          manualExecution: execution,
        };
        break;
      }
      case 'preview_quota_recovery': {
        const evalRecord = service.getQuotaEvaluationById(
          actor.tenantId,
          parsed.data.evaluationId,
        );
        if (!evalRecord) {
          return uniformNotFoundResponse(requestId);
        }
        const recovery = previewOrApplyQuotaRecovery(evalRecord, {
          proposedBucketLimitCents: parsed.data.proposedBucketLimitCents,
          proposedQuotaKnown: parsed.data.proposedQuotaKnown,
          authorizationChanges: parsed.data.authorizationChanges,
          explicitRecoveryConfirmed: parsed.data.explicitRecoveryConfirmed,
        });
        status = 200;
        responseData = {
          action: 'preview_quota_recovery',
          recoveryPreview: recovery,
        };
        break;
      }
    }

    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: [
          'classify_grok',
          'register_inventory',
          'backfill_tool_evidence',
          'evaluate_quota_degrade',
          'preview_quota_recovery',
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
      status,
      body: clonedBody,
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof CapabilityDegradeDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : err.httpStatus === 409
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
      message:
        err instanceof Error ? err.message : 'Capability degrade operation failed',
      requestId,
      operationId,
    });
  }
}
