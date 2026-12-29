import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ByosClientKindSchema,
  ExecutionModeSchema,
} from '@contracts/identity';
import { ConversationDomainError } from '@/domain/conversations';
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
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
  type StoredIdempotencyRecord,
} from '@/http';
import { idempotencyKeyRequiredResponse } from '@/http/errors';

export const dynamic = 'force-dynamic';

const CreateConversationBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  projectId: z.string().min(3).max(64).optional(),
  opportunityId: z.string().min(3).max(64).nullable().optional(),
  botId: z.string().min(2).max(64).default('bot_main_assistant'),
  title: z.string().min(1).max(160).default('主助手工作对话'),
  executionMode: ExecutionModeSchema.optional(),
  byosClient: ByosClientKindSchema.optional(),
  selectedModelId: z.string().min(2).max(120).optional(),
});

const ConversationReceiptBodySchema = z.record(z.string(), z.unknown());

type PreparedConversationReceipt = Readonly<{
  record: Readonly<Pick<StoredIdempotencyRecord, 'status' | 'body'>>;
  respond: () => NextResponse;
}>;

async function prepareConversationReceipt<TData>(
  params: Parameters<typeof apiSuccessResponse<TData>>[0],
): Promise<PreparedConversationReceipt> {
  const response = apiSuccessResponse(params);
  const { status, statusText, headers } = response;
  const json = await response.text();
  const body = ConversationReceiptBodySchema.parse(JSON.parse(json));

  // Persist the same JSON as the first receipt, whose stream is created after commit.
  return {
    record: { status, body },
    respond: () => new NextResponse(json, { status, statusText, headers }),
  };
}

export async function GET(request: Request) {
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

  const { actor } = auth.context;
  const url = new URL(request.url);
  const botId = url.searchParams.get('botId')?.trim() || undefined;

  // P0-4: Filter conversation list strictly by fresh project & opportunity authorization,
  // and compute `count` strictly from the authorized visible list!
  const conversations = runtime.conversations
    .listConversations(actor.tenantId, actor.actorId, botId)
    .filter((conv) => runtime.canAccessConversation(actor.actorId, conv));

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch: runtime.controlPlane.getControlEpoch(actor.tenantId, null),
      allowedActions: ['create_conversation', 'preselect_mode'],
    }),
    data: {
      conversations,
      count: conversations.length,
    },
  });
}

export async function POST(request: Request) {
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

  const { actor: initialActor, session } = auth.context;

  // P0-A: Parse JSON body FIRST, then re-verify fresh session, actor, project, and opportunity access!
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

  const parsed = CreateConversationBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid conversation creation payload',
      requestId,
    });
  }

  const activeSession = session
    ? runtime.getActiveSession(session.sessionId)
    : null;
  if (!activeSession || activeSession.actor.actorId !== initialActor.actorId) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Session is revoked or expired',
      requestId,
      clearClientCache: true,
    });
  }
  const actor = activeSession.actor;

  // P2-7: When opportunityId is provided and projectId is omitted, derive projectId from the
  // authorized opportunity; if BOTH are provided and conflict, reject BEFORE creating!
  let derivedOpportunityProjectId: string | null = null;
  if (parsed.data.opportunityId) {
    const opp = runtime.getAuthorizedOpportunity(actor, parsed.data.opportunityId);
    if (!opp) {
      return uniformNotFoundResponse(requestId);
    }
    derivedOpportunityProjectId = opp.projectId;
  }

  const projectId =
    parsed.data.projectId ??
    derivedOpportunityProjectId ??
    actor.allowedProjectIds[0];
  if (!projectId || !runtime.policy.canAccessProject(actor, projectId)) {
    return uniformNotFoundResponse(requestId);
  }
  if (
    derivedOpportunityProjectId &&
    derivedOpportunityProjectId !== projectId
  ) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7 + D04: Mandatory Idempotency-Key on POST /api/v1/conversations
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required to create a conversation',
      operationId,
    );
  }

  const scope = `conversations:post:${projectId}`;
  const paramsHash = computeCanonicalParamsHash({
    projectId,
    opportunityId: parsed.data.opportunityId ?? null,
    botId: parsed.data.botId,
    title: parsed.data.title,
    executionMode: parsed.data.executionMode ?? runtime.tenant.defaultExecutionMode,
    byosClient: parsed.data.byosClient ?? null,
    selectedModelId: parsed.data.selectedModelId ?? null,
  });

  // D04: Atomic in-flight reservation BEFORE any side effect (prevents concurrent duplicate create)!
  const reserved = runtime.reserveIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
  });

  if (reserved.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: reserved.reason,
      requestId,
      operationId,
    });
  }

  if (reserved.kind === 'replay') {
    return NextResponse.json(reserved.record.body, {
      status: reserved.record.status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Idempotency-Replayed': 'true',
        'x-request-id': requestId,
        ...(reserved.record.etagVersion !== undefined
          ? { ETag: `"v${reserved.record.etagVersion}"` }
          : {}),
      },
    });
  }

  const releaseInFlight = () => {
    runtime.releaseIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
    });
  };

  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(
    actor.tenantId,
    parsed.data.opportunityId ?? null,
  );
  const boundGuard = runtime.createBoundConversationGuard({
    actorId: actor.actorId,
    sessionId: activeSession.session.sessionId,
    thread: {
      tenantId: actor.tenantId,
      projectId,
      opportunityId: parsed.data.opportunityId ?? null,
    },
  });

  try {
    // Consensus P1-B (Codex B5 + Grok P1-2): Stage thread WITHOUT inserting into live `threads`
    // Map until PG18 COMMIT succeeds (zero uncommitted visibility during paused INSERT or 503)!
    const created = await runtime.conversations.createConversationAsync({
      tenantId: actor.tenantId,
      projectId,
      opportunityId: parsed.data.opportunityId ?? null,
      actorId: actor.actorId,
      botId: parsed.data.botId,
      title: parsed.data.title,
      executionMode: parsed.data.executionMode ?? runtime.tenant.defaultExecutionMode,
      byosClient: parsed.data.byosClient,
      selectedModelId: parsed.data.selectedModelId,
      policyEpoch,
      controlEpoch,
      operationId,
      sessionId: activeSession.session.sessionId,
      abortSignal: request.signal,
      boundRevocationCheckSync: boundGuard.checkSync,
      stageOnly: true,
    });

    if (!runtime.canAccessConversation(actor.actorId, created.thread)) {
      releaseInFlight();
      return uniformNotFoundResponse(requestId);
    }

    const receipt = await prepareConversationReceipt({
      status: 201,
      requestId,
      operationId,
      etagVersion: created.thread.version,
      meta: buildDefaultMeta({
        workRev: created.thread.version,
        policyEpoch,
        controlEpoch,
        allowedActions: ['preselect_mode', 'send_message'],
      }),
      data: {
        conversation: created.thread,
        preSelectZeroCall: created.preSelectZeroCall,
        modelCallsExecuted: created.modelCallsExecuted,
        modePolicy: created.thread.modePolicy,
      },
    });

    const idemRec = {
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      outcomeStatus: 'completed',
      ...receipt.record,
      etagVersion: created.thread.version,
      createdAt: new Date().toISOString(),
    } satisfies StoredIdempotencyRecord;

    // Grok P1-2: Single PG18 transaction for conversation create + idempotency!
    let pgReplayBody: Record<string, unknown> | null = null;
    let pgReplayStatus = 201;
    let pgReplayEtag: number | undefined;
    try {
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          createdAt: idemRec.createdAt,
        });
        if (pgRes.kind === 'replay') {
          pgReplayBody = pgRes.record.body;
          pgReplayStatus = pgRes.record.status;
          pgReplayEtag = pgRes.record.etagVersion;
          return;
        }
        await tx.upsertConversation(created.thread, { isCreate: true });
        await tx.finalizeIdempotency(idemRec);
      });
    } catch (pgErr) {
      runtime.conversations.removeThreadIfUncommitted(
        created.thread.conversationId,
      );
      releaseInFlight();
      const mapped = mapCorePersistenceErrorToResponse(
        pgErr,
        requestId,
        operationId,
      );
      if (mapped) return mapped;
      throw pgErr;
    }

    if (pgReplayBody !== null) {
      runtime.conversations.removeThreadIfUncommitted(
        created.thread.conversationId,
      );
      releaseInFlight();
      return NextResponse.json(pgReplayBody, {
        status: pgReplayStatus,
        headers: {
          'Cache-Control': 'no-store',
          'X-Idempotency-Replayed': 'true',
          'x-request-id': requestId,
          ...(pgReplayEtag !== undefined ? { ETag: `"v${pgReplayEtag}"` } : {}),
        },
      });
    }

    // Publish staged thread into live `threads` Map ONLY AFTER PG18 COMMIT succeeded!
    runtime.conversations.publishThread(created.thread);
    runtime.recordIdempotency(idemRec);
    return receipt.respond();
  } catch (err) {
    releaseInFlight();
    const domainErr = err instanceof ConversationDomainError ? err : null;
    if (domainErr?.code === 'CONTROL_EPOCH_REVOKED') {
      // Distinguish access revocation (404) vs control-plane epoch revocation (409)
      if (
        !runtime.canAccessConversation(actor.actorId, {
          tenantId: actor.tenantId,
          projectId,
          opportunityId: parsed.data.opportunityId ?? null,
        })
      ) {
        return uniformNotFoundResponse(requestId);
      }
      return apiErrorResponse({
        status: 409,
        code: 'CONTROL_EPOCH_STALE',
        message: 'Conversation creation terminated by control-plane revocation',
        requestId,
        operationId,
        clearClientCache: true,
      });
    }
    if (domainErr?.code === 'TURN_ABORTED') {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: 'Conversation creation aborted by client request',
        requestId,
        operationId,
      });
    }
    const reasonCode =
      domainErr?.code === 'AUDIT_PERSISTENCE_UNAVAILABLE'
        ? 'AUDIT_PERSISTENCE_UNAVAILABLE'
        : 'AUDIT_PERSISTENCE_FAILED';
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        reasonCode === 'AUDIT_PERSISTENCE_UNAVAILABLE'
          ? 'Required durable audit persistence unavailable in serving mode'
          : 'Conversation lifecycle audit persistence failed',
      requestId,
      operationId,
      headers: { 'x-opcorbit-error-reason': reasonCode },
    });
  }
}
