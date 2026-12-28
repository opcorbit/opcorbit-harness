import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  OutcomesDomainError,
  getOutcomesP1Service,
} from '@/orchestration/outcomes-p1';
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

const PatchOutcomeBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('record_followup'),
    operationId: z.string().min(6).max(128).optional(),
    resultKind: z.enum(['completed', 'needs_evidence', 'deferred']),
    basisSummary: z.string().min(1).max(2000),
    evidenceRefs: z.array(z.string().min(1)).optional(),
    newReviewDueAt: z.string().nullable().optional(),
    currentOriginalLedgerDigestSha256: z.string().nullable().optional(),
    externalSend: z.boolean().optional(),
    mutateOriginalLedger: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('pause'),
    operationId: z.string().min(6).max(128).optional(),
    reviewerActorId: z.string().min(1).max(64),
    reviewDueAt: z.string().min(1),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal('terminate'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal('reopen'),
    operationId: z.string().min(6).max(128).optional(),
    evidenceValid: z.boolean(),
    verifiedSourceVersion: z.number().int().min(1),
    verifiedSourceDigestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    action: z.literal('freeze_contract'),
    operationId: z.string().min(6).max(128).optional(),
    contractDigestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({
    action: z.literal('submit_package_review'),
    operationId: z.string().min(6).max(128).optional(),
    packageId: z.string().min(2).max(128),
    reviewEvidenceDigestSha256: z.string().nullable(),
    reviewNotes: z.string().min(1).max(1000),
  }),
]);

function mapOutcomeErrorCode(err: OutcomesDomainError) {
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
  const service = getOutcomesP1Service();

  const outcome = service.getOutcome(actor.tenantId, id);
  if (outcome) {
    if (!runtime.policy.canAccessProject(actor, outcome.record.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    return apiSuccessResponse({
      requestId,
      etagVersion: outcome.version,
      meta: buildDefaultMeta({
        workRev: outcome.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['record_followup', 'pause', 'terminate', 'reopen'],
      }),
      data: { outcome },
    });
  }

  const split = service.getRequirementSplit(actor.tenantId, id);
  if (split) {
    if (!runtime.policy.canAccessProject(actor, split.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
    return apiSuccessResponse({
      requestId,
      etagVersion: split.version,
      meta: buildDefaultMeta({
        workRev: split.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['freeze_contract', 'submit_package_review'],
      }),
      data: { requirementSplit: split },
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
  const service = getOutcomesP1Service();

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

  const parsed = PatchOutcomeBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid outcomes patch payload',
      requestId,
    });
  }

  const data = parsed.data;
  const isSplitAction =
    data.action === 'freeze_contract' ||
    data.action === 'submit_package_review';

  const existingOutcome = !isSplitAction
    ? service.getOutcome(actor.tenantId, id)
    : null;
  const existingSplit = isSplitAction
    ? service.getRequirementSplit(actor.tenantId, id)
    : null;

  const resourceProjectId = isSplitAction
    ? existingSplit?.projectId
    : existingOutcome?.record.projectId;
  const currentVersion = isSplitAction
    ? existingSplit?.version
    : existingOutcome?.version;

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
      'Idempotency-Key header is required for outcomes mutations',
      operationId,
    );
  }

  const scope = `outcomes:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    id,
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

    if (data.action === 'record_followup') {
      const res = service.recordFollowUpResult({
        outcomeId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        resultKind: data.resultKind,
        basisSummary: data.basisSummary,
        evidenceRefs: data.evidenceRefs,
        newReviewDueAt: data.newReviewDueAt ?? null,
        currentOriginalLedgerDigestSha256:
          data.currentOriginalLedgerDigestSha256 ?? null,
        externalSend: data.externalSend,
        mutateOriginalLedger: data.mutateOriginalLedger,
      });
      responseData = { outcome: res.outcome, followUpEntry: res.entry };
      nextResourceVersion = res.outcome.version;
    } else if (data.action === 'pause') {
      const res = service.pauseOutcome({
        outcomeId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        reviewerActorId: data.reviewerActorId,
        reviewDueAt: data.reviewDueAt,
        reason: data.reason,
      });
      responseData = { outcome: res.outcome };
      nextResourceVersion = res.outcome.version;
    } else if (data.action === 'terminate') {
      const res = service.terminateOutcome({
        outcomeId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        reason: data.reason,
      });
      responseData = { outcome: res.outcome };
      nextResourceVersion = res.outcome.version;
    } else if (data.action === 'reopen') {
      const actorAuthorized =
        actor.active &&
        runtime.policy.canAccessProject(actor, resourceProjectId);
      const res = service.reopenOutcome({
        outcomeId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        actorAuthorized,
        evidenceValid: data.evidenceValid,
        verifiedSourceVersion: data.verifiedSourceVersion,
        verifiedSourceDigestSha256: data.verifiedSourceDigestSha256,
        reason: data.reason,
      });
      responseData = { outcome: res.outcome };
      nextResourceVersion = res.outcome.version;
    } else if (data.action === 'freeze_contract') {
      const res = service.freezeRequirementContract({
        splitId: id,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        contractDigestSha256: data.contractDigestSha256,
      });
      responseData = { requirementSplit: res.split };
      nextResourceVersion = res.split.version;
    } else {
      const res = service.submitPackageReturnReview({
        splitId: id,
        tenantId: actor.tenantId,
        packageId: data.packageId,
        reviewerActorId: actor.actorId,
        reviewEvidenceDigestSha256: data.reviewEvidenceDigestSha256,
        reviewNotes: data.reviewNotes,
      });
      responseData = {
        requirementSplit: res.split,
        reviewedPackage: res.reviewedPackage,
      };
      nextResourceVersion = res.split.version;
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
        allowedActions: isSplitAction
          ? ['freeze_contract', 'submit_package_review']
          : ['record_followup', 'pause', 'terminate', 'reopen'],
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
    if (err instanceof OutcomesDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code: mapOutcomeErrorCode(err),
        message: `${err.code}: ${err.message}`,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Outcomes patch failed',
      requestId,
      operationId,
    });
  }
}
