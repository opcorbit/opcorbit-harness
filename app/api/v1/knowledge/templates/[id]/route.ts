import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  TemplatesCollabError,
  getTemplatesCollabService,
} from '@/domain/agents/templates-collab';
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

const PatchTemplateResourceSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('revise_outcome'),
    operationId: z.string().min(6).max(128).optional(),
    title: z.string().min(1).max(240).optional(),
    summary: z.string().min(1).max(2000).optional(),
    resultBody: z.string().min(1).max(16000).optional(),
    status: z.enum(['draft', 'awaiting_confirmation', 'completed', 'archived']).optional(),
    changeNote: z.string().min(1).max(400),
    mutateSourceLedger: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('link_followup_separately'),
    operationId: z.string().min(6).max(128).optional(),
    followUpId: z.string().min(3).max(128),
  }),
  z.object({
    action: z.literal('grant_habit_bot'),
    operationId: z.string().min(6).max(128).optional(),
    botId: z.string().min(1).max(128),
    executionMode: ExecutionModeSchema.optional(),
  }),
  z.object({
    action: z.literal('revoke_habit_bot'),
    operationId: z.string().min(6).max(128).optional(),
    botId: z.string().min(1).max(128),
    executionMode: ExecutionModeSchema.optional(),
  }),
  z.object({
    action: z.literal('archive_habit_memory'),
    operationId: z.string().min(6).max(128).optional(),
    executionMode: ExecutionModeSchema.optional(),
  }),
  z.object({
    action: z.literal('update_collab_template'),
    operationId: z.string().min(6).max(128).optional(),
    name: z.string().min(1).max(160).optional(),
    description: z.string().min(1).max(1000).optional(),
    steps: z
      .array(
        z.object({
          stepKey: z.string().min(2).max(64),
          title: z.string().min(1).max(160),
          roleLabel: z.string().min(1).max(120),
          instructionTemplate: z.string().min(1).max(4000),
          expectedOutputFormat: z.string().min(1).max(400),
          requiresHumanGate: z.boolean().optional(),
        }),
      )
      .min(1)
      .optional(),
    executionMode: ExecutionModeSchema.optional(),
  }),
  z.object({
    action: z.literal('prepare_manual_launch'),
    operationId: z.string().min(6).max(128).optional(),
    executionMode: ExecutionModeSchema.optional(),
  }),
]);

function mapTemplatesError(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof TemplatesCollabError) {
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
    message: err instanceof Error ? err.message : 'Templates/collab patch failed',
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
  const service = getTemplatesCollabService();

  const outcome = service.getOutcome(actor.tenantId, id, actor.allowedProjectIds);
  if (outcome && runtime.policy.canAccessProject(actor, outcome.outcome.projectId)) {
    return apiSuccessResponse({
      requestId,
      etagVersion: outcome.version,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['revise_outcome', 'link_followup_separately'],
      }),
      data: { kind: 'outcome' as const, outcome },
    });
  }

  const habitMemory = service.getHabitMemory(
    actor.tenantId,
    id,
    actor.allowedProjectIds,
  );
  if (
    habitMemory &&
    runtime.policy.canAccessProject(actor, habitMemory.projectId)
  ) {
    return apiSuccessResponse({
      requestId,
      etagVersion: habitMemory.version,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: [
          'grant_habit_bot',
          'revoke_habit_bot',
          'archive_habit_memory',
        ],
      }),
      data: { kind: 'habit_memory' as const, habitMemory },
    });
  }

  const collabTemplate = service.getCollaborationTemplate(
    actor.tenantId,
    id,
    actor.allowedProjectIds,
  );
  if (
    collabTemplate &&
    runtime.policy.canAccessProject(actor, collabTemplate.projectId)
  ) {
    return apiSuccessResponse({
      requestId,
      etagVersion: collabTemplate.version,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['update_collab_template', 'prepare_manual_launch'],
      }),
      data: { kind: 'collab_template' as const, collabTemplate },
    });
  }

  return uniformNotFoundResponse(requestId);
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
  const service = getTemplatesCollabService();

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

  const parsed = PatchTemplateResourceSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid patch payload',
      requestId,
    });
  }

  const payload = parsed.data;
  let resourceProjectId: string | null = null;
  let currentVersion = 0;

  if (
    payload.action === 'revise_outcome' ||
    payload.action === 'link_followup_separately'
  ) {
    const found = service.getOutcome(actor.tenantId, id, actor.allowedProjectIds);
    if (found) {
      resourceProjectId = found.outcome.projectId;
      currentVersion = found.version;
    }
  } else if (
    payload.action === 'grant_habit_bot' ||
    payload.action === 'revoke_habit_bot' ||
    payload.action === 'archive_habit_memory'
  ) {
    const found = service.getHabitMemory(
      actor.tenantId,
      id,
      actor.allowedProjectIds,
    );
    if (found) {
      resourceProjectId = found.projectId;
      currentVersion = found.version;
    }
  } else {
    const found = service.getCollaborationTemplate(
      actor.tenantId,
      id,
      actor.allowedProjectIds,
    );
    if (found) {
      resourceProjectId = found.projectId;
      currentVersion = found.version;
    }
  }

  if (
    !resourceProjectId ||
    !runtime.policy.canAccessProject(actor, resourceProjectId)
  ) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for template/outcome/habit mutations',
      operationId,
    );
  }

  const scope = `knowledge:templates:${id}:patch:${payload.action}`;
  const paramsHash = computeCanonicalParamsHash({ id, payload });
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
    let data: Record<string, unknown>;
    let nextVersion = currentVersion;

    switch (payload.action) {
      case 'revise_outcome': {
        const outcome = service.reviseOutcomeDesignation({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          outcomeId: id,
          expectedVersion: ifMatch.version,
          title: payload.title,
          summary: payload.summary,
          resultBody: payload.resultBody,
          status: payload.status,
          changeNote: payload.changeNote,
          mutateSourceLedger: payload.mutateSourceLedger,
        });
        nextVersion = outcome.version;
        data = { outcome };
        break;
      }
      case 'link_followup_separately': {
        const outcome = service.linkFollowUpSeparately({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          outcomeId: id,
          expectedVersion: ifMatch.version,
          followUpId: payload.followUpId,
        });
        nextVersion = outcome.version;
        data = { outcome };
        break;
      }
      case 'grant_habit_bot': {
        const habitMemory = service.grantHabitMemoryToBot({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          memoryId: id,
          botId: payload.botId,
          expectedVersion: ifMatch.version,
          executionMode: payload.executionMode,
        });
        nextVersion = habitMemory.version;
        data = { habitMemory };
        break;
      }
      case 'revoke_habit_bot': {
        const habitMemory = service.revokeHabitMemoryFromBot({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          memoryId: id,
          botId: payload.botId,
          expectedVersion: ifMatch.version,
          executionMode: payload.executionMode,
        });
        nextVersion = habitMemory.version;
        data = { habitMemory };
        break;
      }
      case 'archive_habit_memory': {
        const habitMemory = service.archiveHabitMemory({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          memoryId: id,
          expectedVersion: ifMatch.version,
          executionMode: payload.executionMode,
        });
        nextVersion = habitMemory.version;
        data = { habitMemory };
        break;
      }
      case 'update_collab_template': {
        const collabTemplate = service.updateCollaborationTemplate({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          templateId: id,
          expectedVersion: ifMatch.version,
          name: payload.name,
          description: payload.description,
          steps: payload.steps,
          executionMode: payload.executionMode,
        });
        nextVersion = collabTemplate.version;
        data = { collabTemplate };
        break;
      }
      case 'prepare_manual_launch': {
        const launchPlan = service.prepareManualLaunchFromTemplate({
          tenantId: actor.tenantId,
          projectId: resourceProjectId,
          actorId: actor.actorId,
          templateId: id,
          expectedVersion: ifMatch.version,
          executionMode: payload.executionMode,
        });
        nextVersion = currentVersion;
        data = { launchPlan };
        break;
      }
    }

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: nextVersion,
      meta: buildDefaultMeta({
        policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['view_resource', 'patch_resource'],
      }),
      data,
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
      etagVersion: nextVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapTemplatesError(err, requestId, operationId);
  }
}
