import { NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthorizationPurposeSchema } from '@contracts/authorization';
import { ThreeFieldReleasePayloadSchema } from '@contracts/releases';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  CorePersistenceUnavailableError,
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  parseIfMatchVersion,
  persistApprovalReceiptToPg,
  persistIdempotencyToPg,
  persistReleaseToPg,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';
import { getReleaseStore } from '@/domain/releases';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const ConfirmationStepSchema = z.object({
  confirmationId: z.string().min(3).max(128),
  actorId: z.string().min(3).max(64),
  stage: z.union([z.literal(1), z.literal(2)]),
  actionSummary: z.string().min(1).max(300),
  confirmedAt: z.iso.datetime(),
});

const IssueReleaseBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64),
  opportunityId: z.string().min(3).max(64),
  issuer: z.string().optional(),
  fields: ThreeFieldReleasePayloadSchema,
  checklist: z.object({
    serviceNameApproved: z.boolean(),
    requiredInputsApproved: z.boolean(),
    deliverableScopeApproved: z.boolean(),
    expiresAtReviewed: z.boolean(),
  }),
  purpose: AuthorizationPurposeSchema.optional(),
  expectedEvidenceVersion: z.number().int().positive().optional(),
  expectedPolicyEpoch: z.number().int().positive().optional(),
  policyEpoch: z.number().int().positive().optional(),
  expectedControlEpoch: z.number().int().positive().optional(),
  controlEpoch: z.number().int().positive().optional(),
  reviewerActorId: z.string().min(3).max(64),
  smeSinglePersonModeEnabled: z.boolean().optional(),
  requestSinglePersonSelfReview: z.boolean().optional(),
  singlePersonModeOptInAt: z.iso.datetime().nullable().optional(),
  stage1Confirmation: ConfirmationStepSchema,
  stage2Confirmation: ConfirmationStepSchema,
  ttlHours: z.number().int().positive().max(720).optional(),
  visibleToOperator: z.boolean().optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  await ensureCoreStateHydratedFromPg(runtime);
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  // Ensure all 3 stores are cross-wired
  getDeliverableStore();
  const releaseStore = getReleaseStore();
  const { actor } = auth.context;
  const items = releaseStore.listAuthorizedReleases(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['issue_release_03_to_04', 'revoke_release'],
    }),
    data: {
      releases: items,
      authorizedVisibleCount: items.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  await ensureCoreStateHydratedFromPg(runtime);
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  getDeliverableStore();
  const releaseStore = getReleaseStore();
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

  const parsed = IssueReleaseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid release issuance payload',
      requestId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  const scope = `releases:post:${body.opportunityId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    fields: body.fields,
    checklist: body.checklist,
    reviewerActorId: body.reviewerActorId,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview ?? false,
    stage1ConfirmationId: body.stage1Confirmation.confirmationId,
    stage2ConfirmationId: body.stage2Confirmation.confirmationId,
  });

  if (idempotencyKey) {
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
        },
      });
    }
  }

  // P1-7: Unconditional mandatory If-Match (412)
  const ifMatchHeader = request.headers.get('if-match');
  const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
  if (parsedIfMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      'If-Match header is required for release issuance',
      operationId,
    );
  }
  if (parsedIfMatch.state !== 'valid') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'Invalid If-Match header format',
      requestId,
      operationId,
    });
  }

  // Check opportunity evidenceVersion freshness BEFORE Idempotency-Key check
  // so stale If-Match always returns 412 cleanly.
  const targetOpp = releaseStore.opportunities.get(body.opportunityId);
  if (
    targetOpp &&
    targetOpp.tenantId === actor.tenantId &&
    actor.allowedProjectIds.includes(targetOpp.projectId) &&
    parsedIfMatch.version !== targetOpp.evidenceVersion
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${targetOpp.evidenceVersion}"`,
      requestId,
      operationId,
    });
  }

  // P1-7: Unconditional mandatory Idempotency-Key (400; zero synthetic-op-fallback fallback)
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for release issuance',
      operationId,
    );
  }

  // C01 fail-closed revocation check before issuing release
  const expectedControlEpoch = body.expectedControlEpoch ?? body.controlEpoch;
  const currentControlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    body.opportunityId,
  );
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      expectedControlEpoch,
    );
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      body.opportunityId,
      expectedControlEpoch,
    );
  } catch (err) {
    if (err instanceof ControlRevocationError) {
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: err.message,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    throw err;
  }

  const expectedEvidenceVersion = parsedIfMatch.version;

  const issued = releaseStore.issueDigestBoundRelease({
    actor,
    tenantId: actor.tenantId,
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    issuer: body.issuer,
    fields: body.fields,
    checklist: body.checklist,
    purpose: body.purpose,
    expectedEvidenceVersion,
    reviewerActorId: body.reviewerActorId,
    smeSinglePersonModeEnabled: body.smeSinglePersonModeEnabled,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview,
    singlePersonModeOptInAt: body.singlePersonModeOptInAt,
    stage1Confirmation: body.stage1Confirmation,
    stage2Confirmation: body.stage2Confirmation,
    ttlHours: body.ttlHours,
    visibleToOperator: body.visibleToOperator,
    controlEpoch: currentControlEpoch,
  });

  if (!issued.ok) {
    if (issued.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
      412: 'PRECONDITION_VERSION_MISMATCH',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: issued.status,
      code: codeMap[issued.status],
      message: `${issued.code}: ${issued.message}`,
      requestId,
      operationId,
    });
  }

  const serverReceipt = {
    receiptId: issued.release.serverReceiptId ?? `rel_rcpt_${issued.release.record.releaseId}`,
    tenantId: issued.release.record.tenantId,
    projectId: issued.release.record.projectId,
    opportunityId: issued.release.record.opportunityId,
    resourceType: 'release' as const,
    resourceId: issued.release.record.releaseId,
    releaseId: issued.release.record.releaseId,
    version: issued.release.version,
    expectedRenderedSha256: issued.release.record.threeFieldValueDigest,
    approverActorId: issued.release.record.approverId,
    reviewerActorId: issued.release.record.smeSeparationOfDuties.reviewerActorId,
    sodMode: issued.release.sodMode,
    selfReviewMarker: issued.release.sodAuditTrail.selfReviewMarker,
    policyEpoch: issued.release.record.policyEpoch,
    controlEpoch: currentControlEpoch,
    operationId,
    idempotencyKey,
    recordedAt: issued.release.record.issuedAt,
  };

  try {
    await persistReleaseToPg(runtime, issued.release);
    await persistApprovalReceiptToPg(runtime, serverReceipt);
  } catch (err) {
    if (err instanceof CorePersistenceUnavailableError) {
      return apiErrorResponse({
        status: 503,
        code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
        message: err.message,
        requestId,
        operationId,
      });
    }
    throw err;
  }

  const response = apiSuccessResponse({
    status: 201,
    requestId,
    operationId,
    etagVersion: issued.release.version,
    meta: buildDefaultMeta({
      workRev: issued.release.record.evidenceVersion,
      policyEpoch: issued.release.record.policyEpoch,
      controlEpoch: currentControlEpoch,
      allowedActions: ['generate_brand_onepager_04', 'revoke_release'],
    }),
    data: {
      release: issued.release,
      approvalSigned: true,
      serverReceipt,
    },
  });

  const clonedBody = (await response.clone().json()) as Record<string, unknown>;
  const idemRec = {
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: expectedEvidenceVersion,
    outcomeStatus: 'completed' as const,
    status: 201,
    body: clonedBody,
    etagVersion: issued.release.version,
    createdAt: issued.release.record.issuedAt,
  };
  runtime.recordIdempotency(idemRec);
  await persistIdempotencyToPg(runtime, idemRec);

  return response;
}
