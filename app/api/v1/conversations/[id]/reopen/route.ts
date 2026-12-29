import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ByosClientKindSchema,
  ExecutionModeSchema,
} from '@contracts/identity';
import {
  ConversationDomainError,
  ModelSwitchError,
  MultiTurnError,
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
  type StoredIdempotencyRecord,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const ReopenBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  mode: z
    .enum(['reopen_thread', 'rerun_turn_with_model', 'resume_from_human_pause'])
    .default('reopen_thread'),
  reason: z.string().min(2).max(400),
  preservePreviousVersion: z.literal(true).default(true),
  targetTurnId: z.string().min(3).max(128).optional(),
  targetModelId: z.string().min(2).max(120).optional(),
  targetExecutionMode: ExecutionModeSchema.optional(),
  targetByosClient: ByosClientKindSchema.optional(),
  reauthConfirmed: z.boolean().default(false),
  expectedPolicyEpoch: z.number().int().positive().optional(),
  expectedControlEpoch: z.number().int().positive().optional(),
  includePreviousAnswerInRerun: z.boolean().default(false),
  currentSourceMaterialVersion: z.number().int().positive().optional(),
  containsSideEffectReplay: z.boolean().default(false),
  questionId: z.string().min(3).max(128).optional(),
  selectedOptionId: z.string().min(1).max(128).nullable().optional(),
  answerText: z.string().max(4000).nullable().optional(),
  deviceLabel: z.string().min(2).max(64).optional(),
});

type PreparedReopenReceipt = Pick<StoredIdempotencyRecord, 'status' | 'body'> & {
  json: string;
  headers: Headers;
};

async function prepareReopenReceipt(
  params: Parameters<typeof apiSuccessResponse>[0],
): Promise<PreparedReopenReceipt> {
  const formatted = apiSuccessResponse(params);
  const json = await formatted.text();
  return {
    json,
    body: JSON.parse(json) as StoredIdempotencyRecord['body'],
    status: formatted.status,
    headers: formatted.headers,
  };
}

export async function POST(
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
  const { actor, session } = auth.context;

  // P0-4: Read JSON body FIRST, then enforce fresh session + project/opportunity authorization!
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

  const parsed = ReopenBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid reopen payload',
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

  const scope = `conversation:${id}:reopen:post`;
  const paramsHash = computeCanonicalParamsHash({
    conversationId: id,
    mode: parsed.data.mode,
    reason: parsed.data.reason,
    targetTurnId: parsed.data.targetTurnId ?? null,
    targetModelId: parsed.data.targetModelId ?? null,
    targetExecutionMode: parsed.data.targetExecutionMode ?? null,
    targetByosClient: parsed.data.targetByosClient ?? null,
    reauthConfirmed: parsed.data.reauthConfirmed,
    includePreviousAnswerInRerun: parsed.data.includePreviousAnswerInRerun,
    containsSideEffectReplay: parsed.data.containsSideEffectReplay,
    questionId: parsed.data.questionId ?? null,
    selectedOptionId: parsed.data.selectedOptionId ?? null,
    answerText: parsed.data.answerText ?? null,
  });

  // Codex P1-07 + Grok P1-2 + Consensus P1-B: Hold per-conversation mutex across the ENTIRE reopen operation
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
        const corrHeaders: Record<string, string> = {};
        if (existingIdem.record?.runId) {
          corrHeaders['x-opcorbit-run-id'] = existingIdem.record.runId;
        }
        if (existingIdem.record?.auditEventId) {
          corrHeaders['x-opcorbit-audit-event-id'] = existingIdem.record.auditEventId;
        }
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: existingIdem.reason,
          requestId,
          operationId,
          headers: corrHeaders,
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
        'Idempotency-Key header is required for conversation reopen mutations',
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

    const recordDurableFailureOutcome = (err: unknown) => {
      const domainErr = err instanceof ConversationDomainError ? err : null;
      const errCode = domainErr?.code ?? '';
      const isUnknown =
        errCode === 'BYOS_EXECUTION_TIMEOUT' ||
        errCode === 'TURN_ABORTED' ||
        domainErr?.terminalStatus === 'timed_out' ||
        domainErr?.terminalStatus === 'aborted';
      runtime.recordIdempotency({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        scope,
        idempotencyKey,
        operationId,
        paramsHash,
        expectedVersion: ifMatch.version,
        outcomeStatus: isUnknown ? 'outcome_unknown' : 'failed',
        runId: domainErr?.runId ?? null,
        auditEventId: domainErr?.auditEventId ?? null,
        status: isUnknown ? 504 : 503,
        body: {
          ok: false,
          code: isUnknown
            ? 'IDEMPOTENCY_OUTCOME_UNKNOWN'
            : 'IDEMPOTENCY_PREVIOUSLY_FAILED',
          runId: domainErr?.runId ?? null,
          auditEventId: domainErr?.auditEventId ?? null,
        },
        createdAt: new Date().toISOString(),
      });
    };

    const engine = getMultiTurnEngine(runtime.conversations);
    const coordinator = getModelSwitchCoordinator(runtime.conversations);
    engine.hydrateFromThread(lockedThread);

    const coordinatorSnapshot = coordinator.captureConversationSnapshot(id);
    const engineSnapshot = engine.captureSessionSnapshot(id);
    const fullThreadSnapshot =
      runtime.conversations.captureFullThreadSnapshot(id);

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

    const externalExecutionEligible =
      parsed.data.mode === 'rerun_turn_with_model';

    try {
      if (actor.role === 'auditor_readonly') {
        throw new ModelSwitchError(
          'FORBIDDEN_ROLE_CHANNEL_ESCALATION',
          'Read-only auditor role is forbidden from reopening or rerunning conversations',
          { actorRole: actor.role },
          403,
        );
      }

      const preGuard = boundGuard.checkSync();
      if (preGuard.revoked || preGuard.heartbeatExpired) {
        throw new ConversationDomainError(
          'CONTROL_EPOCH_REVOKED',
          preGuard.reason ?? 'Conversation reopen blocked by control-plane revocation',
          409,
        );
      }

      const sessionAuthorizedMode =
        runtime.getExplicitSessionAuthorizedExecutionMode(session.sessionId);

      const reopened = await engine.reopenPreservingVersionAsync({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        actorRole: actor.role,
        conversationId: id,
        operationId,
        mode: parsed.data.mode,
        reason: parsed.data.reason,
        preservePreviousVersion: true,
        targetTurnId: parsed.data.targetTurnId,
        targetModelId: parsed.data.targetModelId,
        targetExecutionMode: parsed.data.targetExecutionMode,
        targetByosClient: parsed.data.targetByosClient,
        reauthConfirmed: parsed.data.reauthConfirmed,
        sessionAuthorizedMode,
        expectedPolicyEpoch: parsed.data.expectedPolicyEpoch,
        expectedControlEpoch: parsed.data.expectedControlEpoch,
        currentPolicyEpoch: policyEpoch,
        currentControlEpoch: controlEpoch,
        includePreviousAnswerInRerun: parsed.data.includePreviousAnswerInRerun,
        currentSourceMaterialVersion: parsed.data.currentSourceMaterialVersion,
        containsSideEffectReplay: parsed.data.containsSideEffectReplay,
        questionId: parsed.data.questionId,
        selectedOptionId: parsed.data.selectedOptionId,
        answerText: parsed.data.answerText,
        deviceLabel: parsed.data.deviceLabel,
        boundRevocationCheckSync: boundGuard.checkSync,
        abortSignal: request.signal,
        requireBoundRevocationCheck: true,
        stageOnly: true,
      });

      const postReopenThread =
        reopened.stagedThread ??
        runtime.conversations.getConversation(actor.tenantId, actor.actorId, id) ??
        lockedThread;
      const activeSelection = coordinator.getReadOnlyActiveSelectionForThread({
        conversationId: postReopenThread.conversationId,
        executionMode: postReopenThread.executionMode,
        modelId: postReopenThread.selectedModelId,
        byosClient: postReopenThread.byosClient,
      });

      const latestThread =
        parsed.data.mode === 'rerun_turn_with_model'
          ? (reopened.stagedThread ?? postReopenThread)
          : (
              await runtime.conversations.preSelectExecutionModeAsync({
                tenantId: actor.tenantId,
                actorId: actor.actorId,
                conversationId: id,
                executionMode: activeSelection.executionMode,
                byosClient: activeSelection.byosClient ?? undefined,
                selectedModelId: activeSelection.modelId,
                reauthConfirmed: parsed.data.reauthConfirmed,
                expectedVersion: ifMatch.version,
                boundRevocationCheckSync: boundGuard.checkSync,
                abortSignal: request.signal,
                stageOnly: true,
              })
            ).thread;

      if (!runtime.canAccessConversation(actor.actorId, latestThread)) {
        runtime.conversations.restoreFullThreadSnapshot(id, fullThreadSnapshot);
        coordinator.restoreConversationSnapshot(id, coordinatorSnapshot);
        engine.restoreSessionSnapshot(id, engineSnapshot);
        releaseInFlight();
        return uniformNotFoundResponse(requestId);
      }

      // Consensus P1-B (Codex B5 + Grok P1-2) + Attempt 4 Point 7:
      // Compute staged arrays without leaving any live mutation exposed during PG18 COMMIT!
      const stagedSwitchHistory = reopened.stagedSwitch
        ? [...coordinator.getSwitchHistory(id), reopened.stagedSwitch.switchEvent]
        : coordinator.getSwitchHistory(id);
      const stagedLeafReceipts = reopened.stagedSwitch?.leafReceipt
        ? [...coordinator.getLeafReceipts(id), reopened.stagedSwitch.leafReceipt]
        : coordinator.getLeafReceipts(id);
      const stagedUsageByModel =
        coordinator.summarizeUsageFromReceipts(stagedLeafReceipts);
      const stagedPreservedSnapshots = reopened.session.preservedSnapshots;
      const stagedEngineSnapshot = structuredClone(reopened.session);

      // For non-rerun modes that still updated engine in-place, restore pre-commit engine snapshot before PG TX
      engine.restoreSessionSnapshot(id, engineSnapshot);

      const receipt = await prepareReopenReceipt({
        status: 200,
        requestId,
        operationId,
        etagVersion: latestThread.version,
        meta: buildDefaultMeta({
          workRev: latestThread.version,
          policyEpoch,
          controlEpoch,
          allowedActions: ['send_message', 'switch_model', 'reopen_conversation'],
        }),
        data: {
          conversation: latestThread,
          session: reopened.session,
          preservedOldVersion: reopened.preservedOldVersion,
          preservedSnapshot: reopened.preservedSnapshot,
          previousVersionNumber: reopened.previousVersionNumber,
          newVersionNumber: latestThread.version,
          rerunTurnVersion: reopened.rerunTurnVersion,
          leafReceipt: reopened.leafReceipt,
          leafReceipts: stagedLeafReceipts,
          usageByModel: stagedUsageByModel,
          sourceMaterialChangedWarning: reopened.sourceMaterialChangedWarning,
          resumedQuestion: reopened.resumedQuestion,
          modelCallsExecuted: reopened.modelCallsExecuted,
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
        status: receipt.status,
        body: receipt.body,
        etagVersion: latestThread.version,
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
        await tx.upsertConversation(latestThread, {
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

      // Publish committed thread + coordinator + engine state ONLY AFTER PG18 COMMIT!
      runtime.conversations.publishThread(latestThread);
      if (reopened.stagedSwitch) {
        coordinator.publishStagedSwitch(id, reopened.stagedSwitch);
      }
      engine.restoreSessionSnapshot(id, stagedEngineSnapshot);
      runtime.recordIdempotency(idemRec);
      // Give the caller a fresh body from the same JSON used for the stored receipt.
      return new NextResponse(receipt.json, {
        status: receipt.status,
        headers: receipt.headers,
      });
    } catch (err) {
      // Codex P1-07: Restore FULL thread (including messages/call counts, keeping real external audits),
      // coordinator, AND multi-turn engine state atomically under lock!
      runtime.conversations.restoreFullThreadSnapshot(id, fullThreadSnapshot);
      coordinator.restoreConversationSnapshot(id, coordinatorSnapshot);
      engine.restoreSessionSnapshot(id, engineSnapshot);

      const mappedCore = mapCorePersistenceErrorToResponse(
        err,
        requestId,
        operationId,
      );
      if (mappedCore) {
        releaseInFlight();
        return mappedCore;
      }
      const domainErr = err instanceof ConversationDomainError ? err : null;
      const errObj =
        err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
      const errCode =
        domainErr?.code ?? (typeof errObj?.code === 'string' ? errObj.code : '');
      const errStatus =
        domainErr?.status ??
        (typeof errObj?.status === 'number' ? errObj.status : undefined);
      const runId = domainErr?.runId ?? null;
      const auditEventId = domainErr?.auditEventId ?? null;

      if (
        externalExecutionEligible &&
        (runId ||
          errCode === 'BYOS_EXECUTION_TIMEOUT' ||
          errCode === 'TURN_ABORTED')
      ) {
        recordDurableFailureOutcome(err);
      } else {
        releaseInFlight();
      }

      const extraHeaders: Record<string, string> = {};
      if (runId) extraHeaders['x-opcorbit-run-id'] = runId;
      if (auditEventId) extraHeaders['x-opcorbit-audit-event-id'] = auditEventId;

      if (
        errCode === 'CONVERSATION_NOT_FOUND' ||
        (errCode === 'CONTROL_EPOCH_REVOKED' &&
          !runtime.canAccessConversation(actor.actorId, lockedThread))
      ) {
        return uniformNotFoundResponse(requestId);
      }
      if (
        errStatus === 403 ||
        errCode === 'FORBIDDEN_ROLE_CHANNEL_ESCALATION' ||
        errCode === 'BYOS_CLIENT_ESCALATION_FORBIDDEN' ||
        errCode === 'BYOS_CHANNEL_ESCALATION_FORBIDDEN' ||
        errCode === 'BYOS_CHANNEL_EXECUTION_FORBIDDEN' ||
        errCode === 'SESSION_CHANNEL_ESCALATION_FORBIDDEN' ||
        errCode === 'EPOCH_AUTHORIZATION_FORBIDDEN' ||
        errCode === 'MODEL_NOT_AUTHORIZED' ||
        errCode === 'MISSING_REQUIRED_MATERIALS'
      ) {
        return apiErrorResponse({
          status: 403,
          code: 'FORBIDDEN_ACTION',
          message: `${errCode || 'FORBIDDEN_CHANNEL_ESCALATION'}: Unauthorized model rerun or channel escalation blocked fail-closed`,
          requestId,
          operationId,
          headers: extraHeaders,
        });
      }
      if (errCode === 'CONTROL_EPOCH_REVOKED') {
        return apiErrorResponse({
          status: 409,
          code: 'CONTROL_EPOCH_STALE',
          message: 'Conversation reopen terminated by control-plane revocation',
          requestId,
          operationId,
          clearClientCache: true,
          headers: extraHeaders,
        });
      }
      if (errCode === 'TURN_ABORTED') {
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: 'Conversation reopen aborted by client request',
          requestId,
          operationId,
          headers: extraHeaders,
        });
      }
      if (errCode === 'PRECONDITION_VERSION_MISMATCH') {
        return apiErrorResponse({
          status: 412,
          code: 'PRECONDITION_VERSION_MISMATCH',
          message: 'Conversation version mismatch; reload latest state and retry',
          requestId,
          operationId,
          headers: extraHeaders,
        });
      }
      if (
        errCode === 'EXPLICIT_REAUTH_REQUIRED' ||
        errCode === 'CONVERSATION_IN_FLIGHT_CONFLICT' ||
        errCode === 'CONVERSATION_VERSION_CONFLICT' ||
        errCode === 'REPLAY_SIDE_EFFECT_FORBIDDEN' ||
        errCode === 'QUESTION_ALREADY_RESOLVED_OR_SUPERSEDED'
      ) {
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message: `Conversation reopen conflict (${errCode})`,
          requestId,
          operationId,
          headers: extraHeaders,
        });
      }
      if (
        errStatus === 503 ||
        errStatus === 504 ||
        errCode === 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED' ||
        errCode === 'AGY_STRICT_SANDBOX_DISABLED' ||
        errCode === 'LOOPBACK_BIND_PROOF_REQUIRED' ||
        errCode === 'AUDIT_PERSISTENCE_FAILED' ||
        errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE' ||
        errCode === 'BYOS_EXECUTION_FAILED' ||
        errCode === 'BYOS_EXECUTION_TIMEOUT' ||
        errCode === 'BYOS_OUTPUT_LIMIT_EXCEEDED' ||
        errCode === 'BYOS_INVALID_STRUCTURED_RESPONSE' ||
        errCode === 'MODEL_UNAVAILABLE' ||
        errCode === 'SILENT_FALLBACK_FORBIDDEN'
      ) {
        return apiErrorResponse({
          status: 503,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message:
            errCode === 'AGY_STRICT_SANDBOX_DISABLED'
              ? 'AGY_STRICT_SANDBOX_DISABLED: Zero-relaxation policy retains only codex strict sandbox; agy execution is disabled'
              : errCode === 'BYOS_EXECUTION_TIMEOUT'
                ? 'Conversation reopen execution timed out with unknown remote outcome'
                : errCode === 'AUDIT_PERSISTENCE_FAILED' ||
                    errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE'
                  ? 'Required execution audit persistence unavailable or failed'
                  : 'Execution channel unavailable or failed (no silent fallback)',
          requestId,
          operationId,
          headers: extraHeaders,
        });
      }

      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message: 'Conversation reopen failed (sanitized)',
        requestId,
        operationId,
        headers: extraHeaders,
      });
    }
  });
}
