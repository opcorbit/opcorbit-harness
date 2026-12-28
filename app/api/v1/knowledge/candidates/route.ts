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

const StageCandidateBodySchema = z.object({
  action: z.literal('stage_candidate'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  kind: z.enum(['knowledge_snippet', 'skill_draft', 'workflow_pattern']).default('knowledge_snippet'),
  topicKey: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  sourceRef: z.string().min(1).max(256),
  proposedAnswer: z.string().min(1).max(8000),
  previousAnswerSummary: z.string().max(1000).nullable().optional(),
  sourceDocumentSnapshot: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
  mutateSourceDocument: z.boolean().optional(),
  autoEnableSkill: z.boolean().optional(),
  executionMode: ExecutionModeSchema.optional(),
});

const DistillExperienceBodySchema = z.object({
  action: z.literal('distill_experience_rule'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  topicKey: z.string().min(1).max(128),
  ruleTitle: z.string().min(1).max(240),
  triggerCondition: z.string().min(1).max(1000),
  recommendedSteps: z.array(z.string().min(1).max(500)).min(1),
  guardrails: z.array(z.string().min(1).max(400)).optional(),
  repeatedExperiences: z.array(
    z.object({
      experienceId: z.string().min(3).max(128),
      sourceRef: z.string().min(1).max(256),
      observation: z.string().min(1).max(1000),
      occurredAt: z.string().min(4).max(64),
    }),
  ),
  kind: z.enum(['workflow_pattern', 'skill_draft']).optional(),
  mutateSourceDocuments: z.boolean().optional(),
  autoEnableSkill: z.boolean().optional(),
  executionMode: ExecutionModeSchema.optional(),
});

const PostCandidatesBodySchema = z.discriminatedUnion('action', [
  StageCandidateBodySchema,
  DistillExperienceBodySchema,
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
    message: err instanceof Error ? err.message : 'Invalid knowledge candidate request',
    requestId,
    operationId,
  });
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getKnowledgeSkillsService();
  const candidates = service.listCandidates(
    actor.tenantId,
    actor.allowedProjectIds,
  );
  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: policyEpoch,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'list_knowledge_candidates',
        'stage_candidate',
        'distill_experience_rule',
      ],
    }),
    data: {
      candidates,
      authorizedTotalCount: candidates.length,
      pendingReviewCount: candidates.filter(
        (c) => c.candidate.status === 'candidate_pending_review',
      ).length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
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

  const parsed = PostCandidatesBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid candidate payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const projectId = payload.projectId ?? actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for knowledge candidate mutations',
      operationId,
    );
  }

  const scope = `knowledge:candidates:post:${payload.action}`;
  const paramsHash = computeCanonicalParamsHash({ projectId, payload });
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

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${policyEpoch}")`,
      operationId,
    );
  }
  if (ifMatch.state !== 'valid' || ifMatch.version !== policyEpoch) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${policyEpoch}"`,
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

  const service = getKnowledgeSkillsService();
  try {
    const candidate =
      payload.action === 'stage_candidate'
        ? service.stageKnowledgeCandidate({
            tenantId: actor.tenantId,
            projectId,
            actorId: actor.actorId,
            kind: payload.kind,
            topicKey: payload.topicKey,
            title: payload.title,
            sourceRef: payload.sourceRef,
            proposedAnswer: payload.proposedAnswer,
            previousAnswerSummary: payload.previousAnswerSummary,
            sourceDocumentSnapshot: payload.sourceDocumentSnapshot,
            mutateSourceDocument: payload.mutateSourceDocument,
            autoEnableSkill: payload.autoEnableSkill,
            executionMode: payload.executionMode,
          })
        : service.distillExperienceToRuleCandidate({
            tenantId: actor.tenantId,
            projectId,
            actorId: actor.actorId,
            topicKey: payload.topicKey,
            ruleTitle: payload.ruleTitle,
            triggerCondition: payload.triggerCondition,
            recommendedSteps: payload.recommendedSteps,
            guardrails: payload.guardrails,
            repeatedExperiences: payload.repeatedExperiences,
            kind: payload.kind,
            mutateSourceDocuments: payload.mutateSourceDocuments,
            autoEnableSkill: payload.autoEnableSkill,
            executionMode: payload.executionMode,
          });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: candidate.version,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['review_knowledge_candidate'],
      }),
      data: { candidate },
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
      status: 201,
      body: clonedBody,
      etagVersion: candidate.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapKnowledgeError(err, requestId, operationId);
  }
}
