import { NextResponse } from 'next/server';
import { z } from 'zod';
import { Sha256HexSchema } from '@contracts/identity';
import {
  BlindReviewError,
  createBlindReviewRound,
  evaluateBlindReviewOutcome,
  getBlindReviewService,
  getBlindReviewViewForSeat,
  startFreshRevisionReviewRound,
  type BlindReviewSeatId,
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
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const SeatAssignmentSpecSchema = z.object({
  reviewerActorId: z.string().min(3).max(64),
  reviewerBotId: z.string().min(3).max(64).nullable().optional(),
  claimedModel: z.string().min(1).max(120),
});

const ReviewPostBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('spawn_round'),
    operationId: z.string().min(6).max(128).optional(),
    artifactId: z.string().min(3).max(128),
    artifactVersion: z.number().int().positive(),
    artifactSha256: Sha256HexSchema,
    sanitizedArtifactSummary: z.string().min(1).max(2000),
    authorActorId: z.string().min(3).max(64),
    authorBotId: z.string().min(3).max(64).nullable().optional(),
    seats: z.object({
      RV1: SeatAssignmentSpecSchema,
      RV2: SeatAssignmentSpecSchema,
      RV3: SeatAssignmentSpecSchema,
    }),
  }),
  z.object({
    action: z.literal('start_revision_round'),
    operationId: z.string().min(6).max(128).optional(),
    previousRoundId: z.string().min(6).max(128),
    newArtifactVersion: z.number().int().positive(),
    newArtifactSha256: Sha256HexSchema,
    sanitizedArtifactSummary: z.string().min(1).max(2000),
    versionDiffSummary: z.string().min(1).max(1000),
    reReviewScope: z.array(z.string().min(1)).min(1),
  }),
]);

function checkOptionalDeviceTrust(
  request: Request,
  tenantId: string,
  actorId: string,
  requestId: string,
): NextResponse | null {
  const deviceTrustId = request.headers.get('x-opcorbit-device-trust-id')?.trim();
  if (!deviceTrustId) return null;
  const deviceToken = request.headers.get('x-opcorbit-device-token')?.trim() ?? '';
  const check = getDeviceTrustService().verifyDeviceAccess({
    deviceTrustId,
    deviceToken,
    tenantId,
    actorId,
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
  return null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceDenial = checkOptionalDeviceTrust(
    request,
    actor.tenantId,
    actor.actorId,
    requestId,
  );
  if (deviceDenial) return deviceDenial;

  const { id } = await context.params;
  const managed = runtime.getAuthorizedWorkGraph(actor, id);
  if (!managed) {
    return uniformNotFoundResponse(requestId);
  }

  const service = getBlindReviewService();
  const rounds = service.listRoundsForWorkItem(actor.tenantId, id);
  const latest = rounds.length > 0 ? rounds[rounds.length - 1]! : null;

  const url = new URL(request.url);
  const seatIdParam = url.searchParams.get('seatId') as BlindReviewSeatId | null;

  if (
    seatIdParam &&
    (seatIdParam === 'RV1' || seatIdParam === 'RV2' || seatIdParam === 'RV3') &&
    latest
  ) {
    if (latest.revealedAt === null && latest.seats[seatIdParam].reviewerActorId !== actor.actorId) {
      return uniformNotFoundResponse(requestId);
    }
    const seatView = getBlindReviewViewForSeat(latest, seatIdParam);
    return apiSuccessResponse({
      requestId,
      etagVersion: latest.roundNumber,
      meta: buildDefaultMeta({
        workRev: managed.graph.workRev,
        planRev: managed.graph.planRev,
        graphRev: managed.graph.graphRev,
        policyEpoch: managed.policyEpoch,
        controlEpoch: managed.controlEpoch,
        allowedActions:
          latest.status === 'sealed_collecting'
            ? ['submit_blind_verdict']
            : ['arbitrate_blind_review'],
      }),
      data: {
        seatView,
      },
    });
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: latest?.roundNumber ?? 0,
    meta: buildDefaultMeta({
      workRev: managed.graph.workRev,
      planRev: managed.graph.planRev,
      graphRev: managed.graph.graphRev,
      policyEpoch: managed.policyEpoch,
      controlEpoch: managed.controlEpoch,
      allowedActions: ['spawn_blind_review_round', 'start_revision_round'],
    }),
    data: {
      workItemId: id,
      rounds: rounds.map((r) => ({
        roundId: r.roundId,
        roundNumber: r.roundNumber,
        artifactId: r.artifactId,
        artifactVersion: r.artifactVersion,
        artifactSha8: r.artifactSha8,
        artifactSha256: r.artifactSha256,
        status: r.status,
        evaluation: r.revealedAt !== null ? evaluateBlindReviewOutcome(r) : null,
        seats:
          r.revealedAt !== null
            ? r.seats
            : {
                RV1: {
                  seatId: 'RV1',
                  status: r.seats.RV1.status,
                  sealed: true,
                },
                RV2: {
                  seatId: 'RV2',
                  status: r.seats.RV2.status,
                  sealed: true,
                },
                RV3: {
                  seatId: 'RV3',
                  status: r.seats.RV3.status,
                  sealed: true,
                },
              },
      })),
    },
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const deviceDenial = checkOptionalDeviceTrust(
    request,
    actor.tenantId,
    actor.actorId,
    requestId,
  );
  if (deviceDenial) return deviceDenial;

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

  const parsed = ReviewPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid blind review payload',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  const scope = `work-items:${id}:review`;
  const paramsHash = computeCanonicalParamsHash({
    workItemId: id,
    payload: parsed.data,
  });

  if (idempotencyKey) {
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
        },
      });
    }
  }

  const service = getBlindReviewService();
  const latest = service.getLatestRoundForWorkItem(actor.tenantId, id);
  const expectedVersion = latest?.roundNumber ?? managed.graph.graphRev;

  // P1-7: Unconditional mandatory If-Match (412)
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${expectedVersion}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== expectedVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${expectedVersion}"`,
      requestId,
      operationId,
    });
  }

  // P1-7: Unconditional mandatory Idempotency-Key (400; zero synthetic-op-fallback fallback)
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for blind review mutations',
      operationId,
    );
  }

  try {
    if (parsed.data.action === 'spawn_round') {
      const round = createBlindReviewRound({
        workItemId: id,
        tenantId: actor.tenantId,
        projectId: managed.graph.projectId,
        artifactId: parsed.data.artifactId,
        artifactVersion: parsed.data.artifactVersion,
        artifactSha256: parsed.data.artifactSha256,
        sanitizedArtifactSummary: parsed.data.sanitizedArtifactSummary,
        authorActorId: parsed.data.authorActorId,
        authorBotId: parsed.data.authorBotId ?? null,
        seats: parsed.data.seats,
      });
      service.saveRound(round);

      const response = apiSuccessResponse({
        status: 201,
        requestId,
        operationId,
        etagVersion: round.roundNumber,
        meta: buildDefaultMeta({
          workRev: managed.graph.workRev,
          planRev: managed.graph.planRev,
          graphRev: managed.graph.graphRev,
          policyEpoch: managed.policyEpoch,
          controlEpoch: managed.controlEpoch,
          allowedActions: ['submit_blind_verdict'],
        }),
        data: {
          round,
          evaluation: null,
        },
      });

      const cloned = (await response.clone().json()) as Record<string, unknown>;
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        status: 201,
        body: cloned,
        createdAt: new Date().toISOString(),
      });
      return response;
    }

    // start_revision_round
    const prev = service.getRound(parsed.data.previousRoundId);
    if (!prev || prev.tenantId !== actor.tenantId || prev.workItemId !== id) {
      return uniformNotFoundResponse(requestId);
    }

    const { supersededRound, freshRound } = startFreshRevisionReviewRound(
      prev,
      {
        newArtifactVersion: parsed.data.newArtifactVersion,
        newArtifactSha256: parsed.data.newArtifactSha256,
        sanitizedArtifactSummary: parsed.data.sanitizedArtifactSummary,
        versionDiffSummary: parsed.data.versionDiffSummary,
        reReviewScope: parsed.data.reReviewScope,
      },
    );
    service.saveRound(supersededRound);
    service.saveRound(freshRound);

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: freshRound.roundNumber,
      meta: buildDefaultMeta({
        workRev: managed.graph.workRev,
        planRev: managed.graph.planRev,
        graphRev: managed.graph.graphRev,
        policyEpoch: managed.policyEpoch,
        controlEpoch: managed.controlEpoch,
        allowedActions: ['submit_blind_verdict'],
      }),
      data: {
        supersededRoundId: supersededRound.roundId,
        round: freshRound,
        evaluation: null,
      },
    });

    const cloned = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 201,
      body: cloned,
      createdAt: new Date().toISOString(),
    });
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
      message: err instanceof Error ? err.message : 'Blind review round failed',
      requestId,
      operationId,
    });
  }
}
