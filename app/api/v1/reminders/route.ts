import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  RemindersP9Error,
  getRemindersP9Service,
} from '@/orchestration/reminders-p9';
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
  type StoredIdempotencyRecord,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const CreateReminderBodySchema = z.object({
  action: z.literal('create_reminder').default('create_reminder'),
  operationId: z.string().min(6).max(128).optional(),
  reminderId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  recipientActorId: z.string().min(3).max(64).optional(),
  title: z.string().min(1).max(240),
  body: z.string().min(1).max(2000),
  scheduleKind: z.enum(['one_shot', 'periodic_review']),
  cronOrRule: z.string().nullable().optional(),
  dueAt: z.string().min(1),
  manualPathVerified: z.boolean().optional(),
  pushChannelRequested: z.boolean().optional(),
  pushPermission: z.enum(['granted', 'denied', 'not_configured']).optional(),
  quietHoursBypassRequested: z.boolean().optional(),
  quietHoursBypassApproved: z.boolean().optional(),
});

const RegisterWaitingQuestionBodySchema = z.object({
  action: z.literal('register_waiting_question'),
  operationId: z.string().min(6).max(128).optional(),
  waitingItemId: z.string().min(3).max(128),
  projectId: z.string().min(3).max(64).optional(),
  workItemId: z.string().min(3).max(128),
  branchId: z.string().min(2).max(128),
  recipientActorId: z.string().min(3).max(64),
  sharedQuestionKey: z.string().min(2).max(128),
  questionPrompt: z.string().min(1).max(1000),
  requiresIndependentApproval: z.boolean(),
  grantApprovalEpoch: z.number().int().min(1),
  currentApprovalEpoch: z.number().int().min(1),
  grantExpiresAt: z.string().min(1),
});

const CommitSharedAnswerBodySchema = z.object({
  action: z.literal('submit_shared_answer'),
  operationId: z.string().min(6).max(128).optional(),
  sharedQuestionKey: z.string().min(2).max(128),
  answerText: z.string().min(1).max(2000),
  targetWaitingItemIds: z.array(z.string().min(3)).optional(),
});

const CreateDecisionAnalysisBodySchema = z.object({
  action: z.literal('create_decision_analysis'),
  operationId: z.string().min(6).max(128).optional(),
  analysisId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  title: z.string().min(1).max(240),
  weights: z.record(z.string(), z.number()),
  options: z
    .array(
      z.object({
        optionId: z.string().min(2).max(64),
        title: z.string().min(1).max(240),
        evidence: z.array(z.string().min(1)),
        assumptions: z.array(z.string().min(1)),
        counterExamples: z.array(
          z.object({
            counterExampleId: z.string().min(2).max(64),
            raisedByRole: z.string().min(1).max(120),
            claimChallenged: z.string().min(1).max(500),
            counterEvidence: z.string().min(1).max(1000),
            severity: z.enum(['high', 'medium', 'low']),
          }),
        ),
        minimumValidationAction: z.string().min(1).max(500),
        criteriaScores: z.record(z.string(), z.number()),
      }),
    )
    .min(1),
});

const ReweightDecisionBodySchema = z.object({
  action: z.literal('reweight_decision'),
  operationId: z.string().min(6).max(128).optional(),
  analysisId: z.string().min(4).max(128),
  newWeights: z.record(z.string(), z.number()),
});

const DeferDecisionBodySchema = z.object({
  action: z.literal('defer_decision'),
  operationId: z.string().min(6).max(128).optional(),
  analysisId: z.string().min(4).max(128),
  revisitCondition: z.string().min(1).max(1000),
  revisitDueAt: z.string().min(1),
});

const PostRemindersBodySchema = z.union([
  RegisterWaitingQuestionBodySchema,
  CommitSharedAnswerBodySchema,
  CreateDecisionAnalysisBodySchema,
  ReweightDecisionBodySchema,
  DeferDecisionBodySchema,
  CreateReminderBodySchema,
]);

type MutationReceiptMetadata = {
  status: 200 | 201;
  etagVersion: number;
};

const MutationReceiptBodySchema = z.record(z.string(), z.unknown());

async function buildMutationReceipt(
  options: Parameters<typeof apiSuccessResponse<Record<string, unknown>>>[0] &
    MutationReceiptMetadata,
): Promise<{
  response: NextResponse;
  record: MutationReceiptMetadata & Pick<StoredIdempotencyRecord, 'body'>;
}> {
  const rendered = apiSuccessResponse(options);
  // Use the same serialized JSON for the replay record and a fresh client stream.
  const json = await rendered.text();
  const body = MutationReceiptBodySchema.parse(JSON.parse(json));
  const { status, etagVersion } = options;

  return {
    response: new NextResponse(json, {
      status,
      statusText: rendered.statusText,
      headers: rendered.headers,
    }),
    record: { status, etagVersion, body },
  };
}

function mapRemindersErrorCode(err: RemindersP9Error) {
  switch (err.httpStatus) {
    case 403:
      return 'FORBIDDEN_ACTION' as const;
    case 409:
      return 'CONFLICT_PARAMS_OR_INVALIDATED' as const;
    case 412:
      return 'PRECONDITION_VERSION_MISMATCH' as const;
    case 404:
      return 'RESOURCE_NOT_FOUND' as const;
    default:
      return 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH' as const;
  }
}

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getRemindersP9Service();
  const version = service.getTenantVersion(actor.tenantId);

  const url = new URL(request.url);
  const previewKey = url.searchParams.get('previewSharedQuestionKey')?.trim();

  const reminders = service.listReminders(
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );
  const waitingQuestions = service.listWaitingQuestions(
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );
  const decisionAnalyses = service.listDecisionAnalyses(
    actor.tenantId,
    actor.allowedProjectIds,
  );
  const sharedAnswerPreview = previewKey
    ? service.previewMobileSingleAnswer({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        allowedProjectIds: actor.allowedProjectIds,
        sharedQuestionKey: previewKey,
      })
    : null;

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'create_reminder',
        'submit_shared_answer',
        'create_decision_analysis',
        'reweight_decision',
        'defer_decision',
      ],
    }),
    data: {
      reminders,
      waitingQuestions,
      sharedAnswerPreview,
      decisionAnalyses,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getRemindersP9Service();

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

  const parsed = PostRemindersBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid reminders request payload',
      requestId,
    });
  }

  const data = parsed.data;

  // Enforce project access for project-scoped actions
  if (
    data.action === 'create_reminder' ||
    data.action === 'register_waiting_question' ||
    data.action === 'create_decision_analysis'
  ) {
    const projectId = data.projectId ?? actor.allowedProjectIds[0];
    if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  } else if (
    data.action === 'reweight_decision' ||
    data.action === 'defer_decision'
  ) {
    const existing = service.getDecisionAnalysis(
      actor.tenantId,
      data.analysisId,
    );
    if (
      !existing ||
      !runtime.policy.canAccessProject(actor, existing.projectId)
    ) {
      return uniformNotFoundResponse(requestId);
    }
  }

  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for reminders mutations',
      operationId,
    );
  }

  const scope = `reminders:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash({
    actorId: actor.actorId,
    payload: data,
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

  const currentVersion = service.getTenantVersion(actor.tenantId);
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${currentVersion}")`,
      operationId,
    );
  }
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
    let responseData: Record<string, unknown>;
    let nextVersion: number;
    let statusCode: 200 | 201 = 201;

    if (data.action === 'register_waiting_question') {
      const projectId = data.projectId ?? actor.allowedProjectIds[0]!;
      const res = service.registerWaitingBranchQuestion({
        waitingItemId: data.waitingItemId,
        tenantId: actor.tenantId,
        projectId,
        workItemId: data.workItemId,
        branchId: data.branchId,
        recipientActorId: data.recipientActorId,
        sharedQuestionKey: data.sharedQuestionKey,
        questionPrompt: data.questionPrompt,
        requiresIndependentApproval: data.requiresIndependentApproval,
        grantApprovalEpoch: data.grantApprovalEpoch,
        currentApprovalEpoch: data.currentApprovalEpoch,
        grantExpiresAt: data.grantExpiresAt,
      });
      responseData = { waitingQuestion: res.item };
      nextVersion = res.tenantVersion;
    } else if (data.action === 'submit_shared_answer') {
      const res = service.commitMobileSingleAnswer({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        allowedProjectIds: actor.allowedProjectIds,
        sharedQuestionKey: data.sharedQuestionKey,
        answerText: data.answerText,
        targetWaitingItemIds: data.targetWaitingItemIds,
      });
      responseData = { answerResult: res };
      nextVersion = res.tenantVersion;
      statusCode = 200;
    } else if (data.action === 'create_decision_analysis') {
      const projectId = data.projectId ?? actor.allowedProjectIds[0]!;
      const res = service.createDecisionAnalysis({
        analysisId: data.analysisId,
        tenantId: actor.tenantId,
        projectId,
        title: data.title,
        createdByActorId: actor.actorId,
        weights: data.weights,
        options: data.options,
      });
      responseData = { decisionAnalysis: res.analysis };
      nextVersion = res.tenantVersion;
    } else if (data.action === 'reweight_decision') {
      const res = service.reweightDecisionAnalysis({
        analysisId: data.analysisId,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        newWeights: data.newWeights,
      });
      responseData = { decisionAnalysis: res.analysis };
      nextVersion = res.tenantVersion;
      statusCode = 200;
    } else if (data.action === 'defer_decision') {
      const res = service.deferDecisionAnalysis({
        analysisId: data.analysisId,
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        revisitCondition: data.revisitCondition,
        revisitDueAt: data.revisitDueAt,
      });
      responseData = { decisionAnalysis: res.analysis };
      nextVersion = res.tenantVersion;
      statusCode = 200;
    } else {
      const projectId = data.projectId ?? actor.allowedProjectIds[0]!;
      const res = service.createReminder({
        reminderId: data.reminderId,
        tenantId: actor.tenantId,
        projectId,
        recipientActorId: data.recipientActorId ?? actor.actorId,
        title: data.title,
        body: data.body,
        scheduleKind: data.scheduleKind,
        cronOrRule: data.cronOrRule ?? null,
        dueAt: data.dueAt,
        manualPathVerified: data.manualPathVerified,
        pushChannelRequested: data.pushChannelRequested,
        pushPermission: data.pushPermission,
        quietHoursBypassRequested: data.quietHoursBypassRequested,
        quietHoursBypassApproved: data.quietHoursBypassApproved,
      });
      responseData = { reminder: res.reminder };
      nextVersion = res.tenantVersion;
    }

    const receipt = await buildMutationReceipt({
      status: statusCode,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['advance_stage', 'trigger_due', 'disable'],
      }),
      data: responseData,
    });

    runtime.recordIdempotency({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      ...receipt.record,
      createdAt: new Date().toISOString(),
    });

    return receipt.response;
  } catch (err) {
    if (err instanceof RemindersP9Error) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: err.httpStatus,
        code: mapRemindersErrorCode(err),
        message: `${err.code}: ${err.message}`,
        requestId,
        operationId,
      });
    }
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        err instanceof Error ? err.message : 'Reminders operation failed',
      requestId,
      operationId,
    });
  }
}
