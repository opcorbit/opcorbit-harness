import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ExecutionModeSchema } from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  HabitMemoryScopeKindSchema,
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

const DesignateOutcomeBodySchema = z.object({
  action: z.literal('designate_outcome'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  sourceBotId: z.string().min(3).max(128),
  sourceKind: z.enum(['opportunity', 'release', 'conversation', 'work_node']),
  sourceId: z.string().min(3).max(128),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  resultBody: z.string().min(1).max(16000),
  status: z.enum(['draft', 'awaiting_confirmation', 'completed']).optional(),
  sourceLedgerSnapshot: z.record(z.string(), z.unknown()).optional(),
  mutateSourceLedger: z.boolean().optional(),
  conflateAsFollowUp: z.boolean().optional(),
  executionMode: ExecutionModeSchema.optional(),
  changeNote: z.string().max(400).optional(),
});

const CreateHabitMemoryBodySchema = z.object({
  action: z.literal('create_habit_memory'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  scopeKind: HabitMemoryScopeKindSchema,
  scopeId: z.string().min(3).max(128),
  sourceConversationId: z.string().min(4).max(128).optional(),
  title: z.string().min(1).max(160),
  habitInstructions: z.string().min(1).max(4000),
  authorizedBotIds: z.array(z.string().min(1).max(128)).min(1),
  executionMode: ExecutionModeSchema.optional(),
});

const SaveCollabTemplateBodySchema = z.object({
  action: z.literal('save_collab_template'),
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  sourceConversationId: z.string().min(4).max(128).optional(),
  name: z.string().min(1).max(160),
  description: z.string().min(1).max(1000),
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
    .min(1),
  sourceGrantIds: z.array(z.string()).optional(),
  sourceHistoryTurnIds: z.array(z.string()).optional(),
  sourceCredentialRefs: z.array(z.string()).optional(),
  sourceTranscriptExcerpt: z.string().nullable().optional(),
  retainPermissions: z.boolean().optional(),
  retainHistory: z.boolean().optional(),
  retainSecrets: z.boolean().optional(),
  autoStartOnSave: z.boolean().optional(),
  executionMode: ExecutionModeSchema.optional(),
});

const PostTemplatesCollabBodySchema = z.discriminatedUnion('action', [
  DesignateOutcomeBodySchema,
  CreateHabitMemoryBodySchema,
  SaveCollabTemplateBodySchema,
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
    message: err instanceof Error ? err.message : 'Invalid templates/collab request',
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
  const service = getTemplatesCollabService();
  const url = new URL(request.url);
  const botId = url.searchParams.get('botId')?.trim() || null;
  const queryProjectId = url.searchParams.get('projectId')?.trim() || null;
  const opportunityId = url.searchParams.get('opportunityId')?.trim() || null;
  const conversationId = url.searchParams.get('conversationId')?.trim() || null;

  if (queryProjectId && !runtime.policy.canAccessProject(actor, queryProjectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const scopedProjectIds = queryProjectId
    ? [queryProjectId]
    : actor.allowedProjectIds;

  const outcomes = service.listOutcomes(actor.tenantId, scopedProjectIds);
  const habitMemories =
    botId && scopedProjectIds[0]
      ? service.resolveHabitMemoriesForBot({
          tenantId: actor.tenantId,
          projectId: scopedProjectIds[0],
          botId,
          opportunityId,
          conversationId,
        })
      : service.listHabitMemories(actor.tenantId, scopedProjectIds);
  const collabTemplates = service.listCollaborationTemplates(
    actor.tenantId,
    scopedProjectIds,
  );
  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);

  return apiSuccessResponse({
    requestId,
    etagVersion: policyEpoch,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: [
        'designate_outcome',
        'create_habit_memory',
        'save_collab_template',
      ],
    }),
    data: {
      outcomes,
      habitMemories,
      collabTemplates,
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

  const parsed = PostTemplatesCollabBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid templates/collab payload',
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
      'Idempotency-Key header is required for templates/collab mutations',
      operationId,
    );
  }

  const scope = `knowledge:templates:post:${payload.action}`;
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

  const service = getTemplatesCollabService();
  try {
    let data: Record<string, unknown>;
    let etagVersion = 1;

    if (payload.action === 'designate_outcome') {
      const outcome = service.designateBotResultAsOutcome({
        tenantId: actor.tenantId,
        projectId,
        actorId: actor.actorId,
        sourceBotId: payload.sourceBotId,
        sourceKind: payload.sourceKind,
        sourceId: payload.sourceId,
        title: payload.title,
        summary: payload.summary,
        resultBody: payload.resultBody,
        status: payload.status,
        sourceLedgerSnapshot: payload.sourceLedgerSnapshot,
        mutateSourceLedger: payload.mutateSourceLedger,
        conflateAsFollowUp: payload.conflateAsFollowUp,
        executionMode: payload.executionMode,
        changeNote: payload.changeNote,
      });
      etagVersion = outcome.version;
      data = { outcome };
    } else if (payload.action === 'create_habit_memory') {
      const habitMemory = service.createScopedHabitMemory({
        tenantId: actor.tenantId,
        projectId,
        ownerActorId: actor.actorId,
        scopeKind: payload.scopeKind,
        scopeId: payload.scopeId,
        sourceConversationId: payload.sourceConversationId,
        title: payload.title,
        habitInstructions: payload.habitInstructions,
        authorizedBotIds: payload.authorizedBotIds,
        executionMode: payload.executionMode,
      });
      etagVersion = habitMemory.version;
      data = { habitMemory };
    } else {
      const collabTemplate = service.saveCollaborationTemplate({
        tenantId: actor.tenantId,
        projectId,
        actorId: actor.actorId,
        sourceConversationId: payload.sourceConversationId,
        name: payload.name,
        description: payload.description,
        steps: payload.steps,
        sourceGrantIds: payload.sourceGrantIds,
        sourceHistoryTurnIds: payload.sourceHistoryTurnIds,
        sourceCredentialRefs: payload.sourceCredentialRefs,
        sourceTranscriptExcerpt: payload.sourceTranscriptExcerpt,
        retainPermissions: payload.retainPermissions,
        retainHistory: payload.retainHistory,
        retainSecrets: payload.retainSecrets,
        autoStartOnSave: payload.autoStartOnSave,
        executionMode: payload.executionMode,
      });
      etagVersion = collabTemplate.version;
      data = { collabTemplate };
    }

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion,
      meta: buildDefaultMeta({
        policyEpoch,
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
      status: 201,
      body: clonedBody,
      etagVersion,
      createdAt: new Date().toISOString(),
    });

    return response;
  } catch (err) {
    return mapTemplatesError(err, requestId, operationId);
  }
}
