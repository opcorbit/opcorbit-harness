import { NextResponse } from 'next/server';
import { z } from 'zod';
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
  idempotencyKeyRequiredResponse,
} from '@/http';
import { getReleaseStore } from '@/domain/releases';
import { getDeliverableStore } from '@/domain/marketing';

export const dynamic = 'force-dynamic';

const RevokeReleaseBodySchema = z
  .object({
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(2).max(300).optional(),
    cascadeOpportunityEvidenceRevision: z.boolean().optional(),
  })
  .optional();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  getDeliverableStore();
  const releaseStore = getReleaseStore();
  const { id } = await context.params;
  const { actor } = auth.context;

  const lookup = releaseStore.lookupReleaseConstantWork(actor, id, requestId);
  if (!lookup.foundAndAuthorized) {
    return new NextResponse(lookup.serializedBody, {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  let rawBody: unknown = undefined;
  const text = await request.text();
  if (text.trim().length > 0) {
    try {
      rawBody = JSON.parse(text);
    } catch {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Invalid JSON request body',
        requestId,
      });
    }
  }

  const parsed = RevokeReleaseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid revoke payload',
      requestId,
    });
  }

  const body = parsed.data ?? {};
  const operationId = extractOperationId(request, body.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `releases:${id}:revoke`;
  const paramsHash = computeCanonicalParamsHash({
    releaseId: id,
    reason: body.reason ?? 'release_revoked',
    cascadeOpportunityEvidenceRevision: Boolean(
      body.cascadeOpportunityEvidenceRevision,
    ),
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
      },
    });
  }

  const ifMatchHeader = request.headers.get('if-match');
  if (ifMatchHeader !== null) {
    const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
    if (
      parsedIfMatch.state !== 'valid' ||
      parsedIfMatch.version !== lookup.value.version
    ) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected "v${lookup.value.version}"`,
        requestId,
        operationId,
      });
    }
  }

  if (body.cascadeOpportunityEvidenceRevision) {
    const cascaded = releaseStore.invalidateOpportunityCascade({
      actor,
      opportunityId: lookup.value.record.opportunityId,
      triggerReason: 'evidence_revised',
    });
    if (!cascaded) {
      return new NextResponse(
        JSON.stringify(releaseStore.getUniformNotFound(requestId)),
        {
          status: 404,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: cascaded.opportunity.evidenceVersion,
      meta: buildDefaultMeta({
        workRev: cascaded.opportunity.evidenceVersion,
        policyEpoch: cascaded.opportunity.policyEpoch,
        controlEpoch: cascaded.opportunity.controlEpoch,
        allowedActions: ['reverify_opportunity_03'],
        blockingReasons: ['dependent_releases_invalidated'],
      }),
      data: {
        authorizedProjection: cascaded.authorizedProjection,
        offlineCopyNotice: cascaded.offlineCopyNotice,
      },
    });

    if (idempotencyKey) {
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
        etagVersion: cascaded.opportunity.evidenceVersion,
        createdAt: new Date().toISOString(),
      });
    }
    return response;
  }

  const revoked = releaseStore.revokeRelease({
    actor,
    releaseId: id,
    reason: body.reason ?? 'release_revoked',
  });

  if (!revoked.ok) {
    return new NextResponse(
      JSON.stringify(releaseStore.getUniformNotFound(requestId)),
      {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const response = apiSuccessResponse({
    requestId,
    operationId,
    etagVersion: revoked.result.release.version,
    meta: buildDefaultMeta({
      workRev: revoked.result.opportunity.evidenceVersion,
      policyEpoch: revoked.result.opportunity.policyEpoch,
      controlEpoch: revoked.result.opportunity.controlEpoch,
      allowedActions: ['reverify_opportunity_03'],
      blockingReasons: ['release_revoked'],
    }),
    data: {
      release: revoked.result.release,
      authorizedProjection: revoked.result.authorizedProjection,
      offlineCopyNotice: revoked.result.offlineCopyNotice,
    },
  });

  if (idempotencyKey) {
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
      etagVersion: revoked.result.release.version,
      createdAt: new Date().toISOString(),
    });
  }

  return response;
}
