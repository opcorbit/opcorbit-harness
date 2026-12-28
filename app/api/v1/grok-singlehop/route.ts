import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ProjectIdSchema } from '@contracts/identity';
import {
  getGrokSingleHopG4Adapter,
  GrokSingleHopG4Error,
} from '@/delegation/grok-singlehop-g4';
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

const ReturnAnchorSchema = z.object({
  projectId: ProjectIdSchema,
  threadId: z.string().min(4).max(128),
  messageId: z.string().min(2).max(128).optional(),
  sectionAnchor: z.string().min(1).max(200).optional(),
});

const GrokSingleHopPostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('submit_question'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: ProjectIdSchema,
    singleQuestionId: z.string().min(4).max(128),
    targetBot: z.string().min(2).max(64).optional(),
    returnAnchor: ReturnAnchorSchema,
    questionPrompt: z.string().min(1).max(8000),
    channelMode: z.enum(['synthetic_simulation', 'manual_candidate']).optional(),
    hopCount: z.number().int().optional(),
    callbackAllowed: z.boolean().optional(),
    callbackUrl: z.string().max(1000).optional(),
    isExecutionPath: z.boolean().optional(),
    allowToolDispatch: z.boolean().optional(),
    allowReDispatch: z.boolean().optional(),
    chainedTargetBot: z.string().max(128).optional(),
    realLiveTransferWithoutProof: z.boolean().optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('mark_accepted'),
    operationId: z.string().min(6).max(128).optional(),
    qaId: z.string().min(4).max(128),
    responderBot: z.string().min(2).max(64).optional(),
    targetReceiptId: z.string().min(2).max(128).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('receive_answer'),
    operationId: z.string().min(6).max(128).optional(),
    qaId: z.string().min(4).max(128),
    responseQuestionId: z.string().min(1).max(128),
    responseCorrelationId: z.string().min(4).max(128),
    responseAttemptId: z.string().min(2).max(128).optional(),
    responderBot: z.string().min(2).max(64),
    answerText: z.string().min(1).max(16000),
    citations: z.array(z.string().min(1).max(500)).max(30).optional(),
    requestedToolCalls: z
      .array(
        z.object({
          toolName: z.string().min(1).max(128),
          args: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .max(20)
      .optional(),
    callbackUrl: z.string().max(1000).optional(),
    reDispatchTargetBot: z.string().max(128).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('adopt_answer'),
    operationId: z.string().min(6).max(128).optional(),
    qaId: z.string().min(4).max(128),
    returnAnchorThreadId: z.string().min(4).max(128).optional(),
    now: z.iso.datetime().optional(),
  }),
  z.object({
    action: z.literal('attempt_forbidden_side_effect'),
    operationId: z.string().min(6).max(128).optional(),
    qaId: z.string().min(4).max(128),
    attemptedAction: z.enum(['callback', 'tool_dispatch', 're_dispatch']),
    target: z.string().max(256).optional(),
    now: z.iso.datetime().optional(),
  }),
]);

function mapGrokError(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof GrokSingleHopG4Error) {
    if (err.httpStatus === 404) {
      return uniformNotFoundResponse(requestId);
    }
    const code =
      err.httpStatus === 403
        ? 'FORBIDDEN_ACTION'
        : err.httpStatus === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';

    return apiErrorResponse({
      status: err.httpStatus,
      code,
      message: err.message.slice(0, 295),
      requestId,
      operationId,
      headers: {
        'x-opcorbit-domain-error': err.code,
      },
    });
  }
  return apiErrorResponse({
    status: 422,
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    message:
      err instanceof Error
        ? err.message.slice(0, 295)
        : 'Grok single-hop operation failed',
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
  const adapter = getGrokSingleHopG4Adapter();
  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId')?.trim() || undefined;
  const singleQuestionId =
    url.searchParams.get('singleQuestionId')?.trim() || undefined;

  if (projectId && !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const questions = adapter
    .listRecords(actor.tenantId, { projectId, singleQuestionId })
    .filter((rec) => runtime.policy.canAccessProject(actor, rec.projectId));

  const isolatedEvents = adapter
    .listIsolatedEvents(actor.tenantId, { projectId, singleQuestionId })
    .filter((ev) => runtime.policy.canAccessProject(actor, ev.projectId));

  const version = adapter.getTenantVersion(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: version,
    meta: buildDefaultMeta({
      workRev: version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'submit_question',
        'mark_accepted',
        'receive_answer',
        'adopt_answer',
      ],
    }),
    data: {
      questions,
      isolatedEvents,
      count: questions.length,
      version,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const adapter = getGrokSingleHopG4Adapter();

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

  const parsed = GrokSingleHopPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ?? 'Invalid Grok single-hop payload',
      requestId,
    });
  }

  const data = parsed.data;
  const operationId = extractOperationId(request, data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for Grok single-hop mutations',
      operationId,
    );
  }

  // Enforce project/resource authorization (G05 uniform 404)
  if (data.action === 'submit_question') {
    if (!runtime.policy.canAccessProject(actor, data.projectId)) {
      return uniformNotFoundResponse(requestId);
    }
  } else {
    const existing = adapter.getRecord(actor.tenantId, data.qaId);
    if (
      !existing ||
      !runtime.policy.canAccessProject(actor, existing.projectId)
    ) {
      return uniformNotFoundResponse(requestId);
    }
  }

  const scope = `grok-singlehop:${actor.tenantId}:${data.action}:post`;
  const paramsHash = computeCanonicalParamsHash(data);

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

  const currentVersion = adapter.getTenantVersion(actor.tenantId);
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
    let status: 200 | 201 = 200;
    let nextVersion = currentVersion;
    let payloadData: Record<string, unknown>;

    switch (data.action) {
      case 'submit_question': {
        status = 201;
        const created = adapter.submitSingleHopQuestion({
          tenantId: actor.tenantId,
          projectId: data.projectId,
          actorId: actor.actorId,
          singleQuestionId: data.singleQuestionId,
          targetBot: data.targetBot,
          returnAnchor: data.returnAnchor,
          questionPrompt: data.questionPrompt,
          channelMode: data.channelMode,
          hopCount: data.hopCount,
          callbackAllowed: data.callbackAllowed,
          callbackUrl: data.callbackUrl,
          isExecutionPath: data.isExecutionPath,
          allowToolDispatch: data.allowToolDispatch,
          allowReDispatch: data.allowReDispatch,
          chainedTargetBot: data.chainedTargetBot,
          realLiveTransferWithoutProof: data.realLiveTransferWithoutProof,
          now: data.now,
        });
        nextVersion = created.version;
        payloadData = { question: created.record };
        break;
      }
      case 'mark_accepted': {
        const updated = adapter.markTargetAccepted({
          tenantId: actor.tenantId,
          qaId: data.qaId,
          responderBot: data.responderBot,
          targetReceiptId: data.targetReceiptId,
          now: data.now,
        });
        nextVersion = updated.version;
        payloadData = { question: updated.record };
        break;
      }
      case 'receive_answer': {
        const received = adapter.receiveSingleHopAnswer({
          tenantId: actor.tenantId,
          qaId: data.qaId,
          responseQuestionId: data.responseQuestionId,
          responseCorrelationId: data.responseCorrelationId,
          responseAttemptId: data.responseAttemptId,
          responderBot: data.responderBot,
          answerText: data.answerText,
          citations: data.citations,
          requestedToolCalls: data.requestedToolCalls,
          callbackUrl: data.callbackUrl,
          reDispatchTargetBot: data.reDispatchTargetBot,
          now: data.now,
        });
        nextVersion = received.version;
        payloadData = { question: received.record };
        break;
      }
      case 'adopt_answer': {
        const adopted = adapter.adoptSingleHopAnswer({
          tenantId: actor.tenantId,
          qaId: data.qaId,
          actorId: actor.actorId,
          returnAnchorThreadId: data.returnAnchorThreadId,
          now: data.now,
        });
        nextVersion = adopted.version;
        payloadData = { question: adopted.record };
        break;
      }
      case 'attempt_forbidden_side_effect': {
        return adapter.rejectForbiddenSideEffect({
          tenantId: actor.tenantId,
          qaId: data.qaId,
          attemptedAction: data.attemptedAction,
          target: data.target,
          now: data.now,
        });
      }
    }

    const response = apiSuccessResponse({
      status,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        workRev: nextVersion,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: [
          'submit_question',
          'mark_accepted',
          'receive_answer',
          'adopt_answer',
        ],
      }),
      data: payloadData,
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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapGrokError(err, requestId, operationId);
  }
}
