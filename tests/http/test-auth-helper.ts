import {
  SESSION_COOKIE_NAME,
  getRuntimeState,
  type RuntimeState,
} from '@/http';
import { signSessionCookieValue } from '@/http/auth-context';

/**
 * Issues a genuine P0-1 HMAC-SHA256 signed `opcorbit_session` cookie header for
 * an actor in the active test RuntimeState (never uses the disabled `x-opcorbit-actor` bypass).
 */
export function createSignedSessionCookieHeader(
  actorId: string,
  runtime: RuntimeState = getRuntimeState(),
  deviceId = `dev_test_${actorId}`,
): string {
  const session = runtime.createSession({
    actorId,
    deviceId,
    deviceType: 'mac_web',
  });
  if (!session) {
    throw new Error(`Failed to create test session for actorId=${actorId}`);
  }
  const signed = signSessionCookieValue(
    session.sessionId,
    runtime.getAuthSecret(),
  );
  return `${SESSION_COOKIE_NAME}=${signed}`;
}

export function createSignedAuthHeaders(
  actorId: string,
  extra: Record<string, string> = {},
  runtime: RuntimeState = getRuntimeState(),
): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: createSignedSessionCookieHeader(actorId, runtime),
    ...extra,
  };
}
