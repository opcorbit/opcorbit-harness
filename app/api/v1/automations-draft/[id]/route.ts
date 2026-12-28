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
  uniformNotFoundResponse,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';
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
} from '../_shared';

export const dynamic = 'force-dynamic';

const PatchAutomationDraftBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  title: z.string().min(1).max(240).optional(),
  targetActionKind: z.string().min(1).max(128).optional(),
  externalSendBlocked: z.boolean().optional(),
  cadence: AutomationCadenceSchema.optional(),
  timezone: z.string().min(1).max(64).optional(),
  quietHours: QuietHoursSchema.optional(),
  expiresAt: z.string().min(1).max(64).optional(),
  maxRuns: z.number().int().optional(),
  todoTemplate: InternalTodoTemplateSchema.optional(),
  extraActionDirectives: z.record(z.string(), z.unknown()).optional(),
});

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
  const service = getPersonalAutomationService();
  const automation = service.getForOwner(
    id,
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );

  if (!automation) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: automation.version,
    meta: buildDefaultMeta({
      workRev: automation.version,
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: computeAllowedAutomationActions(automation),
    }),
    data: {
      automation,
      contractRule: toPersonalAutomationContractRule(automation),
    },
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
  const service = getPersonalAutomationService();

  const existing = service.getForOwner(
    id,
    actor.tenantId,
    actor.actorId,
    actor.allowedProjectIds,
  );
  if (!existing) {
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

  const parsed = PatchAutomationDraftBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message:
        parsed.error.issues[0]?.message ??
        'Invalid personal automation update payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for automation draft mutations',
      operationId,
    );
  }

  const scope = `automations-draft:${id}:patch`;
  const paramsHash = computeCanonicalParamsHash({
    automationId: id,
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

    const updated = service.updateDraft(
      id,
      actor.tenantId,
      actor.actorId,
      actor.allowedProjectIds,
      {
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
        expectedVersion: ifMatch.version,
      },
    );

    const response = apiSuccessResponse({
      requestId,
      operationId,
      etagVersion: updated.version,
      meta: buildDefaultMeta({
        workRev: updated.version,
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: computeAllowedAutomationActions(updated),
      }),
      data: {
        automation: updated,
        contractRule: toPersonalAutomationContractRule(updated),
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
      status: 200,
      body: clonedBody,
      etagVersion: updated.version,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapAutomationErrorToResponse(err, requestId, operationId);
  }
}
