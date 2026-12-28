import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  KnowledgeSkillsError,
  getKnowledgeSkillsService,
} from '@/domain/agents/knowledge-skills';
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

const PatchCandidateBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('review'),
    operationId: z.string().min(6).max(128).optional(),
    decision: z.enum(['approve_for_manual_enable', 'reject', 'archive']),
    humanApprovalConfirmed: z.boolean(),
    reviewNote: z.string().max(1000).optional(),
    autoEnableImmediately: z.boolean().optional(),
    executionMode: ExecutionModeSchema.optional(),
  }),
  z.object({
    action: z.literal('manual_enable'),
    operationId: z.string().min(6).max(128).optional(),
    explicitHumanEnableConfirmed: z.boolean(),
    executionMode: ExecutionModeSchema.optional(),
  }),
]);

function mapKnowledgeError(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof KnowledgeSkillsError) {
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
      message: err.message,
      requestId,
      operationId,
    });
  }
  return apiErrorResponse({
    status: 422,
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    message: err instanceof Error ? err.message : 'Candidate update failed',
    requestId,
    operationId,
  });
}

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
  const service = getKnowledgeSkillsService();
  const candidate = service.getCandidate(
    actor.tenantId,
    id,
    actor.allowedProjectIds,
  );
  if (
    !candidate ||
    !runtime.policy.canAccessProject(actor, candidate.candidate.projectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: candidate.version,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions:
        candidate.candidate.status === 'candidate_pending_review'
          ? ['review_knowledge_candidate']
          : candidate.candidate.status === 'approved_for_manual_enable' &&
              !candidate.skillEnabled
            ? ['manual_enable_candidate']
            : ['view_candidate'],
    }),
    data: { candidate },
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
  const service = getKnowledgeSkillsService();
  const existing = service.getCandidate(
    actor.tenantId,
    id,
    actor.allowedProjectIds,
  );
  if (
    !existing ||
    !runtime.policy.canAccessProject(actor, existing.candidate.projectId)
  ) {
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

  const parsed = PatchCandidateBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid candidate patch payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for candidate mutations',
      operationId,
    );
  }

  const scope = `knowledge:candidates:${id}:patch:${payload.action}`;
  const paramsHash = computeCanonicalParamsHash({ candidateId: id, payload });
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
      `If-Match header is required (expected "v${existing.version}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== existing.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.version}"`,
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

  try {
    const updated =
      payload.action === 'review'
        ? service.reviewKnowledgeCandidate({
            tenantId: actor.tenantId,
            projectId: existing.candidate.projectId,
            reviewerActorId: actor.actorId,
            candidateId: id,
            expectedVersion: ifMatch.version,
            decision: payload.decision,
            humanApprovalConfirmed: payload.humanApprovalConfirmed,
            reviewNote: payload.reviewNote,
            autoEnableImmediately: payload.autoEnableImmediately,
            executionMode: payload.executionMode,
          })
        : service.manuallyEnableApprovedCandidate({
            tenantId: actor.tenantId,
            projectId: existing.candidate.projectId,
            actorId: actor.actorId,
            candidateId: id,
            expectedVersion: ifMatch.version,
            explicitHumanEnableConfirmed: payload.explicitHumanEnableConfirmed,
            executionMode: payload.executionMode,
          });

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: updated.version,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions:
          updated.candidate.status === 'approved_for_manual_enable' &&
          !updated.skillEnabled
            ? ['manual_enable_candidate']
            : ['view_candidate'],
      }),
      data: { candidate: updated },
    });

    const clonedBody = (await response.clone().json()) as Record<
      string,
      unknown
    >;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status: 200,
      body: clonedBody,
      etagVersion: updated.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapKnowledgeError(err, requestId, operationId);
  }
}
