import { createHmac } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';

/**
 * Generates an HMAC-SHA256 actor auth token matching `src/http/auth-context.ts`
 * `verifyActorAuthToken` using the test server's `OPCORBIT_AUTH_SECRET`.
 * Never uses the disabled `x-opcorbit-actor` header bypass (P0-1).
 */
export function buildSignedAuthToken(
  actorId: string,
  secret: string = process.env.OPCORBIT_AUTH_SECRET || '',
  expiresAtMs: number = Date.now() + 5 * 60 * 1000,
): string {
  if (!secret || secret.trim().length === 0) {
    throw new Error(
      'OPCORBIT_AUTH_SECRET must be set for real credentialed Playwright E2E login',
    );
  }
  const payload = `v1.${actorId}.${Math.trunc(expiresAtMs)}`;
  const sig = createHmac('sha256', secret.trim())
    .update(`opcorbit-auth-token:${payload}`, 'utf8')
    .digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Authenticates a Playwright browser context against the real P0-1 hardened
 * `POST /api/v1/session` endpoint using a server-verified HMAC auth token.
 * Stores the signed HttpOnly `opcorbit_session` cookie into the page context.
 */
export async function authenticateSessionCookie(
  page: Page,
  actorId = 'approver_a',
): Promise<{
  sessionId: string;
  actorId: string;
  status: number;
}> {
  const authToken = buildSignedAuthToken(actorId);
  const res = await page.request.post('/api/v1/session', {
    data: {
      actorId,
      authToken,
      deviceId: `pw_${actorId}_device`,
      deviceType: 'mac_web',
    },
  });
  const status = res.status();
  if (status !== 201) {
    const text = await res.text();
    throw new Error(
      `Real P0-1 POST /api/v1/session failed (status=${status}): ${text}`,
    );
  }
  const body = (await res.json()) as {
    ok: boolean;
    data: { session: { sessionId: string }; actor: { actorId: string } };
  };
  return {
    sessionId: body.data.session.sessionId,
    actorId: body.data.actor.actorId,
    status,
  };
}

/**
 * Verifies P0-1 spoof-proof rejection: bare `{ actorId }` login without credentials
 * MUST be rejected with HTTP 401 UNAUTHENTICATED_CLEAR_SCREEN.
 */
export async function assertBareActorLoginRejected(
  request: APIRequestContext,
  actorId = 'approver_a',
): Promise<number> {
  const res = await request.post('/api/v1/session', {
    data: { actorId },
  });
  return res.status();
}
