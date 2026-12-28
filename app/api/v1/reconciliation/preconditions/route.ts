import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  DraftSectionSchema,
  getReconciliationService,
  PreconditionBranchInputSchema,
  ReconciliationDomainError,
} from '@/domain/reconciliation';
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

const PreconditionCheckBodySchema = z.object({
  action: z.literal('evaluate_preconditions'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  workItemId: z.string().min(3).max(64),
  questionVersion: z.number().int().positive().optional(),
  answeredQuestionVersion: z.number().int().positive().nullable().optional(),
  globalExecutionAuthorizationGranted: z.boolean().optional(),
  globalAuthorizationNote: z.string().max(240).nullable().optional(),
  branches: z.array(PreconditionBranchInputSchema).min(1),
  syntheticOnly: z.literal(true),
  evaluatedAt: z.iso.datetime().optional(),
});

const ExplainAndReviseBodySchema = z.object({
  action: z.literal('explain_and_revise'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: ProjectIdSchema,
  draftId: z.string().min(4).max(128),
  currentVersion: z.number().int().positive(),
  targetSectionId: z.string().min(1).max(64),
  sections: z.array(DraftSectionSchema).min(1),
  questionPrompt: z.string().min(1).max(1000),
  counterexampleQuery: z.string().min(1).max(1000).optional(),
  candidateFactCorrection: z.string().min(1).max(1000).optional(),
  proposedRevisedBody: z.string().min(1).max(4000).optional(),
  confirmRevision: z.boolean().optional(),
  requiresNewModelRun: z.boolean().optional(),
  meteringAuthorizationGranted: z.boolean().optional(),
  confirmedOriginalJudgmentError: z.boolean().optional(),
  affectedJudgmentRefs: z.array(z.string().min(1).max(128)).optional(),
  syntheticOnly: z.literal(true),
  now: z.iso.datetime().optional(),
});

const PreconditionsPostSchema = z.discriminatedUnion('action', [
  PreconditionCheckBodySchema,
  ExplainAndReviseBodySchema,
]);

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getReconciliationService();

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

  const parsed = PreconditionsPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid preconditions/explain payload (syntheticOnly=true required)',
      requestId,
    });
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  if (!operationId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'operationId (body or x-operation-id header) is required',
      requestId,
    });
  }

  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `reconciliation:${actor.tenantId}:preconditions:${parsed.data.action}`;
  const paramsHash = computeCanonicalParamsHash(parsed.data);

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
        ...(idem.record.etagVersion !== undefined
          ? { ETag: `"v${idem.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state !== 'valid' || ifMatch.version !== currentVersion) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${currentVersion}"`,
      requestId,
      operationId,
    });
  }

  try {
    if (parsed.data.action === 'evaluate_preconditions') {
      const { result, version } = service.evaluateWorkPreconditions({
        tenantId: actor.tenantId,
        projectId: parsed.data.projectId,
        workItemId: parsed.data.workItemId,
        actorId: actor.actorId,
        questionVersion: parsed.data.questionVersion,
        answeredQuestionVersion: parsed.data.answeredQuestionVersion,
        globalExecutionAuthorizationGranted:
          parsed.data.globalExecutionAuthorizationGranted,
        globalAuthorizationNote: parsed.data.globalAuthorizationNote,
        branches: parsed.data.branches,
        syntheticOnly: parsed.data.syntheticOnly,
        evaluatedAt: parsed.data.evaluatedAt,
      });

      const response = apiSuccessResponse({
        status: 200,
        requestId,
        operationId,
        etagVersion: version,
        meta: buildDefaultMeta({
          workRev: version,
          policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
          controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
          allowedActions:
            result.overallStatus === 'ready'
              ? ['confirm_delegation']
              : ['provide_business_input', 'request_execution_authorization'],
          blockingReasons: result.clarifications.map((c) => c.kind),
        }),
        data: { evaluation: result },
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
        etagVersion: version,
        createdAt: new Date().toISOString(),
      });

      return response;
    }

    const { result, version } = service.runExplainAndRevise({
      tenantId: actor.tenantId,
      projectId: parsed.data.projectId,
      draftId: parsed.data.draftId,
      currentVersion: parsed.data.currentVersion,
      actorId: actor.actorId,
      targetSectionId: parsed.data.targetSectionId,
      sections: parsed.data.sections,
      questionPrompt: parsed.data.questionPrompt,
      counterexampleQuery: parsed.data.counterexampleQuery,
      candidateFactCorrection: parsed.data.candidateFactCorrection,
      proposedRevisedBody: parsed.data.proposedRevisedBody,
      confirmRevision: parsed.data.confirmRevision,
      requiresNewModelRun: parsed.data.requiresNewModelRun,
      meteringAuthorizationGranted: parsed.data.meteringAuthorizationGranted,
      confirmedOriginalJudgmentError: parsed.data.confirmedOriginalJudgmentError,
      affectedJudgmentRefs: parsed.data.affectedJudgmentRefs,
      syntheticOnly: parsed.data.syntheticOnly,
      now: parsed.data.now,
    });

    const status: 200 | 201 = result.newVersionCreated ? 201 : 200;
    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: version,
      meta: buildDefaultMeta({
        workRev: version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: result.newVersionCreated
          ? ['view_revision_diff']
          : ['confirm_explicit_revision'],
      }),
      data: { explainAndRevise: result },
    });

    const clonedBody = (await response.clone().json()) as Record<string, unknown>;
    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      status,
      body: clonedBody,
      etagVersion: version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    if (err instanceof ReconciliationDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code:
          err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: err.message,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: err instanceof Error ? err.message : 'Precondition processing failed',
      requestId,
      operationId,
    });
  }
}
