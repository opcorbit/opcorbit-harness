import { NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthorizationPurposeSchema } from '@contracts/authorization';
import { ThreeFieldReleasePayloadSchema } from '@contracts/releases';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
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
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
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
  expectedControlEpoch: z.number().int().positive(),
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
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

  const rawOpId =
    rawBody &&
    typeof rawBody === 'object' &&
    typeof (rawBody as { operationId?: unknown }).operationId === 'string'
      ? (rawBody as { operationId: string }).operationId
      : undefined;
  const headerOperationId = extractOperationId(request, rawOpId);
  const idempotencyKey = extractIdempotencyKey(request);

  // Validate mandatory HTTP precondition headers (`If-Match` -> 412, `Idempotency-Key` -> 400)
  // BEFORE body schema parsing, then strictly validate `expectedControlEpoch` (-> 422) BEFORE replay/write!
  const ifMatchHeader = request.headers.get('if-match');
  const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
  if (parsedIfMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      'If-Match header is required for release issuance',
      headerOperationId,
    );
  }
  if (parsedIfMatch.state !== 'valid') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'Invalid If-Match header format',
      requestId,
      operationId: headerOperationId,
    });
  }

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for release issuance',
      headerOperationId,
    );
  }

  const parsed = IssueReleaseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid release issuance payload',
      requestId,
      operationId: headerOperationId,
    });
  }

  const body = parsed.data;
  const operationId = extractOperationId(request, body.operationId);

  // Attempt 3 P0-A1: Strictly require `expectedControlEpoch` (zero legacy `controlEpoch` alias bypass!)
  // AND enforce live C01 epoch check BEFORE ANY in-memory OR PG replay!
  const expectedControlEpoch = body.expectedControlEpoch;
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

  const scope = `releases:post:${body.opportunityId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    fields: body.fields,
    checklist: body.checklist,
    reviewerActorId: body.reviewerActorId,
    expectedControlEpoch,
    requestSinglePersonSelfReview: body.requestSinglePersonSelfReview ?? false,
    stage1ConfirmationId: body.stage1Confirmation.confirmationId,
    stage2ConfirmationId: body.stage2Confirmation.confirmationId,
  });

  // P0-B: Atomically reserve idempotency in-flight BEFORE any mutation
  const reserved = runtime.reserveIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: parsedIfMatch.version,
  });
  if (reserved.kind === 'version_mismatch') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }
  if (reserved.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }
  if (reserved.kind === 'replay') {
    const replayData = reserved.record.body?.data as
      | { release?: { record?: { releaseId?: string } } }
      | undefined;
    const replayedReleaseId = replayData?.release?.record?.releaseId ?? null;
    const liveRelease = replayedReleaseId
      ? releaseStore.releases.get(replayedReleaseId)
      : undefined;
    if (
      liveRelease &&
      (liveRelease.record.status === 'invalidated' ||
        liveRelease.record.status === 'revoked')
    ) {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: `放行凭证 ${replayedReleaseId} 已失效或撤回，禁止重放旧放行回执`,
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    return NextResponse.json(reserved.record.body, {
      status: reserved.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        'x-request-id': requestId,
      },
    });
  }

  const releaseInFlight = () => {
    runtime.releaseIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
    });
  };

  const targetOpp = releaseStore.opportunities.get(body.opportunityId);
  if (
    targetOpp &&
    targetOpp.tenantId === actor.tenantId &&
    actor.allowedProjectIds.includes(targetOpp.projectId) &&
    parsedIfMatch.version !== targetOpp.evidenceVersion
  ) {
    releaseInFlight();
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${targetOpp.evidenceVersion}"`,
      requestId,
      operationId,
    });
  }

  const expectedEvidenceVersion = parsedIfMatch.version;

  // Commit-Before-Publish: stage release WITHOUT writing to live releaseStore until PG18 COMMIT!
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
    stageOnly: true,
  });

  if (!issued.ok) {
    releaseInFlight();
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
    receiptId:
      issued.release.serverReceiptId ??
      `rel_rcpt_${issued.release.record.releaseId}`,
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

  // Codex P0-01 + P0-02: Single atomic PG18 TX reserving command_idempotency FIRST
  // so concurrent cross-process requests with the same Idempotency-Key serialize cleanly!
  let pgReplayedRecord: { status: number; body: Record<string, unknown> } | null =
    null;
  try {
    await withCorePersistenceTransaction(runtime, async (tx) => {
      const pgRes = await tx.reserveIdempotencyInFlight({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: expectedEvidenceVersion,
      });
      if (pgRes.kind === 'replay') {
        const replayData = pgRes.record.body?.data as
          | { release?: { record?: { releaseId?: string } } }
          | undefined;
        const replayedReleaseId = replayData?.release?.record?.releaseId ?? null;
        await tx.assertApprovalReplayStillValid({
          tenantId: actor.tenantId,
          opportunityId: body.opportunityId,
          expectedControlEpoch,
          releaseId: replayedReleaseId,
        });
        pgReplayedRecord = {
          status: pgRes.record.status,
          body: pgRes.record.body,
        };
        return;
      }
      await tx.assertOpportunityEvidenceVersion(
        body.opportunityId,
        expectedEvidenceVersion,
      );
      await tx.upsertRelease(issued.release);
      await tx.insertApprovalReceipt(serverReceipt, {
        skipParentReleaseUpsert: true,
      });
      await tx.finalizeIdempotency(idemRec);
    });
  } catch (err) {
    releaseInFlight();
    const mapped = mapCorePersistenceErrorToResponse(err, requestId, operationId);
    if (mapped) return mapped;
    throw err;
  }

  if (pgReplayedRecord) {
    releaseInFlight();
    const replay = pgReplayedRecord as {
      status: number;
      body: Record<string, unknown>;
    };
    return NextResponse.json(replay.body, {
      status: replay.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        'x-request-id': requestId,
      },
    });
  }

  releaseStore.publishIssuedRelease(issued.release);
  runtime.recordIdempotency(idemRec);
  return response;
}
