import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import type { Actor, Session } from '@contracts/identity';
import type { NextResponse } from 'next/server';
import { apiErrorResponse } from './errors';
import { getRuntimeState, type RuntimeState } from './runtime-state';

export const SESSION_COOKIE_NAME = 'opcorbit_session' as const;
export const SESSION_CLAIM_COOKIE_NAME = 'opcorbit_session_claim' as const;

export const CONTROL_PLANE_AUTHORIZED_ROLES = new Set<Actor['role']>([
  'opportunity_approver',
  'sme_owner',
]);

export interface AuthenticatedContext {
  actor: Actor;
  tenantId: string;
  session: Session | null;
  authSource: 'cookie_session' | 'bearer_session' | 'actor_header';
}

export interface VerifiedSessionBearerClaims {
  sessionId: string;
  actorId: string;
  tenantId: string;
  role: Actor['role'];
  expiresAtMs: number;
}

export type AuthExtractionResult =
  | { ok: true; context: AuthenticatedContext }
  | { ok: false; response: NextResponse };

export interface StoredPasscodeHash {
  saltHex: string;
  hashHex: string;
}

declare global {
  var __opcorbitEphemeralAuthSecret: string | undefined;
}

/**
 * Resolves the server-side HMAC signing secret.
 * Uses `OPCORBIT_AUTH_SECRET` when configured, or generates a process-scoped
 * CSPRNG secret (never a static hardcoded string).
 */
export function resolveAuthSecret(explicitSecret?: string): string {
  if (explicitSecret && explicitSecret.trim().length > 0) {
    return explicitSecret.trim();
  }
  const envSecret = process.env.OPCORBIT_AUTH_SECRET?.trim();
  if (envSecret && envSecret.length > 0) {
    return envSecret;
  }
  if (!globalThis.__opcorbitEphemeralAuthSecret) {
    globalThis.__opcorbitEphemeralAuthSecret = randomBytes(32).toString('hex');
  }
  return globalThis.__opcorbitEphemeralAuthSecret;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Signs a session ID into `<sessionId>.<hmac-sha256-base64url>` for HttpOnly cookies.
 */
export function signSessionCookieValue(
  sessionId: string,
  secret?: string,
): string {
  const sig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-session:v1:${sessionId}`, 'utf8')
    .digest('base64url');
  return `${sessionId}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 signed session cookie using `crypto.timingSafeEqual`.
 * Returns the verified `sessionId` or `null` if malformed/tampered.
 */
export function verifySignedSessionCookieValue(
  rawCookieValue: string,
  secret?: string,
): string | null {
  const dotIdx = rawCookieValue.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== rawCookieValue.lastIndexOf('.')) {
    return null;
  }
  const sessionId = rawCookieValue.slice(0, dotIdx);
  const providedSig = rawCookieValue.slice(dotIdx + 1);
  if (sessionId.length === 0 || providedSig.length === 0) {
    return null;
  }
  const expectedSig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-session:v1:${sessionId}`, 'utf8')
    .digest('base64url');
  if (!timingSafeEqualStrings(providedSig, expectedSig)) {
    return null;
  }
  return sessionId;
}

/**
 * Hashes a passcode with scrypt (N=16384, r=8, p=1) for server-side credential storage.
 */
export function hashActorPasscode(
  passcode: string,
  saltHex: string = randomBytes(16).toString('hex'),
): StoredPasscodeHash {
  const derived = scryptSync(passcode, saltHex, 32);
  return {
    saltHex,
    hashHex: derived.toString('hex'),
  };
}

/**
 * Constant-time scrypt passcode verification against server-side stored hash.
 */
export function verifyActorPasscode(
  passcode: string,
  stored: StoredPasscodeHash,
): boolean {
  if (!passcode || passcode.length === 0) {
    return false;
  }
  const derived = scryptSync(passcode, stored.saltHex, 32);
  const expected = Buffer.from(stored.hashHex, 'hex');
  if (derived.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(derived, expected);
}

/**
 * Issues a short-lived HMAC-SHA256 signed auth token for server-verified actor login.
 */
export function signActorAuthToken(
  actorId: string,
  expiresAtMs: number = Date.now() + 5 * 60 * 1000,
  secret?: string,
): string {
  const payload = `v1.${actorId}.${Math.trunc(expiresAtMs)}`;
  const sig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-auth-token:${payload}`, 'utf8')
    .digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 actor auth token using `crypto.timingSafeEqual`.
 */
export function verifyActorAuthToken(
  expectedActorId: string,
  rawToken: string,
  secret?: string,
  nowMs: number = Date.now(),
): boolean {
  const parts = rawToken.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const [version, tokenActorId, expStr, providedSig] = parts;
  if (version !== 'v1' || !tokenActorId || !expStr || !providedSig) {
    return false;
  }
  if (!timingSafeEqualStrings(tokenActorId, expectedActorId)) {
    return false;
  }
  const expiresAtMs = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    return false;
  }
  const payload = `${version}.${tokenActorId}.${expStr}`;
  const expectedSig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-auth-token:${payload}`, 'utf8')
    .digest('base64url');
  return timingSafeEqualStrings(providedSig, expectedSig);
}

/**
 * Determines whether the incoming request is over HTTPS (or running in production),
 * requiring the `; Secure` cookie attribute (P2-4).
 */
export function isHttpsRequest(request: Request): boolean {
  if (process.env.NODE_ENV === 'production') {
    return true;
  }
  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === 'https') {
    return true;
  }
  return request.url.toLowerCase().startsWith('https://');
}

/**
 * P0-1: `x-opcorbit-actor` header bypass is DISABLED by default.
 * Allowed ONLY when BOTH `NODE_ENV === 'test'` AND `OPCORBIT_ALLOW_TEST_ACTOR_HEADER === '1'`.
 */
export function isTestActorHeaderAllowed(): boolean {
  return (
    process.env.NODE_ENV === 'test' &&
    process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER === '1'
  );
}

export function parseCookieHeader(
  cookieHeader: string | null,
): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key.length > 0) {
      try {
        result[key] = decodeURIComponent(value);
      } catch {
        result[key] = value;
      }
    }
  }
  return result;
}

/**
 * Signs an HMAC-SHA256 bearer/claim session token for native clients
 * (`Authorization: Bearer <token>`) and edge split-proxy control verification
 * (`opcorbit_session_claim` HttpOnly cookie).
 * Format: `v2.<sessionId>.<actorId>.<tenantId>.<role>.<expiresAtMs>.<sig>`
 */
export function signSessionBearerToken(
  params: {
    sessionId: string;
    actorId: string;
    tenantId: string;
    role: Actor['role'];
    expiresAtMs: number;
  },
  secret?: string,
): string {
  const exp = Math.trunc(params.expiresAtMs);
  const payload = `v2.${params.sessionId}.${params.actorId}.${params.tenantId}.${params.role}.${exp}`;
  const sig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-session-bearer:${payload}`, 'utf8')
    .digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 signed bearer/claim session token using `crypto.timingSafeEqual`.
 */
export function verifySessionBearerToken(
  rawToken: string,
  secret?: string,
  nowMs: number = Date.now(),
): VerifiedSessionBearerClaims | null {
  const parts = rawToken.split('.');
  if (parts.length !== 7) {
    return null;
  }
  const [version, sessionId, actorId, tenantId, roleRaw, expStr, providedSig] =
    parts;
  if (
    version !== 'v2' ||
    !sessionId ||
    !actorId ||
    !tenantId ||
    !roleRaw ||
    !expStr ||
    !providedSig
  ) {
    return null;
  }
  const expiresAtMs = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    return null;
  }
  const payload = `${version}.${sessionId}.${actorId}.${tenantId}.${roleRaw}.${expStr}`;
  const expectedSig = createHmac('sha256', resolveAuthSecret(secret))
    .update(`opcorbit-session-bearer:${payload}`, 'utf8')
    .digest('base64url');
  if (!timingSafeEqualStrings(providedSig, expectedSig)) {
    return null;
  }
  return {
    sessionId,
    actorId,
    tenantId,
    role: roleRaw as Actor['role'],
    expiresAtMs,
  };
}

/**
 * Extracts a `Bearer <token>` credential from an HTTP `Authorization` header.
 */
export function extractBearerToken(
  authorizationHeader: string | null | undefined,
): string | null {
  if (!authorizationHeader) return null;
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  return match?.[1] ?? null;
}

export type ControlCallerVerificationResult =
  | {
      authorized: true;
      sessionId: string;
      actorId: string;
      tenantId: string;
      role: Actor['role'];
      authSource: 'cookie_session' | 'bearer_session';
    }
  | {
      authorized: false;
      status: 401 | 403;
      code: 'UNAUTHENTICATED_CLEAR_SCREEN' | 'FORBIDDEN_ACTION';
      message: string;
    };

/**
 * Edge verifier for `/control/v1/*` requests (runs in the reverse proxy
 * completely outside Next.js's main event loop):
 * - Accepts either `Authorization: Bearer <HMAC-signed-session-token>` OR
 *   signed HttpOnly `opcorbit_session` + `opcorbit_session_claim` cookies.
 * - Requires caller role to be `opportunity_approver` or `sme_owner`.
 */
export function verifyControlPlaneCallerCredentials(params: {
  cookieHeader?: string | null;
  authorizationHeader?: string | null;
  authSecret?: string;
  runtime?: RuntimeState;
  nowMs?: number;
}): ControlCallerVerificationResult {
  const secret = params.authSecret ?? params.runtime?.getAuthSecret();
  const nowMs = params.nowMs ?? Date.now();

  const bearerToken = extractBearerToken(params.authorizationHeader);
  if (bearerToken !== null) {
    const claims = verifySessionBearerToken(bearerToken, secret, nowMs);
    if (!claims) {
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Bearer session token signature is invalid or expired',
      };
    }
    if (params.runtime) {
      const active = params.runtime.getActiveSession(claims.sessionId);
      if (
        !active ||
        active.actor.actorId !== claims.actorId ||
        active.actor.tenantId !== claims.tenantId
      ) {
        return {
          authorized: false,
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Bearer session is missing, expired, or revoked',
        };
      }
      if (!CONTROL_PLANE_AUTHORIZED_ROLES.has(active.actor.role)) {
        return {
          authorized: false,
          status: 403,
          code: 'FORBIDDEN_ACTION',
          message: `Role "${active.actor.role}" is not permitted to invoke control-plane revocation`,
        };
      }
      return {
        authorized: true,
        sessionId: active.session.sessionId,
        actorId: active.actor.actorId,
        tenantId: active.actor.tenantId,
        role: active.actor.role,
        authSource: 'bearer_session',
      };
    }

    if (!CONTROL_PLANE_AUTHORIZED_ROLES.has(claims.role)) {
      return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN_ACTION',
        message: `Role "${claims.role}" is not permitted to invoke control-plane revocation`,
      };
    }
    return {
      authorized: true,
      sessionId: claims.sessionId,
      actorId: claims.actorId,
      tenantId: claims.tenantId,
      role: claims.role,
      authSource: 'bearer_session',
    };
  }

  const cookies = parseCookieHeader(params.cookieHeader ?? null);
  const rawSessionCookie = cookies[SESSION_COOKIE_NAME];
  if (!rawSessionCookie) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message:
        'Control-plane revocation requires signed session cookie or Bearer session token',
    };
  }

  const sessionId = verifySignedSessionCookieValue(rawSessionCookie, secret);
  if (!sessionId) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Session cookie signature is invalid or malformed',
    };
  }

  if (params.runtime) {
    const active = params.runtime.getActiveSession(sessionId);
    if (!active) {
      return {
        authorized: false,
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Session is missing, expired, or revoked',
      };
    }
    if (!CONTROL_PLANE_AUTHORIZED_ROLES.has(active.actor.role)) {
      return {
        authorized: false,
        status: 403,
        code: 'FORBIDDEN_ACTION',
        message: `Role "${active.actor.role}" is not permitted to invoke control-plane revocation`,
      };
    }
    return {
      authorized: true,
      sessionId: active.session.sessionId,
      actorId: active.actor.actorId,
      tenantId: active.actor.tenantId,
      role: active.actor.role,
      authSource: 'cookie_session',
    };
  }

  const rawClaimCookie = cookies[SESSION_CLAIM_COOKIE_NAME];
  if (!rawClaimCookie) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Signed session role claim cookie is missing',
    };
  }
  const claims = verifySessionBearerToken(rawClaimCookie, secret, nowMs);
  if (!claims || !timingSafeEqualStrings(claims.sessionId, sessionId)) {
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHENTICATED_CLEAR_SCREEN',
      message: 'Signed session role claim cookie is invalid, expired, or mismatched',
    };
  }
  if (!CONTROL_PLANE_AUTHORIZED_ROLES.has(claims.role)) {
    return {
      authorized: false,
      status: 403,
      code: 'FORBIDDEN_ACTION',
      message: `Role "${claims.role}" is not permitted to invoke control-plane revocation`,
    };
  }
  return {
    authorized: true,
    sessionId: claims.sessionId,
    actorId: claims.actorId,
    tenantId: claims.tenantId,
    role: claims.role,
    authSource: 'cookie_session',
  };
}

/**
 * Spoof-proof actor & session extractor for /api/v1 (P0-1 + P1-2 + P2-4):
 * - Accepts EITHER an `Authorization: Bearer <HMAC-signed-session-token>` header
 *   (for native Mac/iOS clients) OR an HMAC-SHA256 signed `opcorbit_session=<sessionId>.<sig>`
 *   HttpOnly cookie verified via `crypto.timingSafeEqual`.
 * - Ignores `x-opcorbit-actor` completely unless BOTH `NODE_ENV === 'test'`
 *   AND `OPCORBIT_ALLOW_TEST_ACTOR_HEADER === '1'` are explicitly set.
 * - Revoked/expired/tampered sessions return 401 UNAUTHENTICATED_CLEAR_SCREEN
 *   with `clearClientCache: true`.
 */
export function requireAuthContext(
  request: Request,
  requestId: string,
  runtime: RuntimeState = getRuntimeState(),
): AuthExtractionResult {
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.trim().length > 0) {
    const bearerToken = extractBearerToken(authHeader);
    if (!bearerToken) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Authorization header must use Bearer <signed-session-token>',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    const secret = runtime.getAuthSecret();
    const bearerClaims = verifySessionBearerToken(bearerToken, secret);
    const legacySessionId = bearerClaims
      ? null
      : verifySignedSessionCookieValue(bearerToken, secret);
    const resolvedSessionId = bearerClaims?.sessionId ?? legacySessionId;

    if (!resolvedSessionId) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Bearer session token signature is invalid or expired',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    const active = runtime.getActiveSession(resolvedSessionId);
    if (!active) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Bearer session is missing, expired, or revoked',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    if (
      bearerClaims &&
      (bearerClaims.actorId !== active.actor.actorId ||
        bearerClaims.tenantId !== active.actor.tenantId)
    ) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Bearer session claims do not match active session',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    const headerTenant = request.headers.get('x-opcorbit-tenant')?.trim();
    if (headerTenant && headerTenant !== active.actor.tenantId) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Tenant mismatch for active session',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    return {
      ok: true,
      context: {
        actor: active.actor,
        tenantId: active.actor.tenantId,
        session: active.session,
        authSource: 'bearer_session',
      },
    };
  }

  const cookies = parseCookieHeader(request.headers.get('cookie'));
  const rawSessionCookie = cookies[SESSION_COOKIE_NAME];

  if (rawSessionCookie !== undefined) {
    const sessionId = verifySignedSessionCookieValue(
      rawSessionCookie,
      runtime.getAuthSecret(),
    );
    if (!sessionId) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Session cookie signature is invalid or malformed',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    const active = runtime.getActiveSession(sessionId);
    if (!active) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Session is missing, expired, or revoked',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    const headerTenant = request.headers.get('x-opcorbit-tenant')?.trim();
    if (headerTenant && headerTenant !== active.actor.tenantId) {
      return {
        ok: false,
        response: apiErrorResponse({
          status: 401,
          code: 'UNAUTHENTICATED_CLEAR_SCREEN',
          message: 'Tenant mismatch for active session',
          requestId,
          clearClientCache: true,
        }),
      };
    }

    return {
      ok: true,
      context: {
        actor: active.actor,
        tenantId: active.actor.tenantId,
        session: active.session,
        authSource: 'cookie_session',
      },
    };
  }

  // Strictly ignore x-opcorbit-actor unless explicitly opted-in for test harness
  if (!isTestActorHeaderAllowed()) {
    return {
      ok: false,
      response: apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Authentication required (signed session cookie missing)',
        requestId,
        clearClientCache: true,
      }),
    };
  }

  const actorHeader = request.headers.get('x-opcorbit-actor')?.trim();
  if (!actorHeader) {
    return {
      ok: false,
      response: apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Authentication required',
        requestId,
        clearClientCache: true,
      }),
    };
  }

  const actor = runtime.getActor(actorHeader);
  if (!actor || !actor.active) {
    return {
      ok: false,
      response: apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Unknown or inactive actor',
        requestId,
        clearClientCache: true,
      }),
    };
  }

  const tenantHeader = request.headers.get('x-opcorbit-tenant')?.trim();
  if (tenantHeader && tenantHeader !== actor.tenantId) {
    return {
      ok: false,
      response: apiErrorResponse({
        status: 401,
        code: 'UNAUTHENTICATED_CLEAR_SCREEN',
        message: 'Tenant header does not match actor tenant',
        requestId,
        clearClientCache: true,
      }),
    };
  }

  return {
    ok: true,
    context: {
      actor,
      tenantId: actor.tenantId,
      session: null,
      authSource: 'actor_header',
    },
  };
}
