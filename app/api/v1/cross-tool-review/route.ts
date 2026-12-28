import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema, Sha256HexSchema } from '@contracts/identity';
import { ClientSurfaceKindSchema } from '@contracts/specialized-w4';
import {
  ContinuityD2aG3Error,
  getContinuityD2aG3Engine,
} from '@/domain/conversations/continuity-d2a-g3';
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

const OriginChannelSchema = z.enum([
  'desktop_session',
  'cli_delegation',
  'mobile_continuity',
]);

const ContinuityModeSchema = z.enum([
  'verified_native_continuation',
  'manual_pointer_only',
  'temporary_delegation',
  'new_independent_task',
]);

const NativeContinuityProofSchema = z.object({
  nativeCapabilityAttestationId: z.string().min(6).max(128),
  verifiedPlatformAdapter: z.enum([
    'desktop_tauri_native',
    'mobile_ios_native',
  ]),
  originalThreadId: z.string().min(4).max(128),
  originalThreadDigestSha256: Sha256HexSchema,
  verifiedAt: z.iso.datetime(),
});

const CrossToolReviewPostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('record_provenance'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    sessionId: z.string().min(6).max(128),
    originChannel: OriginChannelSchema,
    clientSurface: ClientSurfaceKindSchema.optional(),
    sourceToolId: z.string().min(2).max(128),
    originalThreadId: z.string().min(4).max(128),
    nativeContinuityVerified: z.boolean().optional(),
    requestedContinuityMode: ContinuityModeSchema.optional(),
    isManualPointer: z.boolean().optional(),
    isTemporaryDelegation: z.boolean().optional(),
    targetVersionDigest: Sha256HexSchema.optional(),
    selectionContent: z.string().max(10000).optional(),
    handoffSummary: z.string().min(1).max(2000),
    openItems: z.array(z.string().min(1).max(400)).max(50).optional(),
    nativeProof: NativeContinuityProofSchema.nullable().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('verify_continuation'),
    operationId: z.string().min(6).max(128).optional(),
    provenanceId: z.string().min(4).max(128),
    targetSurface: ClientSurfaceKindSchema,
    requestedMode: ContinuityModeSchema,
    nativeProof: NativeContinuityProofSchema.nullable().optional(),
  }),
  z.object({
    action: z.literal('spawn_independent_task'),
    operationId: z.string().min(6).max(128).optional(),
    provenanceId: z.string().min(4).max(128),
    taskTitle: z.string().min(1).max(240),
    selectedOpenItems: z.array(z.string().min(1).max(400)).max(50).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('create_review_request'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    direction: z.enum(['tool_a_to_tool_b', 'tool_b_to_tool_a']).optional(),
    authorToolId: z.string().min(2).max(128),
    authorSurface: ClientSurfaceKindSchema,
    authorModelId: z.string().min(2).max(128),
    authorModelVisibility: z.enum(['disclosed', 'subscription_opaque']).optional(),
    authorEstimatedCostCents: z.number().int().nonnegative().optional(),
    reviewerToolId: z.string().min(2).max(128),
    reviewerSurface: ClientSurfaceKindSchema,
    reviewerModelId: z.string().min(2).max(128),
    reviewerModelVisibility: z.enum(['disclosed', 'subscription_opaque']).optional(),
    reviewerEstimatedCostCents: z.number().int().nonnegative().optional(),
    currency: z.enum(['CNY', 'USD']).optional(),
    sourceVersion: z.number().int().positive(),
    selectionExcerpt: z.string().min(1).max(20000),
    includeFullHistory: z.boolean().optional(),
    includeAuthorPrivateContext: z.boolean().optional(),
    includeOtherReviewConclusions: z.boolean().optional(),
    grantExecutionAuthorityToReviewer: z.boolean().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('submit_tool_review'),
    operationId: z.string().min(6).max(128).optional(),
    reviewPairId: z.string().min(4).max(128),
    toolId: z.string().min(2).max(128),
    clientSurface: ClientSurfaceKindSchema,
    modelId: z.string().min(2).max(128).optional(),
    modelVisibility: z.enum(['disclosed', 'subscription_opaque']).optional(),
    reviewVersion: z.number().int().positive(),
    reviewedDigestSha256: Sha256HexSchema.optional(),
    verdict: z.enum(['approved', 'changes_requested', 'blocked']),
    findings: z
      .array(
        z.object({
          findingId: z.string().min(3).max(128).optional(),
          severity: z.enum(['high', 'medium', 'low']),
          summary: z.string().min(1).max(1000),
          suggestedChange: z.string().min(1).max(1000),
        }),
      )
      .max(50)
      .optional(),
    estimatedCostCents: z.number().int().nonnegative().optional(),
    currency: z.enum(['CNY', 'USD']).optional(),
    requestExecutionAuthority: z.boolean().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('record_revision_disposition'),
    operationId: z.string().min(6).max(128).optional(),
    reviewPairId: z.string().min(4).max(128),
    newVersion: z.number().int().positive(),
    newSelectionExcerpt: z.string().min(1).max(20000),
    resolutions: z
      .array(
        z.object({
          findingId: z.string().min(3).max(128),
          disposition: z.enum([
            'accepted',
            'partially_accepted',
            'rejected_with_rationale',
            'deferred',
          ]),
          rationale: z.string().min(1).max(1000),
        }),
      )
      .max(50),
    now: z.iso.datetime().optional(),
  }),
]);

function mapContinuityError(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof ContinuityD2aG3Error) {
    if (err.httpStatus === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const code =
      err.httpStatus === 403
        ? 'FORBIDDEN_ACTION'
        : err.httpStatus === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : err.httpStatus === 412
            ? 'PRECONDITION_VERSION_MISMATCH'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';

    return apiErrorResponse({
      status: err.httpStatus,
      code,
      message: err.message.slice(0, 295),
      requestId,
      operationId,
      headers: {
        'x-opcorbit-domain-error': err.code,
      },
    });
  }
  return apiErrorResponse({
    status: 422,
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    message:
      err instanceof Error
        ? err.message.slice(0, 295)
        : 'Cross-tool review operation failed',
    requestId,
    operationId,
  });
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getContinuityD2aG3Engine();
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId')?.trim() || undefined;
  const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
  const originChannelParam =
    url.searchParams.get('originChannel')?.trim() || undefined;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const parsedOrigin = originChannelParam
    ? OriginChannelSchema.safeParse(originChannelParam)
    : null;
  if (parsedOrigin && !parsedOrigin.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid originChannel query parameter',
      requestId,
    });
  }

  const provenanceRecords = engine
    .listProvenance(actor.tenantId, {
      projectId,
      sessionId,
      originChannel: parsedOrigin?.success ? parsedOrigin.data : undefined,
    })
    .filter((rec) => runtime.policy.canAccessProject(actor, rec.projectId));

  const reviews = engine
    .listReviews(actor.tenantId, projectId)
    .filter((rec) => runtime.policy.canAccessProject(actor, rec.projectId));

  const independentTasks = engine
    .listIndependentTasks(actor.tenantId, projectId)
    .filter((task) => runtime.policy.canAccessProject(actor, task.projectId));

  const version = engine.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'record_provenance',
        'verify_continuation',
        'spawn_independent_task',
        'create_review_request',
        'submit_tool_review',
        'record_revision_disposition',
      ],
    }),
    data: {
      provenanceRecords,
      reviews,
      independentTasks,
      version,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const engine = getContinuityD2aG3Engine();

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

  const parsed = CrossToolReviewPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid cross-tool review payload',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for cross-tool review mutations',
      operationId,
    );
  }

  // Enforce project/resource authorization (G05 uniform 404)
  if (
    data.action === 'record_provenance' ||
    data.action === 'create_review_request'
  ) {
    if (!runtime.policy.canAccessProject(actor, data.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  } else if (
    data.action === 'verify_continuation' ||
    data.action === 'spawn_independent_task'
  ) {
    const existingProv = engine.getProvenance(actor.tenantId, data.provenanceId);
    if (
      !existingProv ||
      !runtime.policy.canAccessProject(actor, existingProv.projectId)
    ) {
      return uniformNotFoundResponse(requestId);
    }
  } else {
    const existingReview = engine.getReview(actor.tenantId, data.reviewPairId);
    if (
      !existingReview ||
      !runtime.policy.canAccessProject(actor, existingReview.projectId)
    ) {
      return uniformNotFoundResponse(requestId);
    }
  }

  const scope = `cross-tool-review:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash(data);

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
    let status: 200 | 201 = 200;
    let nextVersion = currentVersion;
    let payloadData: Record<string, unknown>;

    switch (data.action) {
      case 'record_provenance': {
        status = 201;
        const created = engine.recordSessionProvenance({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          sessionId: data.sessionId,
          originChannel: data.originChannel,
          clientSurface: data.clientSurface,
          sourceToolId: data.sourceToolId,
          originalThreadId: data.originalThreadId,
          nativeContinuityVerified: data.nativeContinuityVerified,
          requestedContinuityMode: data.requestedContinuityMode,
          isManualPointer: data.isManualPointer,
          isTemporaryDelegation: data.isTemporaryDelegation,
          targetVersionDigest: data.targetVersionDigest,
          selectionContent: data.selectionContent,
          handoffSummary: data.handoffSummary,
          openItems: data.openItems,
          nativeProof: data.nativeProof,
          now: data.now,
        });
        nextVersion = created.version;
        payloadData = { provenance: created.record };
        break;
      }
      case 'verify_continuation': {
        const result = engine.verifyContinuationAttempt({
          tenantId: actor.tenantId,
          provenanceId: data.provenanceId,
          targetSurface: data.targetSurface,
          requestedMode: data.requestedMode,
          nativeProof: data.nativeProof,
        });
        payloadData = { continuation: result };
        break;
      }
      case 'spawn_independent_task': {
        status = 201;
        const spawned = engine.spawnIndependentTaskFromProvenance({
          tenantId: actor.tenantId,
          provenanceId: data.provenanceId,
          actorId: actor.actorId,
          taskTitle: data.taskTitle,
          selectedOpenItems: data.selectedOpenItems,
          now: data.now,
        });
        nextVersion = spawned.version;
        payloadData = { independentTask: spawned.task };
        break;
      }
      case 'create_review_request': {
        status = 201;
        const created = engine.createCrossToolReview({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          direction: data.direction,
          authorToolId: data.authorToolId,
          authorSurface: data.authorSurface,
          authorModelId: data.authorModelId,
          authorModelVisibility: data.authorModelVisibility,
          authorEstimatedCostCents: data.authorEstimatedCostCents,
          reviewerToolId: data.reviewerToolId,
          reviewerSurface: data.reviewerSurface,
          reviewerModelId: data.reviewerModelId,
          reviewerModelVisibility: data.reviewerModelVisibility,
          reviewerEstimatedCostCents: data.reviewerEstimatedCostCents,
          currency: data.currency,
          sourceVersion: data.sourceVersion,
          selectionExcerpt: data.selectionExcerpt,
          includeFullHistory: data.includeFullHistory,
          includeAuthorPrivateContext: data.includeAuthorPrivateContext,
          includeOtherReviewConclusions: data.includeOtherReviewConclusions,
          grantExecutionAuthorityToReviewer:
            data.grantExecutionAuthorityToReviewer,
          now: data.now,
        });
        nextVersion = created.version;
        payloadData = { review: created.review };
        break;
      }
      case 'submit_tool_review': {
        const submitted = engine.submitCrossToolReview({
          tenantId: actor.tenantId,
          reviewPairId: data.reviewPairId,
          actorId: actor.actorId,
          toolId: data.toolId,
          clientSurface: data.clientSurface,
          modelId: data.modelId,
          modelVisibility: data.modelVisibility,
          reviewVersion: data.reviewVersion,
          reviewedDigestSha256: data.reviewedDigestSha256,
          verdict: data.verdict,
          findings: data.findings,
          estimatedCostCents: data.estimatedCostCents,
          currency: data.currency,
          requestExecutionAuthority: data.requestExecutionAuthority,
          now: data.now,
        });
        nextVersion = submitted.version;
        payloadData = { review: submitted.review };
        break;
      }
      case 'record_revision_disposition': {
        const revised = engine.recordRevisionDisposition({
          tenantId: actor.tenantId,
          reviewPairId: data.reviewPairId,
          actorId: actor.actorId,
          newVersion: data.newVersion,
          newSelectionExcerpt: data.newSelectionExcerpt,
          resolutions: data.resolutions,
          now: data.now,
        });
        nextVersion = revised.version;
        payloadData = { review: revised.review };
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
          'record_provenance',
          'verify_continuation',
          'spawn_independent_task',
          'create_review_request',
          'submit_tool_review',
          'record_revision_disposition',
        ],
      }),
      data: payloadData,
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
    return mapContinuityError(err, requestId, operationId);
  }
}
