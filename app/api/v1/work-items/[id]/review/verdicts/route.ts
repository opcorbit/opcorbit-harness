import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import {
  BlindReviewError,
  getBlindReviewService,
  getBlindReviewViewForSeat,
  submitBlindReviewVerdict,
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

const SubmitVerdictBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  roundId: z.string().min(6).max(128),
  seatId: z.enum(['RV1', 'RV2', 'RV3']),
  artifactVersion: z.number().int().positive(),
  artifactSha256: Sha256HexSchema,
  artifactSha8: z.string().length(8).optional(),
  actualModel: z.string().min(1).max(120).optional(),
  verdict: z.enum(['approve', 'request_changes', 'p0_block']),
  rationale: z.string().min(1).max(2000),
  findings: z
    .array(
      z.object({
        severity: z.enum(['P0', 'P1', 'P2']),
        summary: z.string().min(1).max(500),
        evidenceRef: z.string().min(1).max(300),
      }),
    )
    .optional(),
  usageCostCents: z.number().int().nonnegative().nullable().optional(),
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

  const parsed = SubmitVerdictBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid blind verdict payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `work-items:${id}:review:${parsed.data.roundId}:verdict:${parsed.data.seatId}`;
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

  if (
    parsed.data.artifactVersion !== round.artifactVersion ||
    parsed.data.artifactSha256 !== round.artifactSha256 ||
    (parsed.data.artifactSha8 !== undefined && parsed.data.artifactSha8 !== round.artifactSha8)
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'Verdict must match the round artifact version and full SHA-256 digest',
      requestId,
      operationId,
    });
  }

  try {
    const updated = submitBlindReviewVerdict(round, {
      seatId: parsed.data.seatId,
      reviewerActorId: actor.actorId,
      artifactVersion: parsed.data.artifactVersion,
      artifactSha8: round.artifactSha8,
      actualModel: parsed.data.actualModel,
      verdict: parsed.data.verdict,
      rationale: parsed.data.rationale,
      findings: parsed.data.findings,
      usageCostCents: parsed.data.usageCostCents,
    });
    service.saveRound(updated);

    const seatView = getBlindReviewViewForSeat(updated, parsed.data.seatId);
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
        allowedActions:
          updated.revealedAt !== null
            ? ['arbitrate_blind_review', 'start_revision_round']
            : ['wait_remaining_seats'],
      }),
      data: {
        roundStatus: updated.status,
        seatView,
        evaluation: seatView.evaluation,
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
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Verdict submission failed',
      requestId,
      operationId,
    });
  }
}
