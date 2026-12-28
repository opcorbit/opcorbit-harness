import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AgentDomainError,
  getAgentLifecycleService,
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
  idempotencyKeyRequiredResponse,
  parseIfMatchVersion,
  requireAuthContext,
  uniformNotFoundResponse,
} from '@/http';

export const dynamic = 'force-dynamic';

const CloneAgentBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  targetProjectId: z.string().min(3).max(64).optional(),
  newDisplayName: z.string().min(1).max(120),
  stripPermissions: z.boolean().optional(),
  stripConversationHistory: z.boolean().optional(),
  stripCredentialsAndTokens: z.boolean().optional(),
  copiedGrantIds: z.array(z.unknown()).optional(),
  copiedHistoryTurnIds: z.array(z.unknown()).optional(),
  copiedCredentialRefs: z.array(z.unknown()).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  const runtime = getRuntimeState();
  const auth = requireAuthContext(request, requestId, runtime);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const { actor } = auth.context;
  const service = getAgentLifecycleService();

  const source = await service.getBot(actor.tenantId, id);
  if (
    !source ||
    !runtime.policy.canAccessProject(actor, source.bot.projectId)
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

  const parsed = CloneAgentBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid clone payload',
      requestId,
    });
  }

  const targetProjectId =
    parsed.data.targetProjectId ?? actor.allowedProjectIds[0] ?? source.bot.projectId;
  if (!runtime.policy.canAccessProject(actor, targetProjectId)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }

  // P1 Dual-Lock: Mandatory If-Match (412 on missing or mismatched source activeVersionNumber)
  const parsedIfMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (
    parsedIfMatch.state !== 'valid' ||
    parsedIfMatch.version !== source.bot.activeVersionNumber
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${source.bot.activeVersionNumber}"`,
      requestId,
      operationId,
    });
  }
  const scope = `agents:${id}:clone`;
  const paramsHash = computeCanonicalParamsHash({
    sourceBotId: id,
    targetProjectId,
    newDisplayName: parsed.data.newDisplayName,
    copiedGrantIds: parsed.data.copiedGrantIds ?? [],
    copiedHistoryTurnIds: parsed.data.copiedHistoryTurnIds ?? [],
    copiedCredentialRefs: parsed.data.copiedCredentialRefs ?? [],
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

  try {
    const result = await service.cloneBotZeroInheritance({
      sourceBotId: id,
      sourceTenantId: actor.tenantId,
      targetTenantId: actor.tenantId,
      targetProjectId,
      requestedByActorId: actor.actorId,
      newDisplayName: parsed.data.newDisplayName,
      stripPermissions: parsed.data.stripPermissions,
      stripConversationHistory: parsed.data.stripConversationHistory,
      stripCredentialsAndTokens: parsed.data.stripCredentialsAndTokens,
      copiedGrantIds: parsed.data.copiedGrantIds,
      copiedHistoryTurnIds: parsed.data.copiedHistoryTurnIds,
      copiedCredentialRefs: parsed.data.copiedCredentialRefs,
    });

    const response = apiSuccessResponse({
      status: 201,
      requestId,
      operationId,
      etagVersion: result.clonedBot.bot.activeVersionNumber,
      meta: buildDefaultMeta({
        policyEpoch: result.clonedBot.bot.policyEpoch,
        controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
        allowedActions: ['authorize_agent', 'publish_revision'],
      }),
      data: {
        clonedBot: result.clonedBot,
        sourceBotId: result.sourceBotId,
        sourceRevisionId: result.sourceRevisionId,
        inheritedPermissionsCount: result.inheritedPermissionsCount,
        inheritedHistoryCount: result.inheritedHistoryCount,
        inheritedCredentialsCount: result.inheritedCredentialsCount,
        inheritedCustomerInstructionsCount:
          result.inheritedCustomerInstructionsCount,
        inheritedLinkedOpportunitiesCount:
          result.inheritedLinkedOpportunitiesCount,
        requiresFreshAuthorization: result.requiresFreshAuthorization,
        provenanceBadge: result.provenanceBadge,
        strippedSummary: result.strippedSummary,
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
        etagVersion: result.clonedBot.bot.activeVersionNumber,
        createdAt: new Date().toISOString(),
      });
    }

    return response;
  } catch (err) {
    if (err instanceof AgentDomainError) {
      if (err.httpStatus === 404) {
        return uniformNotFoundResponse(requestId);
      }
      const code =
        err.httpStatus === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : err.httpStatus === 403
            ? 'FORBIDDEN_ACTION'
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
      message: err instanceof Error ? err.message : 'Clone failed',
      requestId,
      operationId,
    });
  }
}
