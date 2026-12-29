import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ByosClientKindSchema,
  ExecutionModeSchema,
} from '@contracts/identity';
import { ConversationDomainError } from '@/domain/conversations';
import { evaluateByosChannelPolicy } from '@/delegation/common/protocol';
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
  markPgIdempotencyFailed,
  parseIfMatchVersion,
  releasePgIdempotencyInFlight,
  requireAuthContext,
  reservePgIdempotencyBeforeExecution,
  uniformNotFoundResponse,
  withCorePersistenceTransaction,
} from '@/http';
import {
  idempotencyKeyRequiredResponse,
  preconditionRequiredResponse,
} from '@/http/errors';

export const dynamic = 'force-dynamic';

const PreSelectModeBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  action: z.literal('preselect_mode'),
  executionMode: ExecutionModeSchema,
  byosClient: ByosClientKindSchema.optional(),
  selectedModelId: z.string().min(2).max(120).optional(),
  reauthConfirmed: z.boolean().optional(),
});

const SendTurnBodySchema = z.object({
  operationId: z.string().min(6).max(128).optional(),
  action: z.literal('send_message').optional(),
  content: z
    .string()
    .min(1)
    .max(8000)
    .refine((val) => !val.includes('\u0000'), {
      message: 'Message content must not contain NUL characters',
    }),
  explainExistingOnly: z.boolean().optional(),
  expectedProjectId: z.string().min(3).max(64).optional(),
  expectedOpportunityId: z.string().min(3).max(64).nullable().optional(),
  expectedExecutionMode: ExecutionModeSchema.optional(),
  expectedByosClient: ByosClientKindSchema.nullable().optional(),
  expectedSelectedModelId: z.string().min(2).max(120).optional(),
});

const ALLOWED_ERROR_REASON_CODES = new Set<string>([
  'CONTROL_EPOCH_REVOKED',
  'CLIENT_ABORTED',
  'EXPLICIT_REAUTH_REQUIRED',
  'CONVERSATION_IN_FLIGHT_CONFLICT',
  'CONVERSATION_VERSION_CONFLICT',
  'CONVERSATION_SCOPE_MISMATCH',
  'CONVERSATION_MODE_MISMATCH',
  'CONVERSATION_CLIENT_MISMATCH',
  'CONVERSATION_MODEL_MISMATCH',
  'BYOS_POLICY_INVARIANT_MISMATCH',
  'AGY_STRICT_SANDBOX_DISABLED',
  'LOOPBACK_BIND_PROOF_REQUIRED',
  'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
  'AUDIT_PERSISTENCE_FAILED',
  'AUDIT_PERSISTENCE_UNAVAILABLE',
  'BYOS_EXECUTION_FAILED',
  'BYOS_EXECUTION_TIMEOUT',
  'BYOS_OUTPUT_LIMIT_EXCEEDED',
  'BYOS_INVALID_STRUCTURED_RESPONSE',
  'CHANNEL_UNAVAILABLE',
]);

const MessagesPostBodySchema = z.union([
  PreSelectModeBodySchema,
  SendTurnBodySchema,
]);

async function preparePersistedSuccess<TData>(
  params: Parameters<typeof apiSuccessResponse<TData>>[0] & {
    etagVersion: number;
  },
) {
  const response = apiSuccessResponse(params);
  const { status, statusText, headers } = response;
  // Use the validated, serialized envelope for both persistence and a fresh
  // response body. The body consumed here never crosses the transaction.
  const json = await response.text();
  const body: Record<string, unknown> = JSON.parse(json);
  return {
    status,
    etagVersion: params.etagVersion,
    body,
    toResponse: () => new NextResponse(json, { status, statusText, headers }),
  };
}

/**
 * P1-10 + P1-11 + P1-12: Strictly sanitized error mapper using allowlisted error codes,
 * safe non-leaking messages, explicit correlation IDs (runId, auditEventId), and clear
 * distinction between active client cancellation (`TURN_ABORTED`) vs revocation (`CONTROL_EPOCH_REVOKED`).
 */
function mapDomainErrorToHttpResponse(
  err: unknown,
  requestId: string,
  operationId: string | null,
) {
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
  const terminalStatus = domainErr?.terminalStatus ?? null;
  const correlationSuffix = [
    runId ? `runId=${runId}` : null,
    auditEventId ? `auditEventId=${auditEventId}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const suffix = correlationSuffix ? ` (${correlationSuffix})` : '';

  const extraHeaders: Record<string, string> = {};
  if (runId) extraHeaders['x-opcorbit-run-id'] = runId;
  if (auditEventId) extraHeaders['x-opcorbit-audit-event-id'] = auditEventId;
  if (terminalStatus) extraHeaders['x-opcorbit-terminal-status'] = terminalStatus;

  if (errCode === 'PRE_EXECUTION_LOCK_LOST') {
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        'PG_ADVISORY_LOCK_LOST: Idempotency advisory lock dropped before external transport; failing closed with 0 external calls',
      requestId,
      operationId,
      headers: extraHeaders,
    });
  }
  if (errCode === 'CONVERSATION_NOT_FOUND') {
    return uniformNotFoundResponse(requestId);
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
  if (errCode === 'INVALID_INPUT_NUL_CHARACTER') {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Message content contains forbidden NUL characters',
      requestId,
      operationId,
      headers: extraHeaders,
    });
  }
  // P1-12: Distinguish true revocation (clearClientCache: true) from active client cancel!
  if (errCode === 'CONTROL_EPOCH_REVOKED') {
    extraHeaders['x-opcorbit-error-reason'] = 'CONTROL_EPOCH_REVOKED';
    return apiErrorResponse({
      status: 409,
      code: 'CONTROL_EPOCH_STALE',
      message: `Execution terminated by control-plane revocation or access change${suffix}`,
      requestId,
      operationId,
      clearClientCache: true,
      headers: extraHeaders,
    });
  }
  if (errCode === 'TURN_ABORTED') {
    extraHeaders['x-opcorbit-error-reason'] = 'CLIENT_ABORTED';
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: `Execution aborted by client stop or disconnect${suffix}`,
      requestId,
      operationId,
      clearClientCache: false,
      headers: extraHeaders,
    });
  }
  if (
    errCode === 'EXPLICIT_REAUTH_REQUIRED' ||
    errCode === 'CONVERSATION_IN_FLIGHT_CONFLICT' ||
    errCode === 'CONVERSATION_VERSION_CONFLICT' ||
    errCode === 'CONVERSATION_SCOPE_MISMATCH' ||
    errCode === 'CONVERSATION_MODE_MISMATCH' ||
    errCode === 'CONVERSATION_CLIENT_MISMATCH' ||
    errCode === 'CONVERSATION_MODEL_MISMATCH' ||
    errCode === 'BYOS_POLICY_INVARIANT_MISMATCH'
  ) {
    extraHeaders['x-opcorbit-error-reason'] = errCode;
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: `Conversation state conflict (${errCode})${suffix}`,
      requestId,
      operationId,
      executionOutcome: 'not_executed',
      headers: extraHeaders,
    });
  }
  if (errCode === 'AGY_STRICT_SANDBOX_DISABLED') {
    extraHeaders['x-opcorbit-error-reason'] = 'AGY_STRICT_SANDBOX_DISABLED';
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        'AGY_STRICT_SANDBOX_DISABLED: Zero-relaxation policy retains only codex strict sandbox; agy execution is disabled',
      requestId,
      operationId,
      executionOutcome: 'not_executed',
      headers: extraHeaders,
    });
  }
  if (errCode === 'LOOPBACK_BIND_PROOF_REQUIRED') {
    extraHeaders['x-opcorbit-error-reason'] = 'LOOPBACK_BIND_PROOF_REQUIRED';
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message:
        'LOOPBACK_BIND_PROOF_REQUIRED: Local CLI BYOS requires proven 127.0.0.1 loopback binding',
      requestId,
      operationId,
      executionOutcome: 'not_executed',
      headers: extraHeaders,
    });
  }
  if (
    errStatus === 503 ||
    errStatus === 504 ||
    errCode === 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED' ||
    errCode === 'AUDIT_PERSISTENCE_FAILED' ||
    errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE' ||
    errCode === 'BYOS_EXECUTION_FAILED' ||
    errCode === 'BYOS_EXECUTION_TIMEOUT' ||
    errCode === 'BYOS_OUTPUT_LIMIT_EXCEEDED' ||
    errCode === 'BYOS_INVALID_STRUCTURED_RESPONSE'
  ) {
    // D07: Strict allowlist for x-opcorbit-error-reason header (NEVER echo raw untrusted errCode!)
    extraHeaders['x-opcorbit-error-reason'] = ALLOWED_ERROR_REASON_CODES.has(
      errCode,
    )
      ? errCode
      : 'CHANNEL_UNAVAILABLE';
    // P1-5: Explicitly classify proven pre-execution admission blocks as `not_executed`
    // while timeout / post-exec audit / ambiguous 503s MUST return `unknown`!
    const executionOutcome: 'not_executed' | 'unknown' =
      errCode === 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED' ||
      errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE' ||
      (errCode === 'AUDIT_PERSISTENCE_FAILED' && !domainErr?.runId)
        ? 'not_executed'
        : 'unknown';
    const safeMsg =
      errCode === 'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED'
        ? `UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED: Execution channel not configured (no silent fallback)${suffix}`
        : errCode === 'BYOS_EXECUTION_TIMEOUT'
          ? `Conversation execution timed out with unknown remote outcome${suffix}`
          : errCode === 'AUDIT_PERSISTENCE_FAILED' ||
              errCode === 'AUDIT_PERSISTENCE_UNAVAILABLE'
            ? `Required execution audit persistence unavailable or failed${suffix}`
            : errCode === 'BYOS_OUTPUT_LIMIT_EXCEEDED'
              ? `Execution output exceeded safety bounds${suffix}`
              : `Execution channel unavailable or failed (no silent fallback)${suffix}`;
    return apiErrorResponse({
      status: 503,
      code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
      message: safeMsg,
      requestId,
      operationId,
      executionOutcome,
      headers: extraHeaders,
    });
  }

  // P1-11 + P1-5: Generic sanitized fallback — NEVER claim not_executed on unknown failure!
  return apiErrorResponse({
    status: 503,
    code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
    message: `Conversation execution failed (sanitized)${suffix}`,
    requestId,
    operationId,
    executionOutcome: 'unknown',
    headers: extraHeaders,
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
  const thread = runtime.conversations.getConversation(
    actor.tenantId,
    actor.actorId,
    id,
  );

  // P0-4: Enforce fresh project & opportunity access on every GET (revoked access -> uniform 404)
  if (!thread || !runtime.canAccessConversation(actor.actorId, thread)) {
    return uniformNotFoundResponse(requestId);
  }

  return apiSuccessResponse({
    requestId,
    etagVersion: thread.version,
    meta: buildDefaultMeta({
      workRev: thread.version,
      policyEpoch: thread.policyEpoch,
      controlEpoch: thread.controlEpoch,
      allowedActions: ['preselect_mode', 'send_message'],
    }),
    data: {
      conversation: thread,
      messages: thread.messages,
      auditEvents: thread.auditEvents,
    },
  });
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

  // P0-2 + P0-4: Parse JSON request body FIRST (last await before critical section!)
  // so NO stale thread snapshot or pre-revocation authorization is ever carried across `await request.json()`.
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

  const parsed = MessagesPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: 'Invalid message or mode preselect payload',
      requestId,
    });
  }

  // P0-2 + P0-4: Re-verify fresh session, fresh actor/project/opportunity access,
  // AND read the latest thread AFTER `await request.json()` completes!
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
  const idempotencyKey = extractIdempotencyKey(request);

  // P1-7: Validate mandatory headers & strict If-Match format BEFORE idempotency replay!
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
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(
      requestId,
      'Idempotency-Key header is required for conversation message and mode mutations',
      operationId,
    );
  }

  const scope = `conversation:${id}:messages:post`;
  const paramsHash = computeCanonicalParamsHash(parsed.data);

  // P1-7: Check idempotency bound to original expectedVersion (wrong version -> 412; failed/unknown -> 409)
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
      corrHeaders['x-opcorbit-audit-event-id'] =
        existingIdem.record.auditEventId;
    }
    if (existingIdem.code) {
      corrHeaders['x-opcorbit-error-reason'] = existingIdem.code;
    }
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: existingIdem.reason,
      requestId,
      operationId,
      executionOutcome:
        existingIdem.code === 'IDEMPOTENCY_OUTCOME_UNKNOWN'
          ? 'unknown'
          : 'failed',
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

  // P1-6: Check in-flight idempotency reservations BEFORE replay-only 404!
  // If the first turn is still executing, replay-only MUST return 409 IDEMPOTENCY_IN_FLIGHT
  // (executionOutcome: 'unknown') so the client keeps recovery frozen instead of minting a fresh key!
  const inFlightCheck = runtime.checkIdempotencyInFlight({
    tenantId: actor.tenantId,
    actorId: actor.actorId,
    scope,
    idempotencyKey,
    operationId,
    paramsHash,
    expectedVersion: ifMatch.version,
  });
  if (inFlightCheck.kind === 'version_mismatch') {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: inFlightCheck.reason,
      requestId,
      operationId,
      executionOutcome: 'not_executed',
    });
  }
  if (inFlightCheck.kind === 'in_flight' || inFlightCheck.kind === 'conflict') {
    return apiErrorResponse({
      status: 409,
      code: 'CONFLICT_PARAMS_OR_INVALIDATED',
      message: inFlightCheck.reason,
      requestId,
      operationId,
      executionOutcome: 'unknown',
      headers: {
        'x-opcorbit-error-reason': inFlightCheck.code,
      },
    });
  }

  // P0-1 + P1-6: Read-only idempotency replay guard — runs strictly AFTER thread ownership/access
  // and completed/failed/in-flight checks (preserving G05 uniform 404 for unauthorized/missing threads!).
  // Absence of cache does NOT prove zero prior execution; return honest 404 IDEMPOTENCY_RECORD_NOT_FOUND.
  const replayOnlyRequested =
    request.headers.get('x-idempotency-replay-only')?.trim() === '1';
  if (replayOnlyRequested) {
    return NextResponse.json(
      {
        ok: false,
        code: 'IDEMPOTENCY_RECORD_NOT_FOUND',
        message:
          'No cached completed or in-flight idempotency record found (absence of cache does not prove zero prior execution); refresh conversation state before manually resending',
        requestId,
        operationId,
        executionOutcome: 'not_executed',
      },
      {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'x-request-id': requestId,
          'x-opcorbit-error-reason': 'IDEMPOTENCY_RECORD_NOT_FOUND',
          'x-opcorbit-execution-outcome': 'not_executed',
        },
      },
    );
  }

  // Fresh mutation: strictly enforce If-Match version match against latest post-JSON thread!
  if (ifMatch.version !== thread.version) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match version mismatch: expected "v${thread.version}"`,
      requestId,
      operationId,
    });
  }

  // P1-7: Atomically reserve idempotency key + operationId in-flight to prevent parallel double-execution!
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

  // P1-7: Once real external execution has started, record durable outcome_unknown / failed
  // instead of blindly releasing reservation (prevents duplicate external execution on retry!).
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

  let externalExecutionStarted = false;

  try {
    if (parsed.data.action === 'preselect_mode') {
      const preselectData = parsed.data;
      // R0-05b: Enforce actor role & BYOS channel policy on preselect_mode too
      if (actor.role === 'auditor_readonly') {
        releaseInFlight();
        return apiErrorResponse({
          status: 403,
          code: 'FORBIDDEN_ACTION',
          message: 'FORBIDDEN_ROLE_CHANNEL_ESCALATION: Read-only auditor cannot preselect channels',
          requestId,
          operationId,
        });
      }
      if (preselectData.executionMode === 'byos_internal_self_use') {
        const targetClient = preselectData.byosClient ?? thread.byosClient ?? 'codex';
        const policyDecision = evaluateByosChannelPolicy({
          client: targetClient,
          action: 'preselect',
          actorRole: actor.role,
        });
        if (!policyDecision.allowed) {
          releaseInFlight();
          return apiErrorResponse({
            status: 403,
            code: 'FORBIDDEN_ACTION',
            message: `${policyDecision.code}: ${policyDecision.message}`,
            requestId,
            operationId,
          });
        }
      }

      // Fail fast with 409 if a turn is currently executing on this thread (avoid queueing behind BYOS turn!)
      if (runtime.conversations.isConversationInFlight(id)) {
        releaseInFlight();
        return apiErrorResponse({
          status: 409,
          code: 'CONFLICT_PARAMS_OR_INVALIDATED',
          message:
            'Conversation state conflict (CONVERSATION_IN_FLIGHT_CONFLICT)',
          requestId,
          operationId,
          executionOutcome: 'not_executed',
          headers: {
            'x-opcorbit-error-reason': 'CONVERSATION_IN_FLIGHT_CONFLICT',
          },
        });
      }

      // Grok P1-2 + Codex P1-07: Hold per-conversation mutex across domain mutation + single PG18 TX!
      return await runtime.withConversationLock(id, async () => {
        const currentThread = runtime.conversations.getConversation(
          actor.tenantId,
          actor.actorId,
          id,
        );
        if (!currentThread || !runtime.canAccessConversation(actor.actorId, currentThread)) {
          releaseInFlight();
          return uniformNotFoundResponse(requestId);
        }
        if (ifMatch.version !== currentThread.version) {
          releaseInFlight();
          return apiErrorResponse({
            status: 412,
            code: 'PRECONDITION_VERSION_MISMATCH',
            message: `If-Match version mismatch: expected "v${currentThread.version}"`,
            requestId,
            operationId,
          });
        }

        const fullSnapshot = runtime.conversations.captureFullThreadSnapshot(id);
        const preselectGuard = runtime.createBoundConversationGuard({
          actorId: actor.actorId,
          sessionId: session.sessionId,
          thread: currentThread,
        });

        try {
          const result = await runtime.conversations.preSelectExecutionModeAsync({
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            conversationId: id,
            executionMode: preselectData.executionMode,
            byosClient: preselectData.byosClient,
            selectedModelId: preselectData.selectedModelId,
            reauthConfirmed: preselectData.reauthConfirmed,
            expectedVersion: ifMatch.version,
            operationId,
            sessionId: session.sessionId,
            boundRevocationCheckSync: preselectGuard.checkSync,
            abortSignal: request.signal,
          });

          if (!runtime.canAccessConversation(actor.actorId, result.thread)) {
            runtime.conversations.restoreFullThreadSnapshot(id, fullSnapshot);
            releaseInFlight();
            return uniformNotFoundResponse(requestId);
          }

          const success = await preparePersistedSuccess({
            requestId,
            operationId,
            etagVersion: result.thread.version,
            meta: buildDefaultMeta({
              workRev: result.thread.version,
              policyEpoch: result.thread.policyEpoch,
              controlEpoch: result.thread.controlEpoch,
              allowedActions: ['preselect_mode', 'send_message'],
            }),
            data: {
              conversation: result.thread,
              preSelectZeroCall: result.preSelectZeroCall,
              modelCallsExecuted: result.modelCallsExecuted,
              switchedMode: result.switchedMode,
              modePolicy: result.modePolicy,
              auditEvent: result.auditEvent,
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
            status: success.status,
            body: success.body,
            etagVersion: success.etagVersion,
            createdAt: new Date().toISOString(),
          };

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
            await tx.upsertConversation(result.thread, {
              expectedPreviousVersion: ifMatch.version,
            });
            await tx.finalizeIdempotency(idemRec);
          });

          if (pgReplayBody !== null) {
            runtime.conversations.restoreFullThreadSnapshot(id, fullSnapshot);
            releaseInFlight();
            return NextResponse.json(pgReplayBody, {
              status: pgReplayStatus,
              headers: {
                'Cache-Control': 'no-store',
                'X-Idempotency-Replayed': 'true',
                'x-request-id': requestId,
                ...(pgReplayEtag !== undefined
                  ? { ETag: `"v${pgReplayEtag}"` }
                  : {}),
              },
            });
          }

          if (preselectData.reauthConfirmed === true) {
            runtime.setExplicitSessionAuthorizedExecutionMode(
              session.sessionId,
              result.thread.executionMode,
            );
          }
          runtime.recordIdempotency(idemRec);
          return success.toResponse();
        } catch (err) {
          runtime.conversations.restoreFullThreadSnapshot(id, fullSnapshot);
          const mapped = mapCorePersistenceErrorToResponse(
            err,
            requestId,
            operationId,
          );
          if (mapped) {
            releaseInFlight();
            return mapped;
          }
          throw err;
        }
      });
    }

    const sendPayload = parsed.data;
    // P0-1 Server-Side Guard: If this signed session explicitly re-authorized a channel switch
    // (e.g. switched to N1X via POST /api/v1/session), block stale message sends targeting an old channel!
    const sessionAuthorizedMode =
      runtime.getExplicitSessionAuthorizedExecutionMode(session.sessionId);
    if (
      sessionAuthorizedMode !== null &&
      (thread.executionMode !== sessionAuthorizedMode ||
        (sendPayload.expectedExecutionMode !== undefined &&
          sendPayload.expectedExecutionMode !== sessionAuthorizedMode))
    ) {
      releaseInFlight();
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message: `Session authorized channel (${sessionAuthorizedMode}) does not match target conversation channel (${thread.executionMode}); re-select channel before sending`,
        requestId,
        operationId,
        executionOutcome: 'not_executed',
        headers: {
          'x-opcorbit-error-reason': 'SESSION_CHANNEL_MISMATCH',
        },
      });
    }

    const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
    const controlEpoch = runtime.controlPlane.getControlEpoch(
      actor.tenantId,
      thread.opportunityId,
    );

    // P0-1 + P0-4: Freeze raw tenant wildcard slot, raw opportunity exact slot, session, and project/opportunity guard
    const boundGuard = runtime.createBoundConversationGuard({
      actorId: actor.actorId,
      sessionId: session.sessionId,
      thread,
    });

    const url = new URL(request.url);
    const wantsStream =
      url.searchParams.get('stream') === '1' ||
      (request.headers.get('accept') ?? '').includes('text/event-stream');

    // P1-3 + P1-6 + D10: Unified async admission & precondition check BEFORE upgrading to 200 SSE
    // (validates version, target scope/model, access, bound revocation, BYOK/N1X/BYOS config, publisher/SHA256 trust!)
    await runtime.conversations.assertTurnPreconditionsAsync({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      conversationId: id,
      content: sendPayload.content,
      explainExistingOnly: sendPayload.explainExistingOnly,
      expectedVersion: ifMatch.version,
      expectedProjectId: sendPayload.expectedProjectId,
      expectedOpportunityId: sendPayload.expectedOpportunityId,
      expectedExecutionMode: sendPayload.expectedExecutionMode,
      expectedByosClient: sendPayload.expectedByosClient,
      expectedSelectedModelId: sendPayload.expectedSelectedModelId,
      boundRevocationCheckSync: boundGuard.checkSync,
      requireBoundRevocationCheck: true,
    });

    // Re-verify fresh access & version after async admission probe (zero TOCTOU window!)
    const freshThread = runtime.conversations.getConversation(
      actor.tenantId,
      actor.actorId,
      id,
    );
    if (
      !freshThread ||
      !runtime.canAccessConversation(actor.actorId, freshThread)
    ) {
      releaseInFlight();
      return uniformNotFoundResponse(requestId);
    }
    if (freshThread.version !== ifMatch.version) {
      releaseInFlight();
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected "v${freshThread.version}"`,
        requestId,
        operationId,
      });
    }

    if (wantsStream) {
      // Attempt 3 P0-A2: Reserve PG18 command_idempotency BEFORE executing the SSE turn!
      // - If PG already has a `completed` winner, NEVER execute a second turn or UPDATE conversations:
      //   stream the EXACT persisted winner payload/markers and cache that winner!
      // - If PG returns 409/412/503, fail BEFORE upgrading to HTTP 200 SSE!
      let prePgReserve: Awaited<
        ReturnType<typeof reservePgIdempotencyBeforeExecution>
      >;
      try {
        prePgReserve = await reservePgIdempotencyBeforeExecution(runtime, {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: ifMatch.version,
          externalExecutionMayHaveStarted: !sendPayload.explainExistingOnly,
        });
      } catch (pgErr) {
        releaseInFlight();
        const mapped = mapCorePersistenceErrorToResponse(
          pgErr,
          requestId,
          operationId,
        );
        if (mapped) return mapped;
        throw pgErr;
      }

      if (prePgReserve.enabled && prePgReserve.kind === 'replay') {
        const persistedWinner = prePgReserve.record;
        releaseInFlight();
        // Cache the EXACT persisted winner (never overwrite with a local loser!)
        runtime.recordIdempotency({
          tenantId: persistedWinner.tenantId,
          actorId: persistedWinner.actorId,
          scope: persistedWinner.scope,
          idempotencyKey: persistedWinner.idempotencyKey,
          operationId: persistedWinner.operationId,
          paramsHash: persistedWinner.paramsHash,
          expectedVersion: persistedWinner.expectedVersion,
          outcomeStatus:
            persistedWinner.outcomeStatus === 'in_flight'
              ? 'completed'
              : persistedWinner.outcomeStatus,
          runId: persistedWinner.runId,
          auditEventId: persistedWinner.auditEventId,
          status: persistedWinner.status,
          body: persistedWinner.body,
          etagVersion: persistedWinner.etagVersion,
          createdAt: persistedWinner.createdAt,
        });
        const encoder = new TextEncoder();
        const replayStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: start\ndata: ${JSON.stringify({
                  requestId,
                  conversationId: id,
                  executionMode: freshThread.executionMode,
                  cliProvider:
                    freshThread.executionMode === 'byos_internal_self_use'
                      ? freshThread.byosClient
                      : null,
                  replayed: true,
                })}\n\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(
                `event: done\ndata: ${JSON.stringify(persistedWinner.body)}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(replayStream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
          },
        });
      }

      const sseAdvisoryLock =
        prePgReserve.enabled && prePgReserve.kind === 'reserved'
          ? prePgReserve.advisoryLock
          : null;
      const releaseSseAdvisoryLock =
        sseAdvisoryLock ? sseAdvisoryLock.release : async () => {};

      // Attempt 5c (Codex R7-1): Pre-execution lock-held guard BEFORE prepareStreamAttemptAsync / SSE upgrade!
      if (sseAdvisoryLock && !sseAdvisoryLock.isHeld()) {
        try {
          await releasePgIdempotencyInFlight(runtime, {
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            scope,
            idempotencyKey,
            operationId,
          });
        } finally {
          await releaseSseAdvisoryLock();
          releaseInFlight();
        }
        return apiErrorResponse({
          status: 503,
          code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
          message:
            'PG_ADVISORY_LOCK_LOST: Idempotency lock dropped before execution; failing closed with 0 external calls',
          requestId,
          operationId,
        });
      }

      // P2-2: Persist unique `turn_attempted` under per-conversation lock BEFORE upgrading to HTTP 200 SSE!
      // If PG rejects `attempted`, this throws and returns HTTP 503 JSON instead of HTTP 200 SSE!
      let prePersistedAttempt:
        | Awaited<ReturnType<typeof runtime.conversations.prepareStreamAttemptAsync>>
        | undefined;
      try {
        prePersistedAttempt = sendPayload.explainExistingOnly
          ? undefined
          : await runtime.conversations.prepareStreamAttemptAsync({
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              conversationId: id,
              content: sendPayload.content,
              explainExistingOnly: false,
              expectedVersion: ifMatch.version,
              expectedProjectId: sendPayload.expectedProjectId,
              expectedOpportunityId: sendPayload.expectedOpportunityId,
              expectedExecutionMode: sendPayload.expectedExecutionMode,
              expectedByosClient: sendPayload.expectedByosClient,
              expectedSelectedModelId: sendPayload.expectedSelectedModelId,
              policyEpoch,
              controlEpoch,
              operationId,
              sessionId: session.sessionId,
              abortSignal: request.signal,
              boundRevocationCheckSync: boundGuard.checkSync,
              requireBoundRevocationCheck: true,
              stageOnly: true,
            });
      } catch (prepErr) {
        try {
          if (prePgReserve.enabled) {
            await releasePgIdempotencyInFlight(runtime, {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              scope,
              idempotencyKey,
              operationId,
            });
          }
        } finally {
          await releaseSseAdvisoryLock();
        }
        throw prepErr;
      }

      // P1-9: Per-stream AbortController wired to BOTH request.signal AND ReadableStream.cancel()!
      const streamAbortController = new AbortController();
      const onRequestAbort = () => {
        if (!streamAbortController.signal.aborted) {
          streamAbortController.abort();
        }
      };
      if (request.signal.aborted) {
        streamAbortController.abort();
      } else {
        request.signal.addEventListener('abort', onRequestAbort, { once: true });
      }

      const encoder = new TextEncoder();
      let streamClosed = false;
      let streamBackpressureCtrl: {
        pause: () => void;
        resume: () => void;
      } | null = null;

      externalExecutionStarted = !sendPayload.explainExistingOnly;

      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const safeClose = () => {
              if (streamClosed) return;
              streamClosed = true;
              try {
                controller.close();
              } catch {
                // stream already closed/cancelled
              }
            };

            const writeEvent = (eventName: string, data: unknown): boolean => {
              if (streamClosed || streamAbortController.signal.aborted) {
                return false;
              }
              try {
                controller.enqueue(
                  encoder.encode(
                    `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`,
                  ),
                );
                return controller.desiredSize === null || controller.desiredSize > 0;
              } catch {
                streamClosed = true;
                if (!streamAbortController.signal.aborted) {
                  streamAbortController.abort();
                }
                return false;
              }
            };

            writeEvent('start', {
              requestId,
              conversationId: id,
              executionMode: freshThread.executionMode,
              cliProvider:
                freshThread.executionMode === 'byos_internal_self_use'
                  ? freshThread.byosClient
                  : null,
            });

            // Attempt 3 P0-A2: Execute turn on a STAGED thread (`stageOnly: true`) under
            // per-conversation lock; NEVER mutate live `threads` before PG18 COMMIT succeeds!
            void runtime
              .withConversationLock(id, async () => {
                // Attempt 5c (Codex R7-1): Re-verify advisory lock is still held right before external executeTurn!
                if (sseAdvisoryLock && !sseAdvisoryLock.isHeld()) {
                  externalExecutionStarted = false;
                  throw new ConversationDomainError(
                    'UPSTREAM_NOT_CONFIGURED_FAIL_CLOSED',
                    'PG_ADVISORY_LOCK_LOST: Advisory lock dropped before turn execution',
                    503,
                  );
                }
                const turn = await runtime.conversations.executeTurn({
                  tenantId: actor.tenantId,
                  actorId: actor.actorId,
                  conversationId: id,
                  content: sendPayload.content,
                  explainExistingOnly: sendPayload.explainExistingOnly,
                  expectedVersion: ifMatch.version,
                  expectedProjectId: sendPayload.expectedProjectId,
                  expectedOpportunityId: sendPayload.expectedOpportunityId,
                  expectedExecutionMode: sendPayload.expectedExecutionMode,
                  expectedByosClient: sendPayload.expectedByosClient,
                  expectedSelectedModelId: sendPayload.expectedSelectedModelId,
                  policyEpoch,
                  controlEpoch,
                  operationId,
                  sessionId: session.sessionId,
                  prePersistedAttempt,
                  abortSignal: streamAbortController.signal,
                  boundRevocationCheckSync: boundGuard.checkSync,
                  requireBoundRevocationCheck: true,
                  stageOnly: true,
                  assertBeforeExternalTransport: () => {
                    if (sseAdvisoryLock && !sseAdvisoryLock.isHeld()) {
                      externalExecutionStarted = false;
                      throw new ConversationDomainError(
                        'PRE_EXECUTION_LOCK_LOST',
                        'PG_ADVISORY_LOCK_LOST: Advisory lock dropped before external transport invocation',
                        503,
                      );
                    }
                  },
                  onStreamControlReady: (ctrl) => {
                    streamBackpressureCtrl = ctrl;
                  },
                  onOutputDelta: (delta) => {
                    if (streamClosed || streamAbortController.signal.aborted) {
                      return false;
                    }
                    if (delta.length === 0) return true;
                    return writeEvent('delta', {
                      conversationId: id,
                      delta,
                      cliProvider:
                        freshThread.executionMode === 'byos_internal_self_use'
                          ? freshThread.byosClient
                          : null,
                    });
                  },
                });

                // P0-1 / P1-9: If cancelled or revoked during handoff, NEVER commit or emit done
                if (streamClosed || streamAbortController.signal.aborted) {
                  if (prePgReserve.enabled) {
                    if (!externalExecutionStarted) {
                      await releasePgIdempotencyInFlight(runtime, {
                        tenantId: actor.tenantId,
                        actorId: actor.actorId,
                        scope,
                        idempotencyKey,
                        operationId,
                      });
                    } else {
                      await markPgIdempotencyFailed(runtime, {
                        tenantId: actor.tenantId,
                        actorId: actor.actorId,
                        scope,
                        idempotencyKey,
                        paramsHash,
                        expectedVersion: ifMatch.version,
                        outcomeStatus: 'outcome_unknown',
                        statusCode: 409,
                        body: {
                          ok: false,
                          code: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
                          runId: turn.receipt.runId,
                          auditEventId: turn.auditEvent.auditEventId,
                        },
                        runId: turn.receipt.runId,
                        auditEventId: turn.auditEvent.auditEventId,
                      });
                    }
                  }
                  recordDurableFailureOutcome(
                    new ConversationDomainError(
                      'TURN_ABORTED',
                      'Stream closed before done',
                      409,
                      {
                        runId: turn.receipt.runId,
                        auditEventId: turn.auditEvent.auditEventId,
                        terminalStatus: 'aborted',
                      },
                    ),
                  );
                  await releaseSseAdvisoryLock();
                  safeClose();
                  return;
                }

                const envelope = {
                  ok: true as const,
                  requestId,
                  operationId: operationId ?? null,
                  meta: buildDefaultMeta({
                    workRev: turn.thread.version,
                    policyEpoch,
                    controlEpoch,
                    allowedActions: ['preselect_mode', 'send_message'],
                  }),
                  data: {
                    conversation: turn.thread,
                    userMessage: turn.userMessage,
                    assistantMessage: turn.assistantMessage,
                    receipt: turn.receipt,
                    auditEvent: turn.auditEvent,
                  },
                };
                const idemRec = {
                  tenantId: actor.tenantId,
                  actorId: actor.actorId,
                  scope,
                  idempotencyKey,
                  operationId,
                  paramsHash,
                  expectedVersion: ifMatch.version,
                  outcomeStatus: 'completed' as const,
                  runId: turn.receipt.runId,
                  auditEventId: turn.auditEvent.auditEventId,
                  status: 201,
                  body: envelope as unknown as Record<string, unknown>,
                  etagVersion: turn.thread.version,
                  createdAt: new Date().toISOString(),
                };

                // Single PG18 COMMIT transaction (conversation + messages + finalize pre-reserved idempotency)
                await withCorePersistenceTransaction(runtime, async (tx) => {
                  await tx.upsertConversation(turn.thread, {
                    expectedPreviousVersion: ifMatch.version,
                  });
                  await tx.finalizeIdempotency(idemRec);
                });

                // Publish committed staged thread into live memory ONLY AFTER PG18 COMMIT!
                runtime.unmarkLocalPgInFlight(
                  `${actor.tenantId}::${actor.actorId}::${scope}::${idempotencyKey}`,
                );
                runtime.conversations.publishThread(turn.thread);
                runtime.recordIdempotency(idemRec);
                await releaseSseAdvisoryLock();
                writeEvent('done', envelope);
                safeClose();
              })
              .catch(async (err) => {
                const domainErr =
                  err instanceof ConversationDomainError ? err : null;
                const errCode = domainErr?.code ?? '';
                const isUnknown =
                  errCode === 'BYOS_EXECUTION_TIMEOUT' ||
                  errCode === 'TURN_ABORTED' ||
                  domainErr?.terminalStatus === 'timed_out' ||
                  domainErr?.terminalStatus === 'aborted';
                if (prePgReserve.enabled) {
                  if (!externalExecutionStarted) {
                    await releasePgIdempotencyInFlight(runtime, {
                      tenantId: actor.tenantId,
                      actorId: actor.actorId,
                      scope,
                      idempotencyKey,
                      operationId,
                    });
                  } else {
                    // Attempt 4 Point 6 (Grok R4 P1-1): Transition PG command_idempotency
                    // cleanly out of `in_flight` -> `failed`/`outcome_unknown` on persist 503!
                    await markPgIdempotencyFailed(runtime, {
                      tenantId: actor.tenantId,
                      actorId: actor.actorId,
                      scope,
                      idempotencyKey,
                      paramsHash,
                      expectedVersion: ifMatch.version,
                      outcomeStatus: isUnknown ? 'outcome_unknown' : 'failed',
                      statusCode: isUnknown ? 504 : 503,
                      body: {
                        ok: false,
                        code: isUnknown
                          ? 'IDEMPOTENCY_OUTCOME_UNKNOWN'
                          : 'IDEMPOTENCY_PREVIOUSLY_FAILED',
                        runId: domainErr?.runId ?? null,
                        auditEventId: domainErr?.auditEventId ?? null,
                      },
                      runId: domainErr?.runId ?? null,
                      auditEventId: domainErr?.auditEventId ?? null,
                    });
                  }
                }
                if (externalExecutionStarted) {
                  recordDurableFailureOutcome(err);
                } else {
                  releaseInFlight();
                }
                await releaseSseAdvisoryLock();
                if (streamClosed || streamAbortController.signal.aborted) {
                  safeClose();
                  return;
                }
                const isRevoked = errCode === 'CONTROL_EPOCH_REVOKED';
                const isAborted = errCode === 'TURN_ABORTED';

                // P1-10 + P1-11 + P1-12: Sanitized error frame distinguishing revocation vs abort!
                writeEvent('error', {
                  ok: false,
                  status: isRevoked || isAborted ? 409 : 503,
                  code: isRevoked
                    ? 'CONTROL_EPOCH_STALE'
                    : isAborted
                      ? 'CLIENT_ABORTED'
                      : 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
                  clearClientCache: isRevoked,
                  message: isRevoked
                    ? 'Execution terminated by control-plane revocation or access change'
                    : isAborted
                      ? 'Execution aborted by client request'
                      : 'Conversation execution failed (sanitized)',
                  requestId,
                  runId: domainErr?.runId ?? null,
                  auditEventId: domainErr?.auditEventId ?? null,
                  terminalStatus: domainErr?.terminalStatus ?? 'failed',
                });
                safeClose();
              })
              .finally(async () => {
                prePersistedAttempt?.releaseLock();
                request.signal.removeEventListener('abort', onRequestAbort);
                await releaseSseAdvisoryLock();
              });
          },
          pull() {
            streamBackpressureCtrl?.resume();
          },
          cancel() {
            streamClosed = true;
            request.signal.removeEventListener('abort', onRequestAbort);
            if (!streamAbortController.signal.aborted) {
              streamAbortController.abort();
            }
          },
        },
        new CountQueuingStrategy({ highWaterMark: 32 }),
      );

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'x-request-id': requestId,
        },
      });
    }

    // Standard JSON POST path — Attempt 3 P0-A2 + Grok P1-2 + Codex P1-07:
    // Hold per-conversation mutex -> reserve PG idempotency BEFORE execution ->
    // execute on staged thread (`stageOnly: true`) -> commit PG18 TX -> publish ONLY AFTER COMMIT!
    return await runtime.withConversationLock(id, async () => {
      let prePgReserve: Awaited<
        ReturnType<typeof reservePgIdempotencyBeforeExecution>
      >;
      try {
        prePgReserve = await reservePgIdempotencyBeforeExecution(runtime, {
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          scope,
          idempotencyKey,
          operationId,
          paramsHash,
          expectedVersion: ifMatch.version,
          externalExecutionMayHaveStarted: !sendPayload.explainExistingOnly,
        });
      } catch (pgErr) {
        releaseInFlight();
        const mapped = mapCorePersistenceErrorToResponse(
          pgErr,
          requestId,
          operationId,
        );
        if (mapped) return mapped;
        throw pgErr;
      }

      if (prePgReserve.enabled && prePgReserve.kind === 'replay') {
        const persistedWinner = prePgReserve.record;
        releaseInFlight();
        runtime.recordIdempotency({
          tenantId: persistedWinner.tenantId,
          actorId: persistedWinner.actorId,
          scope: persistedWinner.scope,
          idempotencyKey: persistedWinner.idempotencyKey,
          operationId: persistedWinner.operationId,
          paramsHash: persistedWinner.paramsHash,
          expectedVersion: persistedWinner.expectedVersion,
          outcomeStatus:
            persistedWinner.outcomeStatus === 'in_flight'
              ? 'completed'
              : persistedWinner.outcomeStatus,
          runId: persistedWinner.runId,
          auditEventId: persistedWinner.auditEventId,
          status: persistedWinner.status,
          body: persistedWinner.body,
          etagVersion: persistedWinner.etagVersion,
          createdAt: persistedWinner.createdAt,
        });
        return NextResponse.json(persistedWinner.body, {
          status: persistedWinner.status,
          headers: {
            'Cache-Control': 'no-store',
            'X-Idempotency-Replayed': 'true',
            'x-request-id': requestId,
            ...(persistedWinner.etagVersion !== undefined
              ? { ETag: `"v${persistedWinner.etagVersion}"` }
              : {}),
          },
        });
      }

      const jsonAdvisoryLock =
        prePgReserve.enabled && prePgReserve.kind === 'reserved'
          ? prePgReserve.advisoryLock
          : null;
      const releaseJsonAdvisoryLock =
        jsonAdvisoryLock ? jsonAdvisoryLock.release : async () => {};

      try {
        // Attempt 5c (Codex R7-1): Pre-execution lock-held guard BEFORE external executeTurn!
        if (jsonAdvisoryLock && !jsonAdvisoryLock.isHeld()) {
          await releasePgIdempotencyInFlight(runtime, {
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            scope,
            idempotencyKey,
            operationId,
          });
          releaseInFlight();
          return apiErrorResponse({
            status: 503,
            code: 'CHANNEL_UNAVAILABLE_NO_FALLBACK',
            message:
              'PG_ADVISORY_LOCK_LOST: Idempotency lock dropped before execution; failing closed with 0 external calls',
            requestId,
            operationId,
          });
        }
        externalExecutionStarted = !sendPayload.explainExistingOnly;
        let turn: Awaited<ReturnType<typeof runtime.conversations.executeTurn>>;
        try {
          turn = await runtime.conversations.executeTurn({
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            conversationId: id,
            content: sendPayload.content,
            explainExistingOnly: sendPayload.explainExistingOnly,
            expectedVersion: ifMatch.version,
            expectedProjectId: sendPayload.expectedProjectId,
            expectedOpportunityId: sendPayload.expectedOpportunityId,
            expectedExecutionMode: sendPayload.expectedExecutionMode,
            expectedByosClient: sendPayload.expectedByosClient,
            expectedSelectedModelId: sendPayload.expectedSelectedModelId,
            policyEpoch,
            controlEpoch,
            operationId,
            sessionId: session.sessionId,
            abortSignal: request.signal,
            boundRevocationCheckSync: boundGuard.checkSync,
            requireBoundRevocationCheck: true,
            stageOnly: true,
            assertBeforeExternalTransport: () => {
              if (jsonAdvisoryLock && !jsonAdvisoryLock.isHeld()) {
                externalExecutionStarted = false;
                throw new ConversationDomainError(
                  'PRE_EXECUTION_LOCK_LOST',
                  'PG_ADVISORY_LOCK_LOST: Advisory lock dropped before external transport invocation',
                  503,
                );
              }
            },
          });
        } catch (execErr) {
          if (prePgReserve.enabled) {
            if (!externalExecutionStarted) {
              await releasePgIdempotencyInFlight(runtime, {
                tenantId: actor.tenantId,
                actorId: actor.actorId,
                scope,
                idempotencyKey,
                operationId,
              });
            } else {
              const domainErr =
                execErr instanceof ConversationDomainError ? execErr : null;
              const errCode = domainErr?.code ?? '';
              const isUnknown =
                errCode === 'BYOS_EXECUTION_TIMEOUT' ||
                errCode === 'TURN_ABORTED' ||
                domainErr?.terminalStatus === 'timed_out' ||
                domainErr?.terminalStatus === 'aborted';
              await markPgIdempotencyFailed(runtime, {
                tenantId: actor.tenantId,
                actorId: actor.actorId,
                scope,
                idempotencyKey,
                paramsHash,
                expectedVersion: ifMatch.version,
                outcomeStatus: isUnknown ? 'outcome_unknown' : 'failed',
                statusCode: domainErr?.status ?? (isUnknown ? 504 : 503),
                body: {
                  ok: false,
                  code: isUnknown
                    ? 'IDEMPOTENCY_OUTCOME_UNKNOWN'
                    : 'IDEMPOTENCY_PREVIOUSLY_FAILED',
                  runId: domainErr?.runId ?? null,
                  auditEventId: domainErr?.auditEventId ?? null,
                },
                runId: domainErr?.runId ?? null,
                auditEventId: domainErr?.auditEventId ?? null,
              });
            }
          }
          throw execErr;
        }

        if (!runtime.canAccessConversation(actor.actorId, turn.thread)) {
          if (prePgReserve.enabled && !externalExecutionStarted) {
            await releasePgIdempotencyInFlight(runtime, {
              tenantId: actor.tenantId,
              actorId: actor.actorId,
              scope,
              idempotencyKey,
              operationId,
            });
          }
          releaseInFlight();
          return uniformNotFoundResponse(requestId);
        }

        const success = await preparePersistedSuccess({
          status: 201,
          requestId,
          operationId,
          etagVersion: turn.thread.version,
          meta: buildDefaultMeta({
            workRev: turn.thread.version,
            policyEpoch,
            controlEpoch,
            allowedActions: ['preselect_mode', 'send_message'],
          }),
          data: {
            conversation: turn.thread,
            userMessage: turn.userMessage,
            assistantMessage: turn.assistantMessage,
            receipt: turn.receipt,
            auditEvent: turn.auditEvent,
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
          runId: turn.receipt.runId,
          auditEventId: turn.auditEvent.auditEventId,
          status: success.status,
          body: success.body,
          etagVersion: success.etagVersion,
          createdAt: new Date().toISOString(),
        };

        try {
          await withCorePersistenceTransaction(runtime, async (tx) => {
            await tx.upsertConversation(turn.thread, {
              expectedPreviousVersion: ifMatch.version,
            });
            await tx.finalizeIdempotency(idemRec);
          });
        } catch (pgErr) {
          if (prePgReserve.enabled) {
            if (!externalExecutionStarted) {
              await releasePgIdempotencyInFlight(runtime, {
                tenantId: actor.tenantId,
                actorId: actor.actorId,
                scope,
                idempotencyKey,
                operationId,
              });
            } else {
              await markPgIdempotencyFailed(runtime, {
                tenantId: actor.tenantId,
                actorId: actor.actorId,
                scope,
                idempotencyKey,
                paramsHash,
                expectedVersion: ifMatch.version,
                outcomeStatus: 'failed',
                statusCode: 503,
                body: {
                  ok: false,
                  code: 'IDEMPOTENCY_PREVIOUSLY_FAILED',
                  runId: turn.receipt.runId,
                  auditEventId: turn.auditEvent.auditEventId,
                },
                runId: turn.receipt.runId,
                auditEventId: turn.auditEvent.auditEventId,
              });
            }
          }
          const mapped = mapCorePersistenceErrorToResponse(
            pgErr,
            requestId,
            operationId,
          );
          if (mapped) {
            if (externalExecutionStarted) {
              recordDurableFailureOutcome(pgErr);
            } else {
              releaseInFlight();
            }
            return mapped;
          }
          throw pgErr;
        }

        // Publish committed staged thread into live memory ONLY AFTER PG18 COMMIT!
        runtime.unmarkLocalPgInFlight(
          `${actor.tenantId}::${actor.actorId}::${scope}::${idempotencyKey}`,
        );
        runtime.conversations.publishThread(turn.thread);
        runtime.recordIdempotency(idemRec);
        return success.toResponse();
      } finally {
        await releaseJsonAdvisoryLock();
      }
    });
  } catch (err) {
    if (externalExecutionStarted) {
      recordDurableFailureOutcome(err);
    } else {
      releaseInFlight();
    }
    // P0-A: If actor lost project/opportunity access during audit wait, return uniform 404 (not 409)
    const domainErr = err instanceof ConversationDomainError ? err : null;
    if (
      domainErr?.code === 'CONTROL_EPOCH_REVOKED' &&
      !runtime.canAccessConversation(actor.actorId, thread)
    ) {
      return uniformNotFoundResponse(requestId);
    }
    return mapDomainErrorToHttpResponse(err, requestId, operationId);
  }
}
