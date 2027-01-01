import { ERR_DEEP_LINK_INVALID, type CommuteTabId } from './types';

export const COMMUTE_DEEP_LINK_SCHEME = 'opcorbit' as const;

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:@-]{1,160}$/;

function isValidEntityId(entityId: string): boolean {
  return entityId !== '.' && !entityId.includes('..') && SAFE_IDENTIFIER_PATTERN.test(entityId);
}

export function assertValidEntityId(entityId: unknown, label: string): string {
  if (typeof entityId !== 'string') {
    throw new Error(`Invalid ${label} for deep link.`);
  }
  const trimmed = entityId.replace(/^ +| +$/g, '');
  if (!isValidEntityId(trimmed)) {
    throw new Error(`Invalid ${label} for deep link.`);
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
  const schemePrefix = `${COMMUTE_DEEP_LINK_SCHEME}://`;
  if (!trimmed.startsWith(schemePrefix)) {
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

  // URL.pathname normalizes dot segments, so validate the original path.
  const encodedEntityId = /^[^/?#]*\/([^/?#]+)(?=[?#]|$)/.exec(
    trimmed.slice(schemePrefix.length),
  )?.[1];
  if (!encodedEntityId) {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link "${rawUrl}" must contain exactly one entity identifier segment.`,
    };
  }

  let entityId: string;
  try {
    entityId = decodeURIComponent(encodedEntityId);
  } catch {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link "${rawUrl}" contains invalid URL encoding.`,
    };
  }

  if (!isValidEntityId(entityId)) {
    return {
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
      message: `Deep link identifier "${entityId}" failed safety validation.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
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
