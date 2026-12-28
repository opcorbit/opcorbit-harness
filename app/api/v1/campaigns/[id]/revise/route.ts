import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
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
import {
  CampaignRecommendationsSchema,
  getCampaignPlanStore,
} from '@/domain/marketing/campaign-plan-g1';

export const dynamic = 'force-dynamic';

const ReviseCampaignBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    title: z.string().min(1).max(240).optional(),
    recommendations: CampaignRecommendationsSchema,
    revisionNote: z.string().min(1).max(500),
  })
  .passthrough();

/**
 * POST /api/v1/campaigns/:id/revise
 * Revises an independent 04 marketing campaign plan (`campaignVersion += 1`),
 * AUTOMATICALLY invalidating all linked 04 brand one-pagers (`requiresOnePagerReReview: true`,
 * `invalidatedOnePagerIds`) while strictly enforcing internal preview-only (0 external sends).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor, session } = auth.context;
  const store = getCampaignPlanStore();
  const lookup = store.lookupPlanConstantWork(actor, id, requestId);

  if (!lookup.foundAndAuthorized) {
    return uniformNotFoundResponse(requestId);
  }

  const currentPlan = lookup.value;

  let rawBody: Record<string, unknown>;
  try {
    const parsedJson = (await request.json()) as unknown;
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Body must be a JSON object');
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

  if (
    rawBody['externalSend'] === true ||
    rawBody['shareExternally'] === true ||
    rawBody['autoPublish'] === true
  ) {
    return NextResponse.json(
      {
        ok: false,
        status: 403,
        code: 'EXTERNAL_SEND_FORBIDDEN',
        message:
          '禁止外发（仅内部预览）：04 独立营销方案严禁对外发送或自动发布',
        requestId,
        operationId,
        clearClientCache: false,
        externalMessagesSent: 0,
      },
      {
        status: 403,
        headers: {
          'Cache-Control': 'no-store',
          'x-request-id': requestId,
        },
      },
    );
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required to revise a campaign plan',
      operationId,
    );
  }

  const parsed = ReviseCampaignBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid campaign revision payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const scope = `campaigns:${id}:revise:post`;
  const paramsHash = computeCanonicalParamsHash({
    planId: id,
    title: body.title ?? currentPlan.record.title,
    recommendations: body.recommendations,
    revisionNote: body.revisionNote,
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
      `If-Match header is required (expected "v${currentPlan.campaignVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentPlan.campaignVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match campaignVersion mismatch: expected "v${currentPlan.campaignVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      currentPlan.record.opportunityId,
      session?.controlEpoch,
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

  const {
    operationId: _op,
    title,
    recommendations,
    revisionNote,
    ...restExtras
  } = body;

  const result = store.reviseCampaignPlan({
    ...restExtras,
    actor,
    planId: id,
    ifMatchVersion: ifMatch.version,
    title,
    recommendations,
    revisionNote,
  });

  if (!result.ok) {
    if (result.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
      412: 'PRECONDITION_VERSION_MISMATCH',
      422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    } as const;
    return apiErrorResponse({
      status: result.status,
      code: codeMap[result.status],
      message: `${result.code}: ${result.message}`,
      requestId,
      operationId,
    });
  }

  const response = apiSuccessResponse({
    status: 200,
    requestId,
    operationId,
    etagVersion: result.newCampaignVersion,
    meta: buildDefaultMeta({
      workRev: result.plan.evidenceVersion,
      planRev: result.newCampaignVersion,
      policyEpoch: result.plan.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        result.plan.record.opportunityId,
      ),
      allowedActions: [
        'approve_campaign_plan_internal',
        'return_campaign_plan',
        're_review_linked_one_pagers',
      ],
      blockingReasons: result.requiresOnePagerReReview
        ? ['external_distribution_forbidden', 'requires_one_pager_re_review']
        : ['external_distribution_forbidden'],
    }),
    data: {
      campaign: result.plan,
      previousCampaignVersion: result.previousCampaignVersion,
      newCampaignVersion: result.newCampaignVersion,
      requiresOnePagerReReview: result.requiresOnePagerReReview,
      invalidatedOnePagerIds: result.invalidatedOnePagerIds,
      externalMessagesSent: 0,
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
    etagVersion: result.newCampaignVersion,
    createdAt: new Date().toISOString(),
  });

  return response;
}
