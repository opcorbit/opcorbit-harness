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

const ConfirmationStepSchema = z.object({
  confirmationId: z.string().min(4).max(128),
  actorId: z.string().min(2).max(128),
  stage: z.union([z.literal(1), z.literal(2)]),
  actionSummary: z.string().min(1).max(300),
  confirmedAt: z.string().datetime(),
});

const PatchCampaignBodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('revise'),
      operationId: z.string().min(6).max(128).optional(),
      title: z.string().min(1).max(240).optional(),
      recommendations: CampaignRecommendationsSchema,
      revisionNote: z.string().min(1).max(500),
    })
    .passthrough(),
  z.object({
    action: z.literal('link_one_pager'),
    operationId: z.string().min(6).max(128).optional(),
    onePagerDraftId: z.string().min(3).max(128),
  }),
  z.object({
    action: z.literal('return'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(1).max(500),
    requiredChanges: z.array(z.string().min(1).max(300)).min(1),
  }),
  z.object({
    action: z.literal('approve'),
    operationId: z.string().min(6).max(128).optional(),
    expectedRenderedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    substituteOnePagerDecisionId: z.string().min(1).optional(),
    smeSinglePersonModeEnabled: z.boolean().optional(),
    requestSinglePersonSelfReview: z.boolean().optional(),
    singlePersonModeOptInAt: z.string().datetime().nullable().optional(),
    stage1Confirmation: ConfirmationStepSchema,
    stage2Confirmation: ConfirmationStepSchema,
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
  const store = getCampaignPlanStore();
  const lookup = store.lookupPlanConstantWork(actor, id, requestId);

  if (!lookup.foundAndAuthorized) {
    return uniformNotFoundResponse(requestId);
  }

  const plan = lookup.value;
  return apiSuccessResponse({
    requestId,
    etagVersion: plan.campaignVersion,
    meta: buildDefaultMeta({
      workRev: plan.evidenceVersion,
      planRev: plan.campaignVersion,
      policyEpoch: plan.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        plan.record.opportunityId,
      ),
      allowedActions: [
        'revise_campaign_plan',
        'link_one_pager',
        'approve_campaign_plan_internal',
        'return_campaign_plan',
      ],
      blockingReasons: plan.requiresOnePagerReReview
        ? ['external_distribution_forbidden', 'requires_one_pager_re_review']
        : ['external_distribution_forbidden'],
    }),
    data: {
      campaign: plan,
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
      'Idempotency-Key header is required for campaign plan mutations',
      operationId,
    );
  }

  const parsed = PatchCampaignBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid campaign plan patch payload',
      requestId,
      operationId,
    });
  }

  const body = parsed.data;
  const scope = `campaigns:${id}:patch:${body.action}`;
  const paramsHash = computeCanonicalParamsHash({
    planId: id,
    payload: body,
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

  // P1-7: Mandatory If-Match against campaignVersion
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

  // P0-2: C01 revocation + heartbeat fail-closed fence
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

  let responseData: Record<string, unknown>;
  let updatedPlanVersion: number;
  let updatedEvidenceVersion: number;
  let updatedPolicyEpoch: number;
  let blockingReasons: string[] = ['external_distribution_forbidden'];

  if (body.action === 'revise') {
    const {
      action: _a,
      operationId: _op,
      title,
      recommendations,
      revisionNote,
      ...restExtras
    } = body;
    const rev = store.reviseCampaignPlan({
      ...restExtras,
      actor,
      planId: id,
      ifMatchVersion: ifMatch.version,
      title,
      recommendations,
      revisionNote,
    });
    if (!rev.ok) {
      if (rev.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: rev.status,
        code: codeMap[rev.status],
        message: `${rev.code}: ${rev.message}`,
        requestId,
        operationId,
      });
    }
    updatedPlanVersion = rev.newCampaignVersion;
    updatedEvidenceVersion = rev.plan.evidenceVersion;
    updatedPolicyEpoch = rev.plan.policyEpoch;
    if (rev.requiresOnePagerReReview) {
      blockingReasons = [
        'external_distribution_forbidden',
        'requires_one_pager_re_review',
      ];
    }
    responseData = {
      campaign: rev.plan,
      previousCampaignVersion: rev.previousCampaignVersion,
      newCampaignVersion: rev.newCampaignVersion,
      requiresOnePagerReReview: rev.requiresOnePagerReReview,
      invalidatedOnePagerIds: rev.invalidatedOnePagerIds,
      externalMessagesSent: 0,
    };
  } else if (body.action === 'link_one_pager') {
    const linked = store.linkOnePager({
      actor,
      planId: id,
      ifMatchVersion: ifMatch.version,
      onePagerDraftId: body.onePagerDraftId,
    });
    if (!linked.ok) {
      if (linked.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: linked.status,
        code: codeMap[linked.status],
        message: `${linked.code}: ${linked.message}`,
        requestId,
        operationId,
      });
    }
    updatedPlanVersion = linked.plan.campaignVersion;
    updatedEvidenceVersion = linked.plan.evidenceVersion;
    updatedPolicyEpoch = linked.plan.policyEpoch;
    responseData = {
      campaign: linked.plan,
      linkedOnePager: linked.linkedOnePager,
    };
  } else if (body.action === 'return') {
    const ret = store.returnCampaignPlanForRevision({
      actor,
      planId: id,
      ifMatchVersion: ifMatch.version,
      reason: body.reason,
      requiredChanges: body.requiredChanges,
    });
    if (!ret.ok) {
      if (ret.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: ret.status,
        code: codeMap[ret.status],
        message: `${ret.code}: ${ret.message}`,
        requestId,
        operationId,
      });
    }
    updatedPlanVersion = ret.plan.campaignVersion;
    updatedEvidenceVersion = ret.plan.evidenceVersion;
    updatedPolicyEpoch = ret.plan.policyEpoch;
    responseData = { campaign: ret.plan };
  } else {
    const app = store.approveCampaignPlanInternal({
      actor,
      planId: id,
      ifMatchVersion: ifMatch.version,
      expectedRenderedSha256: body.expectedRenderedSha256,
      substituteOnePagerDecisionId: body.substituteOnePagerDecisionId,
      smeSinglePersonModeEnabled: body.smeSinglePersonModeEnabled,
      requestSinglePersonSelfReview: body.requestSinglePersonSelfReview,
      singlePersonModeOptInAt: body.singlePersonModeOptInAt,
      stage1Confirmation: body.stage1Confirmation,
      stage2Confirmation: body.stage2Confirmation,
    });
    if (!app.ok) {
      if (app.status === 404) return uniformNotFoundResponse(requestId);
      const codeMap = {
        403: 'FORBIDDEN_ACTION',
        409: 'CONFLICT_PARAMS_OR_INVALIDATED',
        412: 'PRECONDITION_VERSION_MISMATCH',
        422: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      } as const;
      return apiErrorResponse({
        status: app.status,
        code: codeMap[app.status],
        message: `${app.code}: ${app.message}`,
        requestId,
        operationId,
      });
    }
    updatedPlanVersion = app.plan.campaignVersion;
    updatedEvidenceVersion = app.plan.evidenceVersion;
    updatedPolicyEpoch = app.plan.policyEpoch;
    responseData = { campaign: app.plan };
  }

  const response = apiSuccessResponse({
    status: 200,
    requestId,
    operationId,
    etagVersion: updatedPlanVersion,
    meta: buildDefaultMeta({
      workRev: updatedEvidenceVersion,
      planRev: updatedPlanVersion,
      policyEpoch: updatedPolicyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(
        actor.tenantId,
        currentPlan.record.opportunityId,
      ),
      allowedActions: ['revise_campaign_plan', 'preview_campaign_plan'],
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
    status: 200,
    body: clonedBody,
    etagVersion: updatedPlanVersion,
    createdAt: new Date().toISOString(),
  });

  return response;
}
