import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  BlindReviewError,
  arbitrateBlindReviewFinding,
  evaluateBlindReviewOutcome,
  getBlindReviewService,
} from '@/orchestration';
import { getDeviceTrustService } from '@/policy';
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
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const ArbitrateBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  roundId: z.string().min(6).max(128),
  findingId: z.string().min(4).max(64),
  disposition: z.enum(['adopted', 'evidence_requested', 'rejected_with_reason']),
  rationale: z.string().min(1).max(1000),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceTrustId = request.headers.get('x-opcorbit-device-trust-id')?.trim();
  if (deviceTrustId) {
    const check = getDeviceTrustService().verifyDeviceAccess({
      deviceTrustId,
      deviceToken: request.headers.get('x-opcorbit-device-token')?.trim() ?? '',
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      vector: 'api_request',
    });
    if (!check.allowed) {
      return apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: check.reason,
        requestId,
        clearClientCache: true,
      });
    }
  }

  const { id } = await context.params;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);
  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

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

  const parsed = ArbitrateBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid arbitration payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `work-items:${id}:review:${parsed.data.roundId}:arbitrate:${parsed.data.findingId}`;
  const paramsHash = computeCanonicalParamsHash({
    workItemId: id,
    payload: parsed.data,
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

  const service = getBlindReviewService();
  const round = service.getRound(parsed.data.roundId);
  if (!round || round.tenantId !== actor.tenantId || round.workItemId !== id) {
    return uniformNotFoundResponse(requestId);
  }

  const ifMatchHeader = request.headers.get('if-match');
  if (ifMatchHeader !== null) {
    const ifMatch = parseIfMatchVersion(ifMatchHeader);
    if (ifMatch.state !== 'valid' || ifMatch.version !== round.artifactVersion) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match artifactVersion mismatch: expected "v${round.artifactVersion}"`,
        requestId,
        operationId,
      });
    }
  }

  try {
    const updated = arbitrateBlindReviewFinding(round, {
      findingId: parsed.data.findingId,
      actorId: actor.actorId,
      disposition: parsed.data.disposition,
      rationale: parsed.data.rationale,
    });
    service.saveRound(updated);

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: updated.artifactVersion,
      meta: buildDefaultMeta({
        workRev: managed.graph.workRev,
        planRev: managed.graph.planRev,
        graphRev: managed.graph.graphRev,
        policyEpoch: managed.policyEpoch,
        controlEpoch: managed.controlEpoch,
        allowedActions: ['start_revision_round'],
      }),
      data: {
        round: updated,
        evaluation: evaluateBlindReviewOutcome(updated),
      },
    });

    if (idempotencyKey) {
      const cloned = (await response.clone().json()) as Record<string, unknown>;
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 200,
        body: cloned,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    if (err instanceof BlindReviewError) {
      const code =
        err.httpStatus === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';
      return apiErrorResponse({
        status: err.httpStatus,
        code,
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Arbitration failed',
      requestId,
      operationId,
    });
  }
}
