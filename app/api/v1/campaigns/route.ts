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
import { ThreeFieldReleasePayloadSchema } from '@contracts/releases';
import {
  CampaignRecommendationsSchema,
  getCampaignPlanStore,
} from '@/domain/marketing/campaign-plan-g1';

export const dynamic = 'force-dynamic';

const CreateCampaignPlanBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    projectId: z.string().min(3).max(64),
    opportunityId: z.string().min(3).max(64),
    releaseId: z.string().min(4).max(128),
    threeFieldValueDigest: z.string().regex(/^[a-f0-9]{64}$/),
    approvedFields: ThreeFieldReleasePayloadSchema,
    evidenceVersion: z.number().int().positive(),
    policyEpoch: z.number().int().positive(),
    title: z.string().min(1).max(240),
    recommendations: CampaignRecommendationsSchema,
    linkedOnePagerDraftIds: z.array(z.string().min(3).max(128)).optional(),
    visibleToOperator: z.boolean().optional(),
  })
  .passthrough();

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const store = getCampaignPlanStore();
  const { actor } = auth.context;
  const plans = store.listAuthorizedPlans(actor);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['create_campaign_plan_04', 'preview_campaign_plan'],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      campaigns: plans,
      authorizedVisibleCount: plans.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor, session } = auth.context;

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

  // Hard external-send guard before anything else
  if (
    rawBody['externalSend'] === true ||
    rawBody['shareExternally'] === true ||
    rawBody['autoPublish'] === true ||
    rawBody['publishExternally'] === true ||
    rawBody['dispatchToCustomer'] === true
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

  // P1-7: Mandatory Idempotency-Key on ALL mutation requests
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required to create a campaign plan',
      operationId,
    );
  }

  const parsed = CreateCampaignPlanBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid campaign plan create payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const scope = `campaigns:post:${body.opportunityId}:${body.releaseId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId: body.projectId,
    opportunityId: body.opportunityId,
    releaseId: body.releaseId,
    threeFieldValueDigest: body.threeFieldValueDigest,
    approvedFields: body.approvedFields,
    evidenceVersion: body.evidenceVersion,
    policyEpoch: body.policyEpoch,
    title: body.title,
    recommendations: body.recommendations,
    linkedOnePagerDraftIds: body.linkedOnePagerDraftIds ?? [],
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

  // P1-7: Mandatory If-Match matching the backing release's evidenceVersion
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${body.evidenceVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== body.evidenceVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${body.evidenceVersion}"`,
      requestId,
      operationId,
    });
  }

  // P0-2: Lowest write-layer synchronous C01 revocation + heartbeat fail-closed fence
  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      body.opportunityId,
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

  const store = getCampaignPlanStore();
  const { operationId: _opId, ...createInput } = body;
  const result = store.createCampaignPlan({
    ...createInput,
    actor,
    tenantId: actor.tenantId,
  });

  if (!result.ok) {
    if (result.status === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const codeMap = {
      403: 'FORBIDDEN_ACTION',
      409: 'CONFLICT_PARAMS_OR_INVALIDATED',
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
    status: 201,
    requestId,
    operationId,
    etagVersion: result.plan.campaignVersion,
    meta: buildDefaultMeta({
      workRev: result.plan.evidenceVersion,
      planRev: result.plan.campaignVersion,
      policyEpoch: result.plan.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        result.plan.record.opportunityId,
      ),
      allowedActions: [
        'revise_campaign_plan',
        'link_one_pager',
        'approve_campaign_plan_internal',
        'return_campaign_plan',
      ],
      blockingReasons: ['external_distribution_forbidden'],
    }),
    data: {
      campaign: result.plan,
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
    status: 201,
    body: clonedBody,
    etagVersion: result.plan.campaignVersion,
    createdAt: new Date().toISOString(),
  });

  return response;
}
