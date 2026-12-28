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
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';
import { idempotencyKeyRequiredResponse } from '@/http/errors';
import {
  AutomationCadenceSchema,
  InternalTodoTemplateSchema,
  QuietHoursSchema,
  getPersonalAutomationService,
  toPersonalAutomationContractRule,
} from '@/orchestration/personal-automation-d3a';
import {
  computeAllowedAutomationActions,
  mapAutomationErrorToResponse,
} from './_shared';

export const dynamic = 'force-dynamic';

const CreateAutomationDraftBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  automationId: z.string().min(4).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  title: z.string().min(1).max(240),
  targetActionKind: z.string().min(1).max(128).optional(),
  externalSendBlocked: z.boolean().optional(),
  cadence: AutomationCadenceSchema,
  timezone: z.string().min(1).max(64).optional(),
  quietHours: QuietHoursSchema.optional(),
  expiresAt: z.string().min(1).max(64).optional(),
  maxRuns: z.number().int().optional(),
  todoTemplate: InternalTodoTemplateSchema,
  extraActionDirectives: z.record(z.string(), z.unknown()).optional(),
});

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getPersonalAutomationService();
  const automations = service.listByOwner(
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['list_automations_draft', 'save_automation_draft'],
    }),
    data: {
      automations,
      authorizedTotalCount: automations.length,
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

  const parsed = CreateAutomationDraftBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid personal automation draft payload',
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
      'Idempotency-Key header is required to save a personal automation draft',
      operationId,
    );
  }

  const scope = 'automations-draft:post:create';
  const paramsHash = computeCanonicalParamsHash({
    projectId,
    payload,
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

  try {
    runtime.assertMutationAllowedSync(
      actor.tenantId,
      null,
      auth.context.session?.controlEpoch,
    );

    const service = getPersonalAutomationService();
    const automation = service.saveDraft({
      automationId: payload.automationId,
      tenantId: actor.tenantId,
      projectId,
      ownerActorId: actor.actorId,
      title: payload.title,
      targetActionKind: payload.targetActionKind,
      externalSendBlocked: payload.externalSendBlocked,
      cadence: payload.cadence,
      timezone: payload.timezone,
      quietHours: payload.quietHours,
      expiresAt: payload.expiresAt,
      maxRuns: payload.maxRuns,
      todoTemplate: payload.todoTemplate,
      extraActionDirectives: payload.extraActionDirectives,
    });

    const contractRule = toPersonalAutomationContractRule(automation);
    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: automation.version,
      meta: buildDefaultMeta({
        workRev: automation.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: computeAllowedAutomationActions(automation),
      }),
      data: {
        automation,
        contractRule,
      },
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
      etagVersion: automation.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapAutomationErrorToResponse(err, requestId, operationId);
  }
}
