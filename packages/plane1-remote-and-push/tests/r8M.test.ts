import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  CommuteRemoteStore,
  ERR_DEEP_LINK_INVALID,
  buildNeedsYouDeepLink,
  buildRunDeepLink,
  buildSessionDeepLink,
  parseCommuteDeepLink,
} from '../src/mobile/index';

const entityId = 'Task:Ops@A-7.v1';
const encodedId = 'Task%3AOps%40A-7.v1';
const routes = [
  {
    host: 'needs-you',
    mixedHost: 'NeEdS-yOu',
    result: { ok: true, route: 'needs_you', tab: 'needs_you', cardId: entityId },
    build: buildNeedsYouDeepLink,
  },
  {
    host: 'session',
    mixedHost: 'SeSsIoN',
    result: { ok: true, route: 'session', tab: 'chat', sessionId: entityId },
    build: buildSessionDeepLink,
  },
  {
    host: 'run',
    mixedHost: 'RuN',
    result: { ok: true, route: 'run', tab: 'runs', dispatchId: entityId },
    build: buildRunDeepLink,
  },
] as const;

const misroutedLinks = [
  'opcorbit://run//extra',
  'opcorbit://needs-you/one/../another',
  'opcorbit://session/one/%2e./another',
  'opcorbit://run/./extra',
  'opcorbit://session/extra/%2E',
  'opcorbit://needs-you/extra/',
] as const;

describe('R8M commute deep-link compatibility', () => {
  it.each(routes)('round-trips encoding and preserves ID casing for $host', (route) => {
    const canonicalUrl = `opcorbit://${route.host}/${encodedId}`;
    const expected = { ...route.result, url: canonicalUrl };

    expect(route.build(` ${entityId} `)).toBe(canonicalUrl);
    expect(parseCommuteDeepLink(canonicalUrl)).toEqual(expected);
    expect(
      parseCommuteDeepLink(` \topcorbit://${route.mixedHost}/Task%3aOps%40A-7%2Ev1?from=push#item\n`),
    ).toEqual(expected);
  });

  it('retains the scheme and host rules and accepts dots within non-dot IDs', () => {
    expect(parseCommuteDeepLink('OPCORBIT://run/Task')).toMatchObject({
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
    });
    expect(parseCommuteDeepLink('opcorbit://runs/Task')).toMatchObject({
      ok: false,
      code: ERR_DEEP_LINK_INVALID,
    });
    expect(parseCommuteDeepLink(buildRunDeepLink('.Task.'))).toEqual({
      ok: true,
      route: 'run',
      tab: 'runs',
      dispatchId: '.Task.',
      url: 'opcorbit://run/.Task.',
    });
    expect(parseCommuteDeepLink(buildRunDeepLink('A'.repeat(160)))).toMatchObject({
      ok: true,
      dispatchId: 'A'.repeat(160),
    });
    expect(() => buildRunDeepLink('A'.repeat(161))).toThrow();
  });
});

describe('R8M single-entity navigation', () => {
  it.each(misroutedLinks)('rejects %s without changing the selected task', (rawUrl) => {
    const unexpectedBackendCall = async () => {
      throw new Error('Opening a deep link must not call the backend');
    };
    const store = new CommuteRemoteStore({
      backend: {
        fetchAuthoritativeState: unexpectedBackendCall,
        submitNeedsYouDecision: unexpectedBackendCall,
      },
    });
    store.authenticateSession({
      actorId: 'fixture-actor',
      tenantId: 'fixture-tenant',
      deviceId: 'fixture-device',
      sessionToken: 'synthetic-in-memory-value',
      controlEpoch: 1,
    });
    expect(store.openDeepLink('opcorbit://session/Current-Task')).toMatchObject({
      ok: true,
      activeTab: 'chat',
    });
    const previous = store.getSnapshot();

    const parsed = parseCommuteDeepLink(rawUrl);
    const navigation = store.openDeepLink(rawUrl);
    expect.soft(parsed).toMatchObject({ ok: false, code: ERR_DEEP_LINK_INVALID });
    expect.soft(navigation).toMatchObject({ ok: false, code: ERR_DEEP_LINK_INVALID });
    expect(store.getSnapshot()).toEqual(previous);
  });

  it.each(routes)('refuses to build a dot identifier for $host', ({ build }) => {
    for (const id of ['.', ' . ', '..', '.%2E', '%2E']) {
      expect(() => build(id), JSON.stringify(id)).toThrow();
    }
  });
});

describe('R8M deterministic route matrix', () => {
  it('checks distinct route, syntax, encoding and URL delimiter combinations', () => {
    const validPaths = [
      ['raw punctuation', `/${entityId}`],
      ['canonical encoding', `/${encodedId}`],
      ['lowercase escapes', '/Task%3aOps%40A%2d7%2ev1'],
      ['encoded letters and digits', '/%54ask%3A%4Fps%40%41-%37.v%31'],
      ['fully encoded entity', '/%54%61%73%6B%3A%4F%70%73%40%41%2D%37%2E%76%31'],
    ] as const;
    const invalidPaths: Array<readonly [string, string]> = [
      ['missing path', ''],
      ['empty identifier', '/'],
      ['only empty segments', '///'],
      ['leading empty segment', `//${encodedId}`],
      ['trailing empty segment', `/${encodedId}/`],
      ['leading and trailing empties', `//${encodedId}//`],
      ['extra entity before', `/Other/${encodedId}`],
      ['extra entity after', `/${encodedId}/Other`],
      ['interior empty segment', `/Other//${encodedId}`],
      ['double leading slashes and extra entity', `//Other/${encodedId}`],
      ['encoded separator before', `/%2F${encodedId}`],
      ['encoded separator after', `/${encodedId}%2f`],
      ['encoded separator inside', '/Task%2FOps%40A-7.v1'],
      ['raw backslash', '/Task\\Ops%40A-7.v1'],
      ['encoded backslash', '/Task%5COps%40A-7.v1'],
      ['double encoded dot', '/%252e'],
      ['double encoded separator', '/Task%252FOps%40A-7.v1'],
      ['double encoded valid character', '/Task%253AOps%40A-7.v1'],
      ['double dot inside identifier', '/Task..Ops%40A-7.v1'],
      ['encoded double dot inside identifier', '/Task.%2eOps%40A-7.v1'],
      ['escaped query delimiter', '/Task%3FOps%40A-7.v1'],
      ['escaped fragment delimiter', '/Task%23Ops%40A-7.v1'],
      ['incomplete escape', `/${encodedId}%2`],
      ['nonhex escape', `/${encodedId}%ZZ`],
      ['invalid UTF-8', '/Task%C0%AFOps%40A-7.v1'],
      ['encoded null', `/${encodedId}%00`],
      ['encoded newline', `/${encodedId}%0A`],
      ['embedded raw newline', '/Task\n:Ops@A-7.v1'],
      ['encoded space', `/%20${encodedId}`],
      ['non-ASCII identifier', `/${encodedId}%E4%BB%BB`],
      ['overlong identifier', `/${'A'.repeat(161)}`],
    ];
    for (const dot of ['.', '..', '%2e', '%2E', '.%2e', '%2e.', '%2E%2E', '%2e%2E']) {
      invalidPaths.push(
        [`only dot ${dot}`, `/${dot}`],
        [`leading dot ${dot}`, `/${dot}/${encodedId}`],
        [`trailing dot ${dot}`, `/${encodedId}/${dot}`],
        [`interior dot ${dot}`, `/Other/${dot}/${encodedId}`],
      );
    }
    const paths = [
      ...validPaths.map(([behavior, path]) => ({ behavior, path, valid: true })),
      ...invalidPaths.map(([behavior, path]) => ({ behavior, path, valid: false })),
    ];
    const suffixes = [
      ['none', ''],
      ['query', '?from=/push/../view'],
      ['fragment', '#preview/./item'],
      ['query and fragment', '?from=%2Fpush%2F#preview//item'],
    ] as const;

    const rawInputs = new Set<string>();
    const semanticInputs = new Set<string>();
    const mismatches: Array<{ rawUrl: string; actual: unknown; expected: unknown }> = [];
    let count = 0;
    for (const route of routes) {
      const hosts = [
        ['lowercase', route.host],
        ['uppercase', route.host.toUpperCase()],
        ['mixed case', route.mixedHost],
      ] as const;
      const canonical = { ...route.result, url: `opcorbit://${route.host}/${encodedId}` };
      for (const [hostCase, host] of hosts) {
        for (const { behavior, path, valid } of paths) {
          for (const [suffixKind, suffix] of suffixes) {
            const rawUrl = `opcorbit://${host}${path}${suffix}`;
            const expected = valid ? canonical : { ok: false, code: ERR_DEEP_LINK_INVALID };
            const parsed = parseCommuteDeepLink(rawUrl);
            const actual = parsed.ok ? parsed : { ok: parsed.ok, code: parsed.code };
            if (!isDeepStrictEqual(actual, expected)) {
              mismatches.push({ rawUrl, actual, expected });
            }
            rawInputs.add(rawUrl);
            semanticInputs.add(JSON.stringify([route.host, hostCase, behavior, suffixKind]));
            count += 1;
          }
        }
      }
    }

    console.log(`R8M_CASES=${count}`);
    expect(count).toBeGreaterThanOrEqual(1024);
    expect(semanticInputs.size).toBe(count);
    expect(rawInputs.size).toBe(count);
    expect(mismatches.length, JSON.stringify(mismatches.slice(0, 8), null, 2)).toBe(0);
  });
});
