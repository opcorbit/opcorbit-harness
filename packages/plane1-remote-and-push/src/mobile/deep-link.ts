import { ERR_DEEP_LINK_INVALID, type CommuteTabId } from './types';

export const COMMUTE_DEEP_LINK_SCHEME = 'opcorbit' as const;

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:@-]{1,160}$/;

function assertValidEntityId(entityId: string, label: string): string {
  const trimmed = entityId.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !SAFE_IDENTIFIER_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid ${label} for deep link: "${entityId}"`);
  }
  return trimmed;
}

export function buildNeedsYouDeepLink(cardId: string): string {
  const safeId = assertValidEntityId(cardId, 'cardId');
  return `${COMMUTE_DEEP_LINK_SCHEME}://needs-you/${encodeURIComponent(safeId)}`;
}

export function buildSessionDeepLink(sessionId: string): string {
  const safeId = assertValidEntityId(sessionId, 'sessionId');
  return `${COMMUTE_DEEP_LINK_SCHEME}://session/${encodeURIComponent(safeId)}`;
}

export function buildRunDeepLink(dispatchId: string): string {
  const safeId = assertValidEntityId(dispatchId, 'dispatchId');
  return `${COMMUTE_DEEP_LINK_SCHEME}://run/${encodeURIComponent(safeId)}`;
}

export type ParsedCommuteDeepLink =
  | {
      ok: true;
      route: 'needs_you';
      tab: Extract<CommuteTabId, 'needs_you'>;
      cardId: string;
      url: string;
    }
  | {
      ok: true;
      route: 'session';
      tab: Extract<CommuteTabId, 'chat'>;
      sessionId: string;
      url: string;
    }
  | {
      ok: true;
      route: 'run';
      tab: Extract<CommuteTabId, 'runs'>;
      dispatchId: string;
      url: string;
    }
  | {
      ok: false;
      code: typeof ERR_DEEP_LINK_INVALID;
      message: string;
    };

/**
 * Strictly parses OpcOrbit commute deep links:
 * - opcorbit://needs-you/:cardId
 * - opcorbit://session/:sessionId
 * - opcorbit://run/:dispatchId
 */
export function parseCommuteDeepLink(rawUrl: string): ParsedCommuteDeepLink {
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith(`${COMMUTE_DEEP_LINK_SCHEME}://`)) {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Unsupported deep link scheme: expected "${COMMUTE_DEEP_LINK_SCHEME}://".`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Malformed deep link URL "${rawUrl}".`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter((seg) => seg.length > 0);
  if (segments.length !== 1 || !segments[0]) {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link "${rawUrl}" must contain exactly one entity identifier segment.`,
    };
  }

  let entityId: string;
  try {
    entityId = decodeURIComponent(segments[0]);
  } catch {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link "${rawUrl}" contains invalid URL encoding.`,
    };
  }

  if (
    entityId.includes('..') ||
    entityId.includes('/') ||
    entityId.includes('\\') ||
    !SAFE_IDENTIFIER_PATTERN.test(entityId)
  ) {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link identifier "${entityId}" failed safety validation.`,
    };
  }

  if (host === 'needs-you') {
    return {
      ok: true,
      route: 'needs_you',
      tab: 'needs_you',
      cardId: entityId,
      url: buildNeedsYouDeepLink(entityId),
    };
  }

  if (host === 'session') {
    return {
      ok: true,
      route: 'session',
      tab: 'chat',
      sessionId: entityId,
      url: buildSessionDeepLink(entityId),
    };
  }

  if (host === 'run') {
    return {
      ok: true,
      route: 'run',
      tab: 'runs',
      dispatchId: entityId,
      url: buildRunDeepLink(entityId),
    };
  }

  return {
    ok: false,
    code: ERR_DEEP_LINK_INVALID,
    message: `Unknown commute deep link route "${host}".`,
  };
}
