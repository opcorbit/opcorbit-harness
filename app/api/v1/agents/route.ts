import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import {
  AgentDomainError,
  getAgentLifecycleService,
  type NaturalLanguageBotDraft,
} from '@/domain/agents';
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
  idempotencyKeyRequiredResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const CreateFromTemplateSchema = z.object({
  action: z.enum(['create_from_template', 'create_independent_instance']),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  templateId: z.string().min(4).max(96),
  displayName: z.string().min(1).max(120),
  outputFormat: z.string().min(1).max(400).optional(),
  systemPromptOverride: z.string().min(1).max(8000).optional(),
  allowedToolsOverride: z.array(z.string().min(1).max(128)).optional(),
  defaultExecutionMode: ExecutionModeSchema.optional(),
  channelConfigured: z.boolean().optional(),
  eligibilityMissingReason: z.string().max(400).nullable().optional(),
});

const CreateBlankSchema = z.object({
  action: z.literal('create_blank'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  displayName: z.string().max(120),
  responsibility: z.string().max(1000),
  outputFormat: z.string().max(400),
  systemPrompt: z.string().max(8000).optional(),
  allowedTools: z.array(z.string().min(1).max(128)).optional(),
  defaultExecutionMode: ExecutionModeSchema.optional(),
  channelConfigured: z.boolean().optional(),
});

const DraftNaturalLanguageSchema = z.object({
  action: z.literal('draft_natural_language'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  naturalLanguagePrompt: z.string().max(4000),
  preferredDisplayName: z.string().max(120).optional(),
  requestedTools: z.array(z.string().min(1).max(128)).optional(),
  defaultExecutionMode: ExecutionModeSchema.optional(),
  modelDraftingAuthorized: z.boolean().optional(),
});

const ConfirmNaturalLanguageDraftSchema = z.object({
  action: z.literal('confirm_natural_language_draft'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  draft: z.object({
    draftId: z.string().min(4).max(128),
    tenantId: z.string().min(3).max(64),
    projectId: z.string().min(3).max(64),
    createdByActorId: z.string().min(3).max(64),
    naturalLanguagePrompt: z.string().min(4).max(4000),
    suggestedDisplayName: z.string().min(1).max(120),
    suggestedSystemPrompt: z.string().min(1).max(8000),
    suggestedOutputFormat: z.string().min(1).max(400),
    suggestedOutputExample: z.string().max(2000),
    suggestedAllowedTools: z.array(z.string().min(1).max(128)),
    excludedUnauthorizedTools: z.array(
      z.object({
        tool: z.string().min(1).max(128),
        reason: z.string().min(1).max(400),
      }),
    ),
    defaultExecutionMode: ExecutionModeSchema,
    previewOnly: z.literal(true),
    saved: z.literal(false),
    autoAuthorized: z.literal(false),
    requiresExplicitSave: z.literal(true),
    configGenerationBillingAccount: z.literal('config_setup_metering'),
    workExecutionBillingAccount: z.literal('work_execution_metering'),
    estimatedConfigCostCents: z.number().int().nonnegative(),
    internalSelfUseNotice: z.string().nullable(),
    createdAt: z.string(),
  }),
  displayName: z.string().min(1).max(120).optional(),
  systemPrompt: z.string().min(1).max(8000).optional(),
  outputFormat: z.string().min(1).max(400).optional(),
  allowedTools: z.array(z.string().min(1).max(128)).optional(),
  defaultExecutionMode: ExecutionModeSchema.optional(),
  channelConfigured: z.boolean().optional(),
});

const PostAgentsBodySchema = z.discriminatedUnion('action', [
  CreateFromTemplateSchema,
  CreateBlankSchema,
  DraftNaturalLanguageSchema,
  ConfirmNaturalLanguageDraftSchema,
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
    message: err instanceof Error ? err.message : 'Invalid agent request',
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
  const service = getAgentLifecycleService();
  const bots = await service.listBots(actor.tenantId, actor.allowedProjectIds);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'list_agents',
        'create_agent_from_template',
        'create_blank_agent',
        'draft_agent_nl',
      ],
    }),
    data: {
      bots,
      templates: service.listTemplates(),
      channels: service.listConnectedChannels(),
      authorizedTotalCount: bots.length,
    },
  });
}

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { actor } = auth.context;
  const service = getAgentLifecycleService();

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

  const parsed = PostAgentsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid agent creation payload',
      requestId,
    });
  }

  const payload = parsed.data;
  const projectId =
    payload.action === 'confirm_natural_language_draft'
      ? (payload.projectId ?? payload.draft.projectId)
      : (payload.projectId ?? actor.allowedProjectIds[0]);

  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, payload.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }
  const scope = `agents:post:${payload.action}`;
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
      },
    });
  }

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    null,
  );

  try {
    if (payload.action === 'draft_natural_language') {
      const draft: NaturalLanguageBotDraft =
        service.draftBotFromNaturalLanguage({
          tenantId: actor.tenantId,
          projectId,
          createdByActorId: actor.actorId,
          naturalLanguagePrompt: payload.naturalLanguagePrompt,
          preferredDisplayName: payload.preferredDisplayName,
          requestedTools: payload.requestedTools,
          defaultExecutionMode: payload.defaultExecutionMode,
          modelDraftingAuthorized: payload.modelDraftingAuthorized,
        });

      const response = apiSuccessResponse({
        status: 200,
        requestId,
        operationId,
        meta: buildDefaultMeta({
          policyEpoch,
          controlEpoch,
          allowedActions: ['confirm_natural_language_draft'],
        }),
        data: {
          draft,
          previewOnly: true as const,
          saved: false as const,
          autoAuthorized: false as const,
        },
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
          createdAt: new Date().toISOString(),
        });
      }

      return response;
    }

    if (
      payload.action === 'create_from_template' ||
      payload.action === 'create_independent_instance'
    ) {
      const result =
        payload.action === 'create_independent_instance'
          ? await service.createIndependentInstanceFromTemplate({
              tenantId: actor.tenantId,
              projectId,
              createdByActorId: actor.actorId,
              templateId: payload.templateId,
              displayName: payload.displayName,
              outputFormat: payload.outputFormat,
              systemPromptOverride: payload.systemPromptOverride,
              allowedToolsOverride: payload.allowedToolsOverride,
              defaultExecutionMode: payload.defaultExecutionMode,
              channelConfigured: payload.channelConfigured,
              eligibilityMissingReason: payload.eligibilityMissingReason,
              policyEpoch,
            })
          : await service.createBotFromTemplate({
              tenantId: actor.tenantId,
              projectId,
              createdByActorId: actor.actorId,
              templateId: payload.templateId,
              displayName: payload.displayName,
              outputFormat: payload.outputFormat,
              systemPromptOverride: payload.systemPromptOverride,
              allowedToolsOverride: payload.allowedToolsOverride,
              defaultExecutionMode: payload.defaultExecutionMode,
              channelConfigured: payload.channelConfigured,
              eligibilityMissingReason: payload.eligibilityMissingReason,
              policyEpoch,
            });

      const response = apiSuccessResponse({
        status: 201,
        requestId,
        operationId,
        etagVersion: result.instance.bot.activeVersionNumber,
        meta: buildDefaultMeta({
          policyEpoch,
          controlEpoch,
          allowedActions: ['authorize_agent', 'publish_revision', 'clone_agent'],
        }),
        data: {
          bot: result.instance,
          templateVersion: result.templateVersion,
          customerDataRead: result.customerDataRead,
          modelRequestSent: result.modelRequestSent,
        },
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
          status: 201,
          body: clonedBody,
          etagVersion: result.instance.bot.activeVersionNumber,
          createdAt: new Date().toISOString(),
        });
      }

      return response;
    }

    if (payload.action === 'create_blank') {
      const created = await service.createBlankBot({
        tenantId: actor.tenantId,
        projectId,
        createdByActorId: actor.actorId,
        displayName: payload.displayName,
        responsibility: payload.responsibility,
        outputFormat: payload.outputFormat,
        systemPrompt: payload.systemPrompt,
        allowedTools: payload.allowedTools,
        defaultExecutionMode: payload.defaultExecutionMode,
        channelConfigured: payload.channelConfigured,
        policyEpoch,
      });

      const response = apiSuccessResponse({
        status: 201,
        requestId,
        operationId,
        etagVersion: created.bot.activeVersionNumber,
        meta: buildDefaultMeta({
          policyEpoch,
          controlEpoch,
          allowedActions: ['authorize_agent', 'publish_revision', 'clone_agent'],
        }),
        data: {
          bot: created,
        },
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
          status: 201,
          body: clonedBody,
          etagVersion: created.bot.activeVersionNumber,
          createdAt: new Date().toISOString(),
        });
      }

      return response;
    }

    // confirm_natural_language_draft
    if (payload.action !== 'confirm_natural_language_draft') {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Unsupported agent creation action',
        requestId,
        operationId,
      });
    }

    if (payload.draft.tenantId !== actor.tenantId) {
      return uniformNotFoundResponse(requestId);
    }

    const savedBot = await service.confirmNaturalLanguageDraft({
      draft: {
        ...payload.draft,
        projectId,
      },
      confirmedByActorId: actor.actorId,
      displayName: payload.displayName,
      systemPrompt: payload.systemPrompt,
      outputFormat: payload.outputFormat,
      allowedTools: payload.allowedTools,
      defaultExecutionMode: payload.defaultExecutionMode,
      channelConfigured: payload.channelConfigured,
      policyEpoch,
    });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: savedBot.bot.activeVersionNumber,
      meta: buildDefaultMeta({
        policyEpoch,
        controlEpoch,
        allowedActions: ['authorize_agent', 'publish_revision', 'clone_agent'],
      }),
      data: {
        bot: savedBot,
      },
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
        status: 201,
        body: clonedBody,
        etagVersion: savedBot.bot.activeVersionNumber,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    return mapAgentErrorToResponse(err, requestId, operationId);
  }
}
