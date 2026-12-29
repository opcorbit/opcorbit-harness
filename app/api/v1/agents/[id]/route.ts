import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import {
  AgentDomainError,
  BotReferenceGuardInputSchema,
  getAgentLifecycleService,
} from '@/domain/agents';
import {
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  computeCanonicalParamsHash,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  extractOperationId,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  persistControlEpochToPg,
  requireAuthContext,
  uniformNotFoundResponse,
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const PatchAgentBodySchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('publish_revision'),
    operationId: z.string().min(6).max(128).optional(),
    systemPrompt: z.string().min(1).max(8000).optional(),
    outputFormat: z.string().min(1).max(400).optional(),
    allowedTools: z.array(z.string().min(1).max(128)).optional(),
    defaultExecutionMode: ExecutionModeSchema.optional(),
    changeSummary: z.string().min(1).max(400),
    requireReauthorization: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('authorize'),
    operationId: z.string().min(6).max(128).optional(),
    projectId: z.string().min(3).max(64).optional(),
    grantIds: z.array(z.string().min(3).max(128)).optional(),
    clearEligibilityReason: z.boolean().optional(),
    channelConfigured: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('save_preferred_channel'),
    operationId: z.string().min(6).max(128).optional(),
    preferredExecutionMode: ExecutionModeSchema,
  }),
  z.object({
    action: z.literal('pause'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(2).max(400).default('负责人主动暂停'),
    pendingLateFeeCents: z.number().int().nonnegative().optional(),
    lateFeeNote: z.string().max(300).nullable().optional(),
  }),
  z.object({
    action: z.literal('reconcile_late_fee'),
    operationId: z.string().min(6).max(128).optional(),
    reconcileNote: z.string().min(2).max(300),
  }),
  z.object({
    action: z.literal('resume'),
    operationId: z.string().min(6).max(128).optional(),
    authorizationConfirmed: z.boolean(),
    grantIds: z.array(z.string().min(3).max(128)).optional(),
  }),
  z.object({
    action: z.literal('deactivate'),
    operationId: z.string().min(6).max(128).optional(),
    reason: z.string().min(4).max(500),
    ifMatchPolicyEpoch: z.number().int().nonnegative().optional(),
  }),
  z.object({
    action: z.literal('check_reference_guard'),
    operationId: z.string().min(6).max(128).optional(),
    references: BotReferenceGuardInputSchema.shape.references,
  }),
]);

function mapAgentErrorToResponse(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof AgentDomainError) {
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
    message: err instanceof Error ? err.message : 'Agent update failed',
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
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getAgentLifecycleService();

  const bot = await service.getBot(actor.tenantId, id);
  if (!bot || !runtime.policy.canAccessProject(actor, bot.bot.projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: bot.bot.activeVersionNumber,
    meta: buildDefaultMeta({
      policyEpoch: bot.bot.policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions:
        bot.bot.lifecycleStatus === 'deactivated'
          ? ['view_agent', 'clone_agent']
          : [
              'view_agent',
              'publish_revision',
              'authorize_agent',
              'save_preferred_channel',
              'pause_agent',
              'deactivate_agent',
              'clone_agent',
            ],
    }),
    data: {
      bot,
      dispatchGuard: service.canDispatchRun(bot),
    },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  try {
    await ensureCoreStateHydratedFromPg(runtime);
  } catch (err) {
    const mapped = mapCorePersistenceErrorToResponse(err, requestId);
    if (mapped) return mapped;
    throw err;
  }
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getAgentLifecycleService();

  const existing = await service.getBot(actor.tenantId, id);
  if (
    !existing ||
    !runtime.policy.canAccessProject(actor, existing.bot.projectId)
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

  const parsed = PatchAgentBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid agent patch payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `agents:${id}:patch:${payload.action}`;
  const paramsHash = computeCanonicalParamsHash({
    botId: id,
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
      },
    });
  }

  // P1 Dual-Lock: Mandatory optimistic concurrency via If-Match header (412 on missing or mismatch)
  const ifMatchHeader = request.headers.get('if-match');
  const parsedIfMatch = parseIfMatchVersion(ifMatchHeader);
  if (parsedIfMatch.state !== 'valid') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `Missing or invalid If-Match header; expected "v${payload.action === 'deactivate' ? existing.bot.policyEpoch : existing.bot.activeVersionNumber}"`,
      requestId,
      operationId,
    });
  }
  const parsedIfMatchVersion: number = parsedIfMatch.version;

  if (
    payload.action !== 'deactivate' &&
    parsedIfMatchVersion !== existing.bot.activeVersionNumber
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${existing.bot.activeVersionNumber}"`,
      requestId,
      operationId,
    });
  }
  if (
    payload.action === 'deactivate' &&
    parsedIfMatchVersion !== existing.bot.policyEpoch
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match policyEpoch mismatch: expected "v${existing.bot.policyEpoch}"`,
      requestId,
      operationId,
    });
  }

  try {
    let responseData: Record<string, unknown>;
    let updatedBot = existing;

    switch (payload.action) {
      case 'publish_revision': {
        updatedBot = await service.publishRevision({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          systemPrompt: payload.systemPrompt,
          outputFormat: payload.outputFormat,
          allowedTools: payload.allowedTools,
          defaultExecutionMode: payload.defaultExecutionMode,
          changeSummary: payload.changeSummary,
          ifMatchVersion: parsedIfMatchVersion,
          requireReauthorization: payload.requireReauthorization,
        });
        responseData = {
          bot: updatedBot,
          dispatchGuard: service.canDispatchRun(updatedBot),
        };
        break;
      }

      case 'authorize': {
        const targetProject = payload.projectId ?? existing.bot.projectId;
        if (!runtime.policy.canAccessProject(actor, targetProject)) {
          return uniformNotFoundResponse(requestId);
        }
        updatedBot = await service.authorizeBotInstance({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          projectId: targetProject,
          grantIds: payload.grantIds,
          clearEligibilityReason: payload.clearEligibilityReason,
          channelConfigured: payload.channelConfigured,
        });
        responseData = {
          bot: updatedBot,
          dispatchGuard: service.canDispatchRun(updatedBot),
        };
        break;
      }

      case 'save_preferred_channel': {
        const result = await service.savePreferredExecutionChannel({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          preferredExecutionMode: payload.preferredExecutionMode,
        });
        updatedBot = result.instance;
        responseData = {
          bot: updatedBot,
          autoAuthorized: result.autoAuthorized,
          modelRequestSent: result.modelRequestSent,
          existingTasksUntouched: result.existingTasksUntouched,
        };
        break;
      }

      case 'pause': {
        const result = await service.pauseBot({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          reason: payload.reason,
          pendingLateFeeCents: payload.pendingLateFeeCents,
          lateFeeNote: payload.lateFeeNote,
        });
        updatedBot = result.instance;
        responseData = {
          bot: updatedBot,
          revokedGrantIds: result.revokedGrantIds,
          revokedAt: result.revokedAt,
          dispatchGuard: service.canDispatchRun(updatedBot),
        };
        break;
      }

      case 'reconcile_late_fee': {
        updatedBot = await service.reconcilePendingLateFee({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          reconcileNote: payload.reconcileNote,
        });
        responseData = {
          bot: updatedBot,
        };
        break;
      }

      case 'resume': {
        const result = await service.resumeBot({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          authorizationConfirmed: payload.authorizationConfirmed,
          grantIds: payload.grantIds,
        });
        updatedBot = result.instance;
        responseData = {
          bot: updatedBot,
          autoDispatched: result.autoDispatched,
          dispatchGuard: service.canDispatchRun(updatedBot),
        };
        break;
      }

      case 'deactivate': {
        const ifMatchPolicyEpoch =
          payload.ifMatchPolicyEpoch ??
          parsedIfMatchVersion ??
          existing.bot.policyEpoch;
        // Grok P1-3: Persist bumped control_epochs in PG18 BEFORE mutating in-memory bot/controlEpoch!
        const nextEpoch =
          runtime.controlPlane.getControlEpoch(actor.tenantId, null) + 1;
        try {
          await persistControlEpochToPg(runtime, {
            tenantId: actor.tenantId,
            opportunityId: null,
            epochValue: nextEpoch,
            actorId: actor.actorId,
            reason: payload.reason ?? `bot_deactivated:${id}`,
          });
        } catch (pgErr) {
          const mapped = mapCorePersistenceErrorToResponse(
            pgErr,
            requestId,
            operationId,
          );
          if (mapped) return mapped;
          throw pgErr;
        }
        const result = await service.deactivateBot({
          tenantId: actor.tenantId,
          botId: id,
          actorId: actor.actorId,
          reason: payload.reason,
          ifMatchPolicyEpoch,
        });
        updatedBot = result.instance;
        runtime.controlPlane.bumpControlEpoch(actor.tenantId, null);
        responseData = {
          bot: updatedBot,
          revokedGrantIds: result.revokedGrantIds,
          deactivatedAt: result.deactivatedAt,
          auditPreserved: result.auditPreserved,
          dispatchGuard: service.canDispatchRun(updatedBot),
        };
        break;
      }

      case 'check_reference_guard': {
        const decision = service.evaluateBotReferenceGuard(
          existing,
          payload.references,
        );
        responseData = {
          botId: existing.bot.botId,
          decision,
        };
        break;
      }
    }

    const response = apiSuccessResponse({
      status: 200,
      requestId,
      operationId,
      etagVersion: updatedBot.bot.activeVersionNumber,
      meta: buildDefaultMeta({
        policyEpoch: updatedBot.bot.policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(
          actor.tenantId,
          null,
        ),
        allowedActions:
          updatedBot.bot.lifecycleStatus === 'deactivated'
            ? ['view_agent', 'clone_agent']
            : ['view_agent', 'publish_revision', 'clone_agent'],
      }),
      data: responseData,
    });

    if (idempotencyKey) {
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
        etagVersion: updatedBot.bot.activeVersionNumber,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    return mapAgentErrorToResponse(err, requestId, operationId);
  }
}
