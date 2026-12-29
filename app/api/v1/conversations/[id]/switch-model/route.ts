import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ByosClientKindSchema,
  ExecutionModeSchema,
} from '@contracts/identity';
import {
  ConversationDomainError,
  ModelSwitchError,
  getModelSwitchCoordinator,
  getMultiTurnEngine,
} from '@/domain/conversations';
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
  requireAuthContext,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
  type StoredIdempotencyRecord,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const LeafUsageInputSchema = z.object({
  turnId: z.string().min(3).max(128),
  runId: z.string().min(3).max(128),
  turnIndex: z.number().int().positive(),
  versionNumber: z.number().int().positive().optional(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costCents: z.number().int().nonnegative().nullable().optional(),
  costStatus: z
    .enum([
      'verified',
      'byos_subscription_estimate',
      'n1x_local_zero_cloud',
      'pending_verification',
    ])
    .optional(),
});

const SwitchModelBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  targetModelId: z.string().min(2).max(120),
  executionMode: ExecutionModeSchema.optional(),
  byosClient: ByosClientKindSchema.optional(),
  connectionId: z.string().min(2).max(120).optional(),
  reauthConfirmed: z.boolean().default(false),
  isRerunExecution: z.boolean().default(false),
  expectedPolicyEpoch: z.number().int().positive().optional(),
  expectedControlEpoch: z.number().int().positive().optional(),
  requireTools: z.boolean().optional(),
  requireAttachments: z.boolean().optional(),
  requiredMaterialIds: z.array(z.string().min(1).max(128)).optional(),
  recordLeafReceipt: LeafUsageInputSchema.optional(),
});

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
  const thread = runtime.conversations.getConversation(
    actor.tenantId,
    actor.actorId,
    id,
  );
  if (!thread || !runtime.canAccessConversation(actor.actorId, thread)) {
    return uniformNotFoundResponse(requestId);
  }

  const coordinator = getModelSwitchCoordinator(runtime.conversations);
  // P0-B: Read-only projection from authoritative thread — ZERO side-effect mutation of coordinator cache!
  const activeSelection = coordinator.getReadOnlyActiveSelectionForThread({
    conversationId: thread.conversationId,
    executionMode: thread.executionMode,
    modelId: thread.selectedModelId,
    byosClient: thread.byosClient,
  });

  return apiSuccessResponse({
    requestId,
    etagVersion: thread.version,
    meta: buildDefaultMeta({
      workRev: thread.version,
      policyEpoch: thread.policyEpoch,
      controlEpoch: thread.controlEpoch,
      allowedActions: ['switch_model', 'reopen_conversation', 'send_message'],
    }),
    data: {
      conversationId: thread.conversationId,
      activeSelection,
      switchHistory: coordinator.getSwitchHistory(thread.conversationId),
      leafReceipts: coordinator.getLeafReceipts(thread.conversationId),
      usageByModel: coordinator.summarizeUsageByModel(thread.conversationId),
      preSelectZeroCall: true,
      modelCallsExecuted: 0,
    },
  });
}

type PreparedSwitchReceipt = {
  wireBody: string;
  body: StoredIdempotencyRecord['body'];
  init: { status: number; statusText: string; headers: Headers };
};

async function prepareSwitchReceipt(
  params: Parameters<typeof apiSuccessResponse>[0],
): Promise<PreparedSwitchReceipt> {
  // Consume the draft once and keep the rendered JSON separate from the response stream.
  const draft = apiSuccessResponse(params);
  const wireBody = await draft.text();
  return {
    wireBody,
    body: JSON.parse(wireBody) as StoredIdempotencyRecord['body'],
    init: {
      status: draft.status,
      statusText: draft.statusText,
      headers: new Headers(draft.headers),
    },
  };
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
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
  const { actor, session } = auth.context;

  // P0-4: Parse JSON body FIRST, then enforce fresh session + project/opportunity access!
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

  const parsed = SwitchModelBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid switch-model payload',
      requestId,
    });
  }

  if (!session || !runtime.getActiveSession(session.sessionId)) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Session is revoked or expired',
      requestId,
      clearClientCache: true,
    });
  }

  const thread = runtime.conversations.getConversation(
    actor.tenantId,
    actor.actorId,
    id,
  );
  if (!thread || !runtime.canAccessConversation(actor.actorId, thread)) {
    return uniformNotFoundResponse(requestId);
  }

  const operationId = extractOperationId(request, parsed.data.operationId);
  if (!operationId) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'operationId is required (via body.operationId or x-operation-id header)',
      requestId,
    });
  }

  const idempotencyKey = extractIdempotencyKey(request);

  // D04: Validate mandatory strong If-Match format BEFORE idempotency replay!
  const ifMatch = parseIfMatchVersion(request.headers.get('if-match'));
  if (ifMatch.state === 'missing') {
    return preconditionRequiredResponse(
      requestId,
      `If-Match header is required (expected "v${thread.version}")`,
      operationId,
    );
  }
  if (ifMatch.state === 'invalid') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: 'Malformed If-Match version header',
      requestId,
      operationId,
    });
  }

  const scope = `conversation:${id}:switch-model:post`;
  const paramsHash = computeCanonicalParamsHash({
    conversationId: id,
    targetModelId: parsed.data.targetModelId,
    executionMode: parsed.data.executionMode ?? null,
    byosClient: parsed.data.byosClient ?? null,
    connectionId: parsed.data.connectionId ?? null,
    reauthConfirmed: parsed.data.reauthConfirmed,
    isRerunExecution: parsed.data.isRerunExecution,
    recordLeafReceipt: parsed.data.recordLeafReceipt ?? null,
  });

  // Fail fast with 409 if a turn is currently executing on this thread (avoid queueing behind BYOS turn!)
  if (runtime.conversations.isConversationInFlight(id)) {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: 'Model switch conflict (CONVERSATION_IN_FLIGHT_CONFLICT)',
      requestId,
      operationId,
    });
  }

  // Codex P1-07 + Grok P1-2 + Consensus P1-B: Hold per-conversation mutex across the ENTIRE operation
  // (idempotency replay -> authoritative version check -> domain staging -> single PG18 TX -> publish)
  return await runtime.withConversationLock(id, async () => {
    if (idempotencyKey) {
      const existingIdem = runtime.checkIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
      });
      if (existingIdem.kind === 'version_mismatch') {
        return apiErrorResponse({
          status: 412,
          code: 'PRECONDITION_VERSION_MISMATCH',
          message: existingIdem.reason,
          requestId,
          operationId,
        });
      }
      if (existingIdem.kind === 'conflict') {
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: existingIdem.reason,
          requestId,
          operationId,
        });
      }
      if (existingIdem.kind === 'replay') {
        return NextResponse.json(existingIdem.record.body, {
          status: existingIdem.record.status,
          headers: {
            'Cache-Control': 'no-store',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
            ...(existingIdem.record.etagVersion !== undefined
              ? { ETag: `"v${existingIdem.record.etagVersion}"` }
              : {}),
          },
        });
      }
    }

    const lockedThread = runtime.conversations.getConversation(
      actor.tenantId,
      actor.actorId,
      id,
    );
    if (!lockedThread || !runtime.canAccessConversation(actor.actorId, lockedThread)) {
      return uniformNotFoundResponse(requestId);
    }
    if (ifMatch.version !== lockedThread.version) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected "v${lockedThread.version}"`,
        requestId,
        operationId,
      });
    }

    if (!idempotencyKey) {
      return idempotencyKeyRequiredResponse(
        requestId,
        'Idempotency-Key header is required for switch-model mutations',
        operationId,
      );
    }

    // D04: Atomically reserve idempotency key + operationId BEFORE side effects!
    const reserved = runtime.reserveIdempotencyInFlight({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      scope,
      idempotencyKey,
      operationId,
      paramsHash,
      expectedVersion: ifMatch.version,
    });
    if (reserved.kind === 'version_mismatch') {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: reserved.reason,
        requestId,
        operationId,
      });
    }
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

    const coordinator = getModelSwitchCoordinator(runtime.conversations);
    const engine = getMultiTurnEngine(runtime.conversations);
    engine.hydrateFromThread(lockedThread);

    const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
    const controlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      lockedThread.opportunityId,
    );
    const boundGuard = runtime.createBoundConversationGuard({
      actorId: actor.actorId,
      sessionId: session.sessionId,
      thread: lockedThread,
    });

    // Codex P1-07: Full snapshot of thread + coordinator + multiturn engine before mutation
    const coordinatorSnapshot = coordinator.captureConversationSnapshot(id);
    const engineSnapshot = engine.captureSessionSnapshot(id);
    const fullThreadSnapshot =
      runtime.conversations.captureFullThreadSnapshot(id);

    try {
      const preGuard = boundGuard.checkSync();
      if (preGuard.revoked || preGuard.heartbeatExpired) {
        throw new ConversationDomainError(
          'CONTROL_EPOCH_REVOKED',
          preGuard.reason ?? 'Model switch blocked by control-plane revocation',
          409,
        );
      }

      if (runtime.conversations.isConversationInFlight(id)) {
        throw new ConversationDomainError(
          'CONVERSATION_IN_FLIGHT_CONFLICT',
          'Cannot switch model while a turn is in flight',
          409,
        );
      }

      const sessionAuthorizedMode =
        runtime.getExplicitSessionAuthorizedExecutionMode(session.sessionId);

      // Attempt 4 Point 7 (Codex R4 B5 + Grok R4 P2-3): Stage coordinator switch WITHOUT mutating
      // live `coordinator.switchHistory` BEFORE `preSelectExecutionModeAsync` awaits `INSERT INTO audit_events`
      // or BEFORE PG18 COMMIT!
      const switched = coordinator.switchModel({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        actorRole: actor.role,
        conversationId: id,
        operationId,
        targetModelId: parsed.data.targetModelId,
        targetExecutionMode: parsed.data.executionMode,
        targetByosClient: parsed.data.byosClient,
        targetConnectionId: parsed.data.connectionId,
        reauthConfirmed: parsed.data.reauthConfirmed,
        isRerunExecution: parsed.data.isRerunExecution,
        sessionAuthorizedMode,
        requireTools: parsed.data.requireTools,
        requireAttachments: parsed.data.requireAttachments,
        requiredMaterialIds: parsed.data.requiredMaterialIds,
        currentExecutionMode: lockedThread.executionMode,
        currentModelId: lockedThread.selectedModelId,
        currentByosClient: lockedThread.byosClient,
        policyEpoch,
        controlEpoch,
        expectedPolicyEpoch: parsed.data.expectedPolicyEpoch,
        expectedControlEpoch: parsed.data.expectedControlEpoch,
        stageOnly: true,
      });

      const synced = await runtime.conversations.preSelectExecutionModeAsync({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        conversationId: id,
        executionMode: switched.activeSelection.executionMode,
        byosClient: switched.activeSelection.byosClient ?? undefined,
        selectedModelId: switched.activeSelection.modelId,
        reauthConfirmed: parsed.data.reauthConfirmed,
        expectedVersion: ifMatch.version,
        boundRevocationCheckSync: boundGuard.checkSync,
        abortSignal: request.signal,
        stageOnly: true,
      });

      if (!runtime.canAccessConversation(actor.actorId, synced.thread)) {
        releaseInFlight();
        return uniformNotFoundResponse(requestId);
      }

      let recordedLeafReceipt = null;
      if (parsed.data.recordLeafReceipt) {
        recordedLeafReceipt = coordinator.recordLeafTurnReceipt({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          conversationId: id,
          turnId: parsed.data.recordLeafReceipt.turnId,
          runId: parsed.data.recordLeafReceipt.runId,
          leafOperationId: operationId,
          turnIndex: parsed.data.recordLeafReceipt.turnIndex,
          versionNumber: parsed.data.recordLeafReceipt.versionNumber,
          modelId: switched.activeSelection.modelId,
          executionMode: switched.activeSelection.executionMode,
          byosClient: switched.activeSelection.byosClient,
          connectionId: switched.activeSelection.connectionId,
          providerId: switched.activeSelection.providerId,
          inputTokens: parsed.data.recordLeafReceipt.inputTokens,
          outputTokens: parsed.data.recordLeafReceipt.outputTokens,
          costCents: parsed.data.recordLeafReceipt.costCents,
          costStatus: parsed.data.recordLeafReceipt.costStatus,
          policyEpoch,
          controlEpoch,
          stageOnly: true,
        });
      }

      const stagedSwitchHistory = switched.switchHistory;
      const stagedLeafReceipts = recordedLeafReceipt
        ? [...coordinator.getLeafReceipts(id), recordedLeafReceipt]
        : coordinator.getLeafReceipts(id);
      const stagedUsageByModel =
        coordinator.summarizeUsageFromReceipts(stagedLeafReceipts);
      const stagedPreservedSnapshots = engine.getPreservedSnapshots(id);

      const receipt = await prepareSwitchReceipt({
        status: 200,
        requestId,
        operationId,
        etagVersion: synced.thread.version,
        meta: buildDefaultMeta({
          workRev: synced.thread.version,
          policyEpoch,
          controlEpoch,
          allowedActions: ['switch_model', 'send_message', 'reopen_conversation'],
        }),
        data: {
          conversation: synced.thread,
          switchEvent: switched.switchEvent,
          activeSelection: switched.activeSelection,
          modePolicy: switched.modePolicy,
          auditEvent: synced.auditEvent,
          preSelectZeroCall: switched.preSelectZeroCall,
          preSelectOutboundCalls: switched.preSelectOutboundCalls,
          modelCallsExecuted: switched.modelCallsExecuted,
          switchHistory: stagedSwitchHistory,
          recordedLeafReceipt,
          leafReceipts: stagedLeafReceipts,
          usageByModel: stagedUsageByModel,
        },
      });

      const idemRec = {
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
        outcomeStatus: 'completed' as const,
        status: receipt.init.status,
        body: receipt.body,
        etagVersion: synced.thread.version,
        createdAt: new Date().toISOString(),
      };

      // Single atomic PG18 TX while holding per-conversation lock!
      let pgReplayBody: Record<string, unknown> | null = null;
      let pgReplayStatus = 200;
      let pgReplayEtag: number | undefined;
      await withCorePersistenceTransaction(runtime, async (tx) => {
        const pgRes = await tx.reserveIdempotencyInFlight({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: ifMatch.version,
          createdAt: idemRec.createdAt,
        });
        if (pgRes.kind === 'replay') {
          pgReplayBody = pgRes.record.body;
          pgReplayStatus = pgRes.record.status;
          pgReplayEtag = pgRes.record.etagVersion;
          return;
        }
        await tx.upsertConversation(synced.thread, {
          expectedPreviousVersion: ifMatch.version,
          switchHistory: stagedSwitchHistory,
          leafReceipts: stagedLeafReceipts,
          preservedSnapshots: stagedPreservedSnapshots,
        });
        await tx.finalizeIdempotency(idemRec);
      });

      if (pgReplayBody !== null) {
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

      // Publish committed thread + coordinator state into live memory ONLY AFTER PG18 COMMIT!
      runtime.conversations.publishThread(synced.thread);
      coordinator.publishStagedSwitch(id, {
        activeSelection: switched.activeSelection,
        switchEvent: switched.switchEvent,
        leafReceipt: recordedLeafReceipt,
      });
      runtime.recordIdempotency(idemRec);
      return new NextResponse(receipt.wireBody, receipt.init);
    } catch (err) {
      // Codex P1-07: Restore FULL thread + coordinator + engine snapshot under lock!
      runtime.conversations.restoreFullThreadSnapshot(id, fullThreadSnapshot);
      coordinator.restoreConversationSnapshot(id, coordinatorSnapshot);
      engine.restoreSessionSnapshot(id, engineSnapshot);
      releaseInFlight();

      const mappedCore = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
      if (mappedCore) return mappedCore;

      const domainErr = err instanceof ConversationDomainError ? err : null;
      const switchErr = err instanceof ModelSwitchError ? err : null;
      const errCode = domainErr?.code ?? switchErr?.code ?? '';

      if (
        errCode === 'CONVERSATION_NOT_FOUND' ||
        (errCode === 'CONTROL_EPOCH_REVOKED' &&
          !runtime.canAccessConversation(actor.actorId, lockedThread))
      ) {
        return uniformNotFoundResponse(requestId);
      }
      if (
        errCode === 'FORBIDDEN_ROLE_CHANNEL_ESCALATION' ||
        errCode === 'BYOS_CLIENT_ESCALATION_FORBIDDEN' ||
        errCode === 'BYOS_CHANNEL_ESCALATION_FORBIDDEN' ||
        errCode === 'BYOS_CHANNEL_EXECUTION_FORBIDDEN' ||
        errCode === 'SESSION_CHANNEL_ESCALATION_FORBIDDEN' ||
        errCode === 'EPOCH_AUTHORIZATION_FORBIDDEN' ||
        errCode === 'MODEL_NOT_AUTHORIZED' ||
        errCode === 'MISSING_REQUIRED_MATERIALS' ||
        switchErr?.status === 403
      ) {
        return apiErrorResponse({
          status: 403,
          code: 'FORBIDDEN_ACTION',
          message: `${errCode || 'FORBIDDEN_CHANNEL_ESCALATION'}: Model switch or channel escalation rejected fail-closed`,
          requestId,
          operationId,
        });
      }
      if (errCode === 'CONTROL_EPOCH_REVOKED') {
        return apiErrorResponse({
          status: 409,
          code: 'CONTROL_EPOCH_STALE',
          message: 'Model switch terminated by control-plane revocation',
          requestId,
          operationId,
          clearClientCache: true,
        });
      }
      if (errCode === 'PRECONDITION_VERSION_MISMATCH') {
        return apiErrorResponse({
          status: 412,
          code: 'PRECONDITION_VERSION_MISMATCH',
          message: 'Conversation version mismatch; reload latest state and retry',
          requestId,
          operationId,
        });
      }
      if (
        errCode === 'EXPLICIT_REAUTH_REQUIRED' ||
        errCode === 'CONVERSATION_IN_FLIGHT_CONFLICT' ||
        errCode === 'CONVERSATION_VERSION_CONFLICT' ||
        errCode === 'TURN_ABORTED'
      ) {
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: `Model switch conflict (${errCode})`,
          requestId,
          operationId,
        });
      }
      if (
        errCode === 'MODEL_UNAVAILABLE' ||
        errCode === 'SILENT_FALLBACK_FORBIDDEN' ||
        errCode === 'AUDIT_PERSISTENCE_FAILED' ||
        errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE'
      ) {
        return apiErrorResponse({
          status: 503,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message:
            errCode === 'AUDIT_PERSISTENCE_FAILED' ||
            errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE'
              ? 'Required execution audit persistence unavailable or failed'
              : 'Requested model or channel is unavailable (no silent fallback)',
          requestId,
          operationId,
        });
      }
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Model switch failed (sanitized)',
        requestId,
        operationId,
      });
    }
  });
}
