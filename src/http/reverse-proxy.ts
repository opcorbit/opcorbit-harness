import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CONTROL_REVOKE_PATH } from '@contracts/http-sse';
import {
  CONTROL_AUTH_TOKEN_HEADER,
  CONTROL_HEALTH_PATH,
  CONTROL_SESSION_LOGOUT_PATH,
  CONTROL_VERIFIED_ACTOR_HEADER,
  CONTROL_VERIFIED_ROLE_HEADER,
  CONTROL_VERIFIED_SESSION_HEADER,
  CONTROL_VERIFIED_TENANT_HEADER,
} from '@/control-plane/control-worker';
import {
  SESSION_CLAIM_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  extractBearerToken,
  parseCookieHeader,
  verifyControlPlaneCallerCredentials,
  verifySessionBearerToken,
  verifySignedSessionCookieValue,
} from './auth-context';
import type { RuntimeState } from './runtime-state';

export const INTERNAL_REVOKED_SESSION_HEADER =
  'x-opcorbit-revoked-session-id' as const;

export type ProxyTarget =
  | { host: string; port: number; socketPath?: undefined }
  | { socketPath: string; host?: undefined; port?: undefined };

export type EdgeControlAuthorizationResult =
  | {
      authorized: true;
      controlAuthToken: string;
      sessionId?: string;
      tenantId?: string;
      actorId?: string;
      role?: string;
    }
  | {
      authorized: false;
      status: 401 | 403;
      code: string;
      message: string;
    };

export interface RevocationSplitProxyOptions {
  controlTarget: ProxyTarget;
  appTarget: ProxyTarget;
  controlPathPrefix?: string;
  /**
   * Optional shared out-of-loop revoked session set updated immediately on
   * `DELETE /api/v1/session` (zero main-loop calls on `/control/v1/revoke`!).
   */
  revokedSessionIds?: Set<string>;
  /**
   * Server-only secrets for verifying session cookies/Bearer on `DELETE /api/v1/session`
   * and notifying the out-of-loop control plane of session logout.
   */
  sessionAuthSecret?: string;
  controlAuthToken?: string;
  /**
   * Optional edge authenticator that inspects an incoming `/control/v1/*` request
   * (e.g. verifying the signed `HttpOnly` `opcorbit_session` cookie outside Next.js)
   * and returns the internal `x-opcorbit-control-token` when authorized.
   */
  resolveControlAuthToken?: (req: IncomingMessage) => string | null;
  /**
   * Strict P0-A edge authorizer for `/control/v1/*`:
   * Strips any untrusted client-supplied `x-opcorbit-control-token`, verifies
   * caller's signed HttpOnly cookie OR `Authorization: Bearer` token + role
   * (`opportunity_approver` / `sme_owner`), rejects unauthorized requests with
   * 401/403 before touching the control plane, and injects the server-only
   * `x-opcorbit-control-token` strictly server-side on success.
   */
  authorizeControlRequest?: (
    req: IncomingMessage,
  ) => EdgeControlAuthorizationResult;
}

/**
 * Creates a production P0-A + P0-2 edge control authenticator verifying signed HttpOnly
 * session cookies (`opcorbit_session` + `opcorbit_session_claim`) OR
 * `Authorization: Bearer <signed-session-token>` for `opportunity_approver` / `sme_owner`,
 * and checking out-of-loop `revokedSessionIds` in O(1) memory (ZERO main-loop dependency!)
 * before injecting the server-only `x-opcorbit-control-token`.
 */
export function createSessionEdgeControlAuthenticator(options: {
  controlAuthToken: string;
  authSecret?: string;
  runtime?: RuntimeState;
  revokedSessionIds?: Set<string>;
}): (req: IncomingMessage) => EdgeControlAuthorizationResult {
  const token = options.controlAuthToken.trim();
  if (token.length === 0) {
    throw new Error('controlAuthToken must be non-empty');
  }
  return (req: IncomingMessage): EdgeControlAuthorizationResult => {
    const cookieHeader = Array.isArray(req.headers.cookie)
      ? req.headers.cookie.join('; ')
      : req.headers.cookie;
    const authorizationHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;

    const verified = verifyControlPlaneCallerCredentials({
      cookieHeader,
      authorizationHeader,
      authSecret: options.authSecret,
      runtime: options.runtime,
    });
    if (!verified.authorized) {
      return {
        authorized: false,
        status: verified.status,
        code: verified.code,
        message: verified.message,
      };
    }
    if (options.revokedSessionIds?.has(verified.sessionId)) {
      return {
        authorized: false,
        status: 401,
        code: 'SESSION_REVOKED',
        message: 'Session has been logged out / revoked',
      };
    }
    return {
      authorized: true,
      controlAuthToken: token,
      sessionId: verified.sessionId,
      tenantId: verified.tenantId,
      actorId: verified.actorId,
      role: verified.role,
    };
  };
}

export interface RevocationSplitProxyStats {
  controlRequestsRouted: number;
  appRequestsRouted: number;
  lastControlRouteLatencyMs: number | null;
  lastAppRouteLatencyMs: number | null;
}

export interface RevocationSplitProxyHandle {
  server: http.Server;
  start: (port?: number, host?: string) => Promise<{ host: string; port: number; baseUrl: string }>;
  close: () => Promise<void>;
  getStats: () => RevocationSplitProxyStats;
  isControlPath: (urlPath: string) => boolean;
  revokeSessionId: (sessionId: string) => void;
  isSessionRevoked: (sessionId: string) => boolean;
}

/**
 * C01 + Round 2 Patch-1 Reverse-Proxy Revocation Bypass Router:
 * Routes `/control/v1/*` (including `/control/v1/revoke`) DIRECTLY to the
 * dedicated out-of-event-loop control-plane loopback port or Unix socket,
 * completely bypassing the main Next.js `/api/v1/*` server so event-loop stalls
 * on `/api/v1/*` NEVER delay revocation acceptance (T0 -> T1).
 */
export const TRUSTED_NATIVE_CORS_ORIGINS = new Set<string>([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

const DEV_ONLY_NATIVE_CORS_ORIGINS = new Set<string>([
  'http://127.0.0.1:1420',
  'http://localhost:1420',
]);

function resolveTrustedNativeCorsHeaders(
  req: IncomingMessage,
): Record<string, string> | null {
  const rawOrigin = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  const origin = rawOrigin?.trim();
  // Fail-closed: only allow Vite dev origins when explicitly running in development mode
  const allowDevOrigins = process.env.NODE_ENV === 'development';
  const allowed =
    Boolean(origin) &&
    (TRUSTED_NATIVE_CORS_ORIGINS.has(origin!) ||
      (allowDevOrigins && DEV_ONLY_NATIVE_CORS_ORIGINS.has(origin!)));
  if (!origin || !allowed) {
    return null;
  }
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, Content-Type, Accept, Idempotency-Key, If-Match, X-Idempotency-Replay-Only, X-Operation-Id, X-Requested-With, X-Client-Device-Type, X-OpcOrbit-Tenant',
    'Access-Control-Expose-Headers':
      'ETag, X-Idempotency-Replayed, X-OpcOrbit-Error-Reason, X-OpcOrbit-Run-Id, X-OpcOrbit-Audit-Event-Id, X-OpcOrbit-Execution-Outcome',
    'Access-Control-Max-Age': '600',
  };
}

export function createRevocationSplitProxy(
  options: RevocationSplitProxyOptions,
): RevocationSplitProxyHandle {
  const controlPrefix = options.controlPathPrefix ?? '/control/v1';
  const revokedSessionIds = options.revokedSessionIds ?? new Set<string>();

  const stats: RevocationSplitProxyStats = {
    controlRequestsRouted: 0,
    appRequestsRouted: 0,
    lastControlRouteLatencyMs: null,
    lastAppRouteLatencyMs: null,
  };

  const extractSessionIdFromRequest = (req: IncomingMessage): string | null => {
    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const bearer = extractBearerToken(authHeader);
    if (bearer) {
      const claims = verifySessionBearerToken(bearer, options.sessionAuthSecret);
      if (claims) return claims.sessionId;
    }
    const cookieHeader = Array.isArray(req.headers.cookie)
      ? req.headers.cookie.join('; ')
      : req.headers.cookie;
    const cookies = parseCookieHeader(cookieHeader ?? null);
    const rawSession = cookies[SESSION_COOKIE_NAME];
    if (rawSession) {
      const sid = verifySignedSessionCookieValue(
        rawSession,
        options.sessionAuthSecret,
      );
      if (sid) return sid;
    }
    const rawClaim = cookies[SESSION_CLAIM_COOKIE_NAME];
    if (rawClaim) {
      const claims = verifySessionBearerToken(
        rawClaim,
        options.sessionAuthSecret,
      );
      if (claims) return claims.sessionId;
    }
    return null;
  };

  const notifyControlWorkerLogout = (sessionId: string): void => {
    const token = options.controlAuthToken?.trim();
    if (!token) return;
    const body = JSON.stringify({ sessionId });
    const reqOpts: http.RequestOptions = options.controlTarget.socketPath
      ? {
          socketPath: options.controlTarget.socketPath,
          path: CONTROL_SESSION_LOGOUT_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            [CONTROL_AUTH_TOKEN_HEADER]: token,
          },
          timeout: 1000,
        }
      : {
          hostname: options.controlTarget.host,
          port: options.controlTarget.port,
          path: CONTROL_SESSION_LOGOUT_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            [CONTROL_AUTH_TOKEN_HEADER]: token,
          },
          timeout: 1000,
        };
    const ctrlReq = http.request(reqOpts, (ctrlRes) => ctrlRes.resume());
    ctrlReq.on('error', () => {});
    ctrlReq.on('timeout', () => ctrlReq.destroy());
    ctrlReq.write(body);
    ctrlReq.end();
  };

  const isControlPath = (rawUrl: string): boolean => {
    const pathname = rawUrl.split('?')[0] ?? rawUrl;
    return (
      pathname === CONTROL_REVOKE_PATH ||
      pathname === controlPrefix ||
      pathname.startsWith(`${controlPrefix}/`)
    );
  };

  /**
   * P0 Grok Fix: Public Split Proxy MUST ONLY forward `/control/v1/revoke` and `/control/v1/health`.
   * Internal control endpoints (such as `/control/v1/sessions/logout` or `/control/v1/sessions/*`)
   * are strictly blocked at the public edge with HTTP 404.
   */
  const isAllowedPublicControlPath = (rawUrl: string): boolean => {
    const pathname = rawUrl.split('?')[0] ?? rawUrl;
    return pathname === CONTROL_REVOKE_PATH || pathname === CONTROL_HEALTH_PATH;
  };

  const isSessionLogoutRequest = (req: IncomingMessage): boolean => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    return req.method === 'DELETE' && pathname === '/api/v1/session';
  };

  const forwardRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    target: ProxyTarget,
    routeKind: 'control' | 'app',
    corsHeaders: Record<string, string> | null,
  ): void => {
    const startedAt = performance.now();
    const isLogout = routeKind === 'app' && isSessionLogoutRequest(req);
    const logoutSessionIdFromReq = isLogout
      ? extractSessionIdFromRequest(req)
      : null;

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    // Always strip untrusted client-supplied internal identity headers on ALL routes
    delete headers[CONTROL_VERIFIED_SESSION_HEADER];
    delete headers[CONTROL_VERIFIED_TENANT_HEADER];
    delete headers[CONTROL_VERIFIED_ACTOR_HEADER];
    delete headers[CONTROL_VERIFIED_ROLE_HEADER];

    if (routeKind === 'control') {
      headers['x-opcorbit-control-bypass'] = 'true';
      if (!isAllowedPublicControlPath(req.url ?? '/')) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'x-opcorbit-routed-to': 'control-plane-edge-blocked',
          ...(corsHeaders ?? {}),
        });
        res.end(
          JSON.stringify({
            ok: false,
            status: 404,
            code: 'NOT_FOUND',
            message: 'Control plane endpoint not found',
          }),
        );
        return;
      }
      if (options.authorizeControlRequest) {
        // P0-A: NEVER trust client-supplied control token headers; always verify session & inject server-side
        delete headers['x-opcorbit-control-token'];
        const authResult = options.authorizeControlRequest(req);
        if (!authResult.authorized) {
          res.writeHead(authResult.status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'x-opcorbit-routed-to': 'control-plane-edge-rejected',
            ...(corsHeaders ?? {}),
          });
          res.end(
            JSON.stringify({
              ok: false,
              status: authResult.status,
              code: authResult.code,
              message: authResult.message,
              clearClientCache: authResult.status === 401,
            }),
          );
          return;
        }
        headers['x-opcorbit-control-token'] = authResult.controlAuthToken;
        if (authResult.sessionId) {
          headers[CONTROL_VERIFIED_SESSION_HEADER] = authResult.sessionId;
        }
        if (authResult.tenantId) {
          headers[CONTROL_VERIFIED_TENANT_HEADER] = authResult.tenantId;
        }
        if (authResult.actorId) {
          headers[CONTROL_VERIFIED_ACTOR_HEADER] = authResult.actorId;
        }
        if (authResult.role) {
          headers[CONTROL_VERIFIED_ROLE_HEADER] = authResult.role;
        }
      } else if (
        !headers['x-opcorbit-control-token'] &&
        options.resolveControlAuthToken
      ) {
        const resolved = options.resolveControlAuthToken(req);
        if (resolved && resolved.trim().length > 0) {
          headers['x-opcorbit-control-token'] = resolved.trim();
        }
      }
    } else {
      headers['x-opcorbit-control-bypass'] = 'false';
      // Never forward control-plane credentials to the main application server
      delete headers['x-opcorbit-control-token'];
    }

    const requestOptions: http.RequestOptions = target.socketPath
      ? {
          socketPath: target.socketPath,
          path: req.url ?? '/',
          method: req.method ?? 'GET',
          headers,
        }
      : {
          hostname: target.host,
          port: target.port,
          path: req.url ?? '/',
          method: req.method ?? 'GET',
          headers,
        };

    const upstream = http.request(requestOptions, (upstreamRes) => {
      const elapsedMs = Number((performance.now() - startedAt).toFixed(3));
      if (routeKind === 'control') {
        stats.controlRequestsRouted += 1;
        stats.lastControlRouteLatencyMs = elapsedMs;
      } else {
        stats.appRequestsRouted += 1;
        stats.lastAppRouteLatencyMs = elapsedMs;
      }

      const responseHeaders: http.OutgoingHttpHeaders = {
        ...upstreamRes.headers,
        ...(corsHeaders ?? {}),
        'x-opcorbit-routed-to': routeKind === 'control' ? 'control-plane' : 'main-app',
      };

      // P0-2 + P1 Opus Fix: Generalize response inspection so ANY backend 2xx carrying
      // INTERNAL_REVOKED_SESSION_HEADER (DELETE /api/v1/session, devices/[id]/unbind, etc.)
      // syncs revoked session ID(s) into O(1) local revokedSessionIds & strips internal header!
      const statusCode = upstreamRes.statusCode ?? 502;
      if (routeKind === 'app' && statusCode >= 200 && statusCode < 300) {
        const headerSidRaw = responseHeaders[INTERNAL_REVOKED_SESSION_HEADER];
        const sids: string[] = [];
        if (Array.isArray(headerSidRaw)) {
          for (const entry of headerSidRaw) {
            for (const part of entry.split(',')) {
              const trimmed = part.trim();
              if (trimmed) sids.push(trimmed);
            }
          }
        } else if (typeof headerSidRaw === 'string') {
          for (const part of headerSidRaw.split(',')) {
            const trimmed = part.trim();
            if (trimmed) sids.push(trimmed);
          }
        }
        if (isLogout && logoutSessionIdFromReq && !sids.includes(logoutSessionIdFromReq)) {
          sids.push(logoutSessionIdFromReq);
        }
        for (const revokedSid of sids) {
          revokedSessionIds.add(revokedSid);
          notifyControlWorkerLogout(revokedSid);
        }
      }
      delete responseHeaders[INTERNAL_REVOKED_SESSION_HEADER];

      res.writeHead(statusCode, responseHeaders);
      upstreamRes.pipe(res);
    });

    // P1-9: Propagate downstream client disconnects / SSE aborts immediately to upstream!
    const destroyUpstreamOnDisconnect = () => {
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    };
    req.once('aborted', destroyUpstreamOnDisconnect);
    res.once('close', () => {
      if (!res.writableEnded) {
        destroyUpstreamOnDisconnect();
      }
    });

    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          'Content-Type': 'application/json',
          ...(corsHeaders ?? {}),
          'x-opcorbit-routed-to': routeKind === 'control' ? 'control-plane' : 'main-app',
        });
      }
      if (!res.writableEnded) {
        // P1-11: Sanitized proxy error — NEVER interpolate raw err.message or internal paths!
        res.end(
          JSON.stringify({
            ok: false,
            status: 502,
            code: 'PROXY_UPSTREAM_UNAVAILABLE',
            message: 'Upstream service unavailable',
          }),
        );
      }
    });

    req.pipe(upstream);
  };

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const corsHeaders = resolveTrustedNativeCorsHeaders(req);
    if (req.method === 'OPTIONS' && corsHeaders) {
      res.writeHead(204, {
        ...corsHeaders,
        'Cache-Control': 'no-store',
        'x-opcorbit-routed-to': isControlPath(rawUrl)
          ? 'control-plane-cors-preflight'
          : 'main-app-cors-preflight',
      });
      res.end();
      return;
    }

    if (isControlPath(rawUrl)) {
      forwardRequest(req, res, options.controlTarget, 'control', corsHeaders);
    } else {
      forwardRequest(req, res, options.appTarget, 'app', corsHeaders);
    }
  });

  const start = (
    port = 0,
    host = '127.0.0.1',
  ): Promise<{ host: string; port: number; baseUrl: string }> =>
    new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo;
        resolve({
          host,
          port: addr.port,
          baseUrl: `http://${host}:${addr.port}`,
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

  return {
    server,
    start,
    close,
    getStats: () => ({ ...stats }),
    isControlPath,
    revokeSessionId: (sessionId: string) => {
      const trimmed = sessionId.trim();
      if (trimmed) revokedSessionIds.add(trimmed);
    },
    isSessionRevoked: (sessionId: string) =>
      revokedSessionIds.has(sessionId.trim()),
  };
}
