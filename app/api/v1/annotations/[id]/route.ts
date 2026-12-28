import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { getAnnotationsP3Service } from '@/artifacts/annotations-p3';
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

const PatchAnnotationBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('reselect_resign'),
    operationId: z.string().min(6).max(128).optional(),
    newAnchorSelector: z.string().min(1).max(512),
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
    updatedCommentText: z.string().min(1).max(2000).optional(),
    expectedDeliverableVersion: z.number().int().min(1),
    resignConfirmed: z.boolean(),
  }),
  z.object({
    action: z.literal('append_followup_question'),
    operationId: z.string().min(6).max(128).optional(),
    questionText: z.string().min(1).max(2000),
    handbackInstructionForOriginalTool: z.string().min(1).max(2000),
    attemptDirectMutation: z.boolean().optional(),
  }),
]);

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
  const service = getAnnotationsP3Service();
  const lookup = service.getAnnotationConstantWork(actor, id, requestId);

  if (!lookup.ok) {
    if (lookup.status === 404) return uniformNotFoundResponse(requestId);
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: lookup.message,
      requestId,
    });
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: lookup.data.recordVersion,
    meta: buildDefaultMeta({
      workRev: lookup.data.recordVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions:
        lookup.data.record.anchorStatus === 'anchor_lost_reselect_required'
          ? ['reselect_resign', 'append_followup_question']
          : ['append_followup_question'],
      blockingReasons:
        lookup.data.record.anchorStatus === 'anchor_lost_reselect_required'
          ? ['ANCHOR_LOST_RESELECT_REQUIRED']
          : ['read_only_original_tool_mutates'],
    }),
    data: {
      annotation: lookup.data,
    },
  });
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
  const service = getAnnotationsP3Service();

  const existing = service.getAnnotationConstantWork(actor, id, requestId);
  if (!existing.ok) {
    if (existing.status === 404) return uniformNotFoundResponse(requestId);
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: existing.message,
      requestId,
    });
  }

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

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for annotation mutations',
      operationId,
    );
  }

  const scope = `annotations:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    annotationId: id,
    payload: rawBody,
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

  const expectedRev = existing.data.recordVersion;
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedRev}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedRev) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedRev}"`,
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

  const parsed = PatchAnnotationBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid annotation patch payload',
      requestId,
      operationId,
    });
  }

  const res =
    parsed.data.action === 'reselect_resign'
      ? service.reselectAndResignAnnotation({
          actor,
          annotationId: id,
          newAnchorSelector: parsed.data.newAnchorSelector,
          contentOffset: parsed.data.contentOffset,
          screenshotRegion: parsed.data.screenshotRegion,
          updatedCommentText: parsed.data.updatedCommentText,
          expectedDeliverableVersion: parsed.data.expectedDeliverableVersion,
          resignConfirmed: parsed.data.resignConfirmed,
          requestId,
        })
      : service.appendFollowUpQuestion({
          actor,
          annotationId: id,
          questionText: parsed.data.questionText,
          handbackInstructionForOriginalTool:
            parsed.data.handbackInstructionForOriginalTool,
          attemptDirectMutation: parsed.data.attemptDirectMutation,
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

  const response = apiSuccessResponse({
    status: 200,
    requestId,
    operationId,
    etagVersion: res.data.recordVersion,
    meta: buildDefaultMeta({
      workRev: res.data.recordVersion,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['append_followup_question'],
      blockingReasons: ['read_only_original_tool_mutates'],
    }),
    data: {
      annotation: res.data,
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
    status: 200,
    body: clonedBody,
    etagVersion: res.data.recordVersion,
    createdAt: new Date().toISOString(),
  });

  return response;
}
