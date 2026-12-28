import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  MediaKindSchema,
  P3_READ_ONLY_NOTICE,
  getAnnotationsP3Service,
} from '@/artifacts/annotations-p3';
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

const CreateAnnotationBodySchema = z.object({
  action: z.literal('create_annotation'),
  operationId: z.string().min(6).max(128).optional(),
  deliverableId: z.string().min(3).max(128),
  mediaKind: MediaKindSchema,
  anchorSelector: z.string().min(1).max(512),
  commentText: z.string().min(1).max(2000),
  contentOffset: z
    .object({
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().positive(),
    })
    .optional(),
  screenshotRegion: z
    .object({
      x: z.number().nonnegative(),
      y: z.number().nonnegative(),
      width: z.number().positive(),
      height: z.number().positive(),
      regionDigestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    })
    .optional(),
  attemptDirectMutation: z.boolean().optional(),
  executeInAppMutation: z.boolean().optional(),
});

const CreateMediaReviewBodySchema = z.object({
  action: z.literal('create_media_review'),
  operationId: z.string().min(6).max(128).optional(),
  deliverableId: z.string().min(3).max(128),
  usId: z.enum(['US-074', 'US-082']),
  mediaKind: MediaKindSchema,
  anchorSelector: z.string().min(1).max(512),
  questionOrFinding: z.string().min(1).max(2000),
  handbackInstructionForOriginalTool: z.string().min(1).max(2000),
  previousArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  revisionVerifiedStatus: z
    .enum(['question_logged', 'revision_observed_read_only', 'follow_up_needed'])
    .optional(),
  attemptDirectMutation: z.boolean().optional(),
  executeInAppMutation: z.boolean().optional(),
});

const ReviseDeliverableBodySchema = z.object({
  action: z.literal('revise_deliverable'),
  operationId: z.string().min(6).max(128).optional(),
  deliverableId: z.string().min(3).max(128),
  newVersion: z.number().int().min(2),
  newContentUtf8: z.string().min(1).max(100_000),
  updatedScreenshotRegions: z.record(z.string(), z.string()).optional(),
  originalToolRevisionRef: z.string().min(1).max(240),
});

const CheckApprovalGateBodySchema = z.object({
  action: z.literal('check_approval_gate'),
  operationId: z.string().min(6).max(128).optional(),
  deliverableId: z.string().min(3).max(128),
});

const PostAnnotationsBodySchema = z.discriminatedUnion('action', [
  CreateAnnotationBodySchema,
  CreateMediaReviewBodySchema,
  ReviseDeliverableBodySchema,
  CheckApprovalGateBodySchema,
]);

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const service = getAnnotationsP3Service();
  const { actor } = auth.context;
  const url = new URL(request.url);
  const deliverableId = url.searchParams.get('deliverableId') ?? undefined;

  const deliverables = service.listAuthorizedDeliverables(actor);
  const annotations = service.listAuthorizedAnnotations(actor, deliverableId);
  const mediaReviews = service.listAuthorizedMediaReviews(actor, deliverableId);
  const suites = service.listAuthorizedSuites(actor);
  const boardVersion = service.getBoardVersion();

  const lostAnchorCount = annotations.filter(
    (a) =>
      a.record.anchorStatus === 'anchor_lost_reselect_required' ||
      a.record.versionedResignRequired,
  ).length;

  return apiSuccessResponse({
    requestId,
    etagVersion: boardVersion,
    meta: buildDefaultMeta({
      workRev: boardVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'create_annotation',
        'create_media_review',
        'reselect_resign_anchor',
        'retrieve_deliverable_suite',
      ],
      blockingReasons:
        lostAnchorCount > 0
          ? ['ANCHOR_LOST_RESELECT_REQUIRED']
          : ['read_only_original_tool_mutates'],
    }),
    data: {
      readOnlyNotice: P3_READ_ONLY_NOTICE,
      boardVersion,
      deliverables,
      annotations,
      mediaReviews,
      suites,
      lostAnchorCount,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getAnnotationsP3Service();

  let rawBody: Record<string, unknown>;
  try {
    const parsedJson = (await request.json()) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Body must be an object');
    }
    rawBody = parsedJson as Record<string, unknown>;
  } catch {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid JSON request body',
      requestId,
    });
  }

  const operationId = extractOperationId(request, rawBody['operationId']);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for P3 annotation mutations',
      operationId,
    );
  }

  const scope = `annotations:post:${String(rawBody['action'] ?? 'unknown')}`;
  const paramsHash = computeCanonicalParamsHash(rawBody);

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

  // P1-7: Mandatory If-Match on ALL mutation requests
  const currentVersion = service.getBoardVersion();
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

  // P0-2: Synchronous out-of-loop C01 revocation fence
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

  // Direct file mutation guard before schema validation
  if (
    rawBody['attemptDirectMutation'] === true ||
    rawBody['executeInAppMutation'] === true ||
    rawBody['action'] === 'mutate_file_directly'
  ) {
    return apiErrorResponse({
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message:
        'READ_ONLY_REVIEW_ORIGINAL_TOOL_ONLY: 审阅与批注严格只读，任何文件修改须由原工具执行',
      requestId,
      operationId,
    });
  }

  const parsed = PostAnnotationsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid P3 annotation request payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  let status: 200 | 201 = 201;
  let responseData: Record<string, unknown>;
  let blockingReasons: string[] = ['read_only_original_tool_mutates'];

  if (body.action === 'create_annotation') {
    const res = service.createAnnotation({
      actor,
      deliverableId: body.deliverableId,
      mediaKind: body.mediaKind,
      anchorSelector: body.anchorSelector,
      commentText: body.commentText,
      contentOffset: body.contentOffset,
      screenshotRegion: body.screenshotRegion,
      attemptDirectMutation: body.attemptDirectMutation,
      executeInAppMutation: body.executeInAppMutation,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    responseData = {
      annotation: res.data,
      boardVersion: service.getBoardVersion(),
    };
  } else if (body.action === 'create_media_review') {
    const res = service.createReadOnlyMediaReview({
      actor,
      deliverableId: body.deliverableId,
      usId: body.usId,
      mediaKind: body.mediaKind,
      anchorSelector: body.anchorSelector,
      questionOrFinding: body.questionOrFinding,
      handbackInstructionForOriginalTool: body.handbackInstructionForOriginalTool,
      previousArtifactSha256: body.previousArtifactSha256,
      revisionVerifiedStatus: body.revisionVerifiedStatus,
      attemptDirectMutation: body.attemptDirectMutation,
      executeInAppMutation: body.executeInAppMutation,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    responseData = {
      mediaReview: res.data,
      boardVersion: service.getBoardVersion(),
    };
  } else if (body.action === 'revise_deliverable') {
    status = 200;
    const res = service.reviseDeliverableVersion({
      actor,
      deliverableId: body.deliverableId,
      newVersion: body.newVersion,
      newContentUtf8: body.newContentUtf8,
      updatedScreenshotRegions: body.updatedScreenshotRegions,
      originalToolRevisionRef: body.originalToolRevisionRef,
      requestId,
    });
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    if (res.data.approvalBlockedByLostAnchors) {
      blockingReasons = ['ANCHOR_LOST_RESELECT_REQUIRED'];
    }
    responseData = {
      revision: res.data,
      boardVersion: service.getBoardVersion(),
    };
  } else {
    status = 200;
    const res = service.checkDeliverableApprovalGate(
      actor,
      body.deliverableId,
      requestId,
    );
    if (!res.ok) {
      if (res.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: res.status,
        code: codeMap[res.status],
        message: `${res.code}: ${res.message}`,
        requestId,
        operationId,
      });
    }
    responseData = {
      approvalGate: res.data,
      boardVersion: service.getBoardVersion(),
    };
  }

  const nextVersion = service.getBoardVersion();
  const response = apiSuccessResponse({
    status,
    requestId,
    operationId,
    etagVersion: nextVersion,
    meta: buildDefaultMeta({
      workRev: nextVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['reselect_resign_anchor', 'retrieve_deliverable_suite'],
      blockingReasons,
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
}
