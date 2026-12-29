import { z } from 'zod';
import {
  ExecutionModeSchema,
  INTERNAL_SELF_USE_NOTICE,
} from '@contracts/identity';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import { notifyControlPlaneSessionLogout } from '@/control-plane/controller';
import {
  SESSION_COOKIE_NAME,
  apiErrorResponse,
  apiSuccessResponse,
  buildDefaultMeta,
  createRequestId,
  ensureCoreStateHydratedFromPg,
  extractIdempotencyKey,
  getRuntimeState,
  mapCorePersistenceErrorToResponse,
  parseIfMatchVersion,
  persistSessionToPg,
  requireAuthContext,
} from '@/http';
import { idempotencyKeyRequiredResponse } from '@/http/errors';
import { INTERNAL_REVOKED_SESSION_HEADER } from '@/http/reverse-proxy';
import {
  SESSION_CLAIM_COOKIE_NAME,
  isHttpsRequest,
  signSessionBearerToken,
  signSessionCookieValue,
} from '@/http/auth-context';

export const dynamic = 'force-dynamic';

const SessionLoginBodySchema = z.object({
  action: z.literal('login').optional(),
  actorId: z.string().min(3).max(64),
  tenantId: z.string().min(3).max(64).optional(),
  passcode: z.string().min(1).max(256).optional(),
  password: z.string().min(1).max(256).optional(),
  authToken: z.string().min(10).max(512).optional(),
  deviceId: z.string().min(3).max(128).optional(),
  deviceType: z
    .enum(['mac_web', 'iphone_safari', 'desktop_tauri', 'mobile_rn'])
    .optional(),
  executionMode: ExecutionModeSchema.optional(),
});

const SwitchExecutionModeBodySchema = z.object({
  action: z.literal('switch_execution_mode'),
  executionMode: ExecutionModeSchema,
  reauthConfirmed: z.boolean(),
});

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

  const { actor, session } = auth.context;
  const executionMode =
    session?.executionMode ?? runtime.tenant.defaultExecutionMode;
  const policyEpoch = runtime.getTenantPolicyEpoch(actor.tenantId);
  const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);

  return apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch,
      controlEpoch,
      allowedActions: ['switch_actor', 'switch_execution_mode', 'logout'],
    }),
    data: {
      actor,
      tenant: runtime.tenant,
      session,
      executionMode,
      internalSelfUseNotice:
        executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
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
  const secureCookie = isHttpsRequest(request);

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

  // P1-9: Explicit server-side re-authorization for executionMode switch
  if (
    typeof rawBody === 'object' &&
    rawBody !== null &&
    (rawBody as { action?: unknown }).action === 'switch_execution_mode'
  ) {
    const auth = requireAuthContext(request, requestId, runtime);
    if (!auth.ok) return auth.response;

    const parsedSwitch = SwitchExecutionModeBodySchema.safeParse(rawBody);
    if (!parsedSwitch.success) {
      return apiErrorResponse({
        status: 422,
        code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
        message:
          parsedSwitch.error.issues[0]?.message ??
          'Invalid switch_execution_mode payload',
        requestId,
      });
    }

    if (!parsedSwitch.data.reauthConfirmed) {
      return apiErrorResponse({
        status: 409,
        code: 'CONFLICT_PARAMS_OR_INVALIDATED',
        message:
          'Explicit re-authorization (reauthConfirmed: true) is required to switch executionMode',
        requestId,
      });
    }

    const { actor, session } = auth.context;
    if (!session) {
      return apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Active signed session is required for executionMode switch',
        requestId,
        clearClientCache: true,
      });
    }

    // P1-1: Mandatory Idempotency-Key (400) & If-Match (412) on authenticated mode switch
    const idempotencyKey = extractIdempotencyKey(request);
    if (!idempotencyKey) {
      return idempotencyKeyRequiredResponse(requestId);
    }
    const ifMatchParsed = parseIfMatchVersion(request.headers.get('if-match'));
    if (
      ifMatchParsed.state !== 'valid' ||
      ifMatchParsed.version !== session.policyEpoch
    ) {
      return apiErrorResponse({
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match header must match current session policyEpoch (${session.policyEpoch})`,
        requestId,
      });
    }

    const prevSessionSnap = runtime.captureSessionSnapshot(session.sessionId);
    try {
      const switched = runtime.switchSessionExecutionMode({
        sessionId: session.sessionId,
        actorId: actor.actorId,
        executionMode: parsedSwitch.data.executionMode,
        reauthConfirmed: true,
      });
      if (!switched) {
        return apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Session is revoked or cannot be re-authorized',
          requestId,
          clearClientCache: true,
        });
      }

      try {
        await persistSessionToPg(
          runtime,
          switched.session,
          switched.executionMode,
        );
      } catch (pgErr) {
        runtime.restoreSessionSnapshot(session.sessionId, prevSessionSnap);
        const mapped = mapCorePersistenceErrorToResponse(pgErr, requestId);
        if (mapped) return mapped;
        throw pgErr;
      }

      const sessionToken = signSessionBearerToken(
        {
          sessionId: switched.session.sessionId,
          actorId: actor.actorId,
          tenantId: actor.tenantId,
          role: actor.role,
          expiresAtMs: Date.parse(switched.session.expiresAt),
        },
        runtime.getAuthSecret(),
      );

      const response = apiSuccessResponse({
        status: 200,
        requestId,
        meta: buildDefaultMeta({
          policyEpoch: switched.session.policyEpoch,
          controlEpoch: switched.session.controlEpoch,
          allowedActions: ['switch_actor', 'switch_execution_mode', 'logout'],
        }),
        data: {
          actor,
          tenant: runtime.tenant,
          session: switched.session,
          sessionToken,
          runId: switched.runId,
          executionMode: switched.executionMode,
          internalSelfUseNotice: switched.internalSelfUseNotice,
        },
      });

      response.cookies.set(
        SESSION_COOKIE_NAME,
        signSessionCookieValue(switched.session.sessionId, runtime.getAuthSecret()),
        {
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
          secure: secureCookie,
        },
      );
      response.cookies.set(SESSION_CLAIM_COOKIE_NAME, sessionToken, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: secureCookie,
      });

      return response;
    } catch (err) {
      const errObj =
        err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
      const errName = typeof errObj?.name === 'string' ? errObj.name : '';
      const errCode = typeof errObj?.code === 'string' ? errObj.code : '';
      const errStatus =
        typeof errObj?.status === 'number' ? errObj.status : undefined;
      const errMessage =
        typeof errObj?.message === 'string'
          ? errObj.message
          : err instanceof Error
            ? err.message
            : 'Control epoch stale or revoked';
      if (
        err instanceof ControlRevocationError ||
        errName === 'ControlRevocationError' ||
        errStatus === 409 ||
        errCode.includes('CONTROL_EPOCH') ||
        errMessage.includes('CONTROL_EPOCH')
      ) {
        return apiErrorResponse({
          status: 409,
          code: 'CONTROL_EPOCH_STALE',
          message: errMessage,
          requestId,
        });
      }
      throw err;
    }
  }

  const parsed = SessionLoginBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiErrorResponse({
      status: 422,
      code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
      message: parsed.error.issues[0]?.message ?? 'Invalid session login payload',
      requestId,
    });
  }

  // P0-1: Reject bare {"actorId": "..."} without server-verifiable credential proof!
  const passcode = parsed.data.passcode ?? parsed.data.password;
  const authToken = parsed.data.authToken;
  if (!passcode && !authToken) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message:
        'Server-verified credential (passcode or HMAC authToken) is required; bare actorId login is forbidden',
      requestId,
      clearClientCache: true,
    });
  }

  const verifiedActor = runtime.verifyActorCredentials({
    actorId: parsed.data.actorId,
    tenantId: parsed.data.tenantId,
    passcode,
    authToken,
  });
  if (!verifiedActor) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Invalid actor credentials, inactive actor, or tenant mismatch',
      requestId,
      clearClientCache: true,
    });
  }

  const session = runtime.createSession({
    actorId: verifiedActor.actorId,
    tenantId: verifiedActor.tenantId,
    deviceId: parsed.data.deviceId,
    deviceType: parsed.data.deviceType,
    executionMode: parsed.data.executionMode,
  });
  if (!session) {
    return apiErrorResponse({
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Failed to issue session for actor',
      requestId,
      clearClientCache: true,
    });
  }

  try {
    await persistSessionToPg(runtime, session, null);
  } catch (pgErr) {
    runtime.restoreSessionSnapshot(session.sessionId, {
      session: null,
      explicitMode: null,
    });
    const mapped = mapCorePersistenceErrorToResponse(pgErr, requestId);
    if (mapped) return mapped;
    throw pgErr;
  }

  const sessionToken = signSessionBearerToken(
    {
      sessionId: session.sessionId,
      actorId: verifiedActor.actorId,
      tenantId: verifiedActor.tenantId,
      role: verifiedActor.role,
      expiresAtMs: Date.parse(session.expiresAt),
    },
    runtime.getAuthSecret(),
  );

  const response = apiSuccessResponse({
    status: 201,
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: session.policyEpoch,
      controlEpoch: session.controlEpoch,
      allowedActions: ['switch_actor', 'switch_execution_mode', 'logout'],
    }),
    data: {
      actor: verifiedActor,
      tenant: runtime.tenant,
      session,
      sessionToken,
      executionMode: session.executionMode,
      internalSelfUseNotice:
        session.executionMode === 'byos_internal_self_use'
          ? INTERNAL_SELF_USE_NOTICE
          : null,
    },
  });

  response.cookies.set(
    SESSION_COOKIE_NAME,
    signSessionCookieValue(session.sessionId, runtime.getAuthSecret()),
    {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: secureCookie,
    },
  );
  response.cookies.set(SESSION_CLAIM_COOKIE_NAME, sessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: secureCookie,
  });

  return response;
}

export async function DELETE(request: Request) {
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

  // P1-1 + P1 Dual-Lock: Mandatory Idempotency-Key (400) AND If-Match (412) on session logout
  const idempotencyKey = extractIdempotencyKey(request);
  if (!idempotencyKey) {
    return idempotencyKeyRequiredResponse(requestId);
  }

  const { actor, session } = auth.context;
  const expectedPolicyEpoch =
    session?.policyEpoch ?? runtime.getTenantPolicyEpoch(actor.tenantId);
  const ifMatchParsed = parseIfMatchVersion(request.headers.get('if-match'));
  if (
    ifMatchParsed.state !== 'valid' ||
    ifMatchParsed.version !== expectedPolicyEpoch
  ) {
    return apiErrorResponse({
      status: 412,
      code: 'PRECONDITION_VERSION_MISMATCH',
      message: `If-Match header must match current session policyEpoch ("v${expectedPolicyEpoch}")`,
      requestId,
    });
  }
  const prevSnap = session
    ? runtime.captureSessionSnapshot(session.sessionId)
    : null;
  const revoked = session ? runtime.revokeSession(session.sessionId) : null;
  if (revoked) {
    try {
      await persistSessionToPg(
        runtime,
        revoked,
        runtime.getExplicitSessionAuthorizedExecutionMode(revoked.sessionId),
      );
    } catch (pgErr) {
      if (prevSnap) {
        runtime.restoreSessionSnapshot(revoked.sessionId, prevSnap);
      }
      const mapped = mapCorePersistenceErrorToResponse(pgErr, requestId);
      if (mapped) return mapped;
      throw pgErr;
    }
  }
  if (revoked?.sessionId) {
    // P0-2: Notify out-of-loop control plane of session logout immediately
    await notifyControlPlaneSessionLogout(revoked.sessionId);
  }
  const controlEpoch = runtime.controlPlane.getControlEpoch(actor.tenantId, null);

  const response = apiSuccessResponse({
    requestId,
    meta: buildDefaultMeta({
      policyEpoch: runtime.getTenantPolicyEpoch(actor.tenantId),
      controlEpoch,
      allowedActions: [],
    }),
    data: {
      loggedOut: true,
      revokedSessionId: revoked?.sessionId ?? null,
      clearClientCache: true,
    },
  });

  if (revoked?.sessionId) {
    // Internal signal intercepted & stripped by split reverse proxy to update O(1) revokedSessionIds
    response.headers.set(INTERNAL_REVOKED_SESSION_HEADER, revoked.sessionId);
  }

  response.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isHttpsRequest(request),
    maxAge: 0,
  });
  response.cookies.set(SESSION_CLAIM_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isHttpsRequest(request),
    maxAge: 0,
  });

  return response;
}
