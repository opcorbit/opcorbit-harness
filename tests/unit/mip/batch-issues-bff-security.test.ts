/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPageFile } from 'next/dist/server/lib/find-page-file';
import { NextRequest } from 'next/server';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as route from '../../../app/api/plane1/batch-issues/[...path]/route.plane1';
import BatchIssuesPage from '../../../app/cockpit/batch-issues/page.plane1';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BFF = join(ROOT, 'app/api/plane1/batch-issues/[...path]/route.plane1.ts');
const PAGE = join(ROOT, 'app/cockpit/batch-issues/page.plane1.tsx');
const VIEW = join(ROOT, 'app/cockpit/batch-issues/BatchIssuesClientView.tsx');
const DTOS = join(ROOT, 'app/cockpit/batch-issues/client-types.ts');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const HOST = 'localhost:3000';
const ORIGIN = `http://${HOST}`;
const SESSION = randomBytes(32).toString('hex');

const { headersMock } = vi.hoisted(() => ({ headersMock: vi.fn() }));
vi.mock('next/headers', () => ({ headers: headersMock }));
vi.mock('../../../app/cockpit/batch-issues/BatchIssuesClientView', () => ({
  BatchIssuesClientView: () => null,
}));

function makeRequest(method: typeof METHODS[number], additional: Record<string, string | undefined> = {}, body?: string): NextRequest {
  const headers = new Headers({ host: HOST, origin: ORIGIN, 'sec-fetch-site': 'same-origin' });
  for (const [name, value] of Object.entries(additional)) {
    if (value !== undefined) headers.set(name, value);
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  return new NextRequest(`${ORIGIN}/api/plane1/batch-issues/health?probe=ok`, { method, headers, body });
}

function context(...path: string[]) { return { params: Promise.resolve({ path }) }; }

beforeEach(() => {
  vi.stubEnv('OPCORBIT_BUILD_PROFILE', 'internal');
  vi.stubEnv('OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT', '1');
  vi.stubEnv('PLANE1_MIP_RUNTIME_URL', undefined);
  vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', undefined);
  headersMock.mockResolvedValue(new Headers({ host: HOST }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('MIP BFF commercial and browser gates', () => {
  it.each(METHODS)('returns hard 404 for %s in commercial even if explicitly enabled', async (method) => {
    vi.stubEnv('OPCORBIT_BUILD_PROFILE', 'commercial');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await route[method](makeRequest(method, { host: 'external.example' }), context('health'));
    expect(response.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(METHODS)('returns hard 404 for %s without explicit opt-in', async (method) => {
    vi.stubEnv('OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT', undefined);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await route[method](makeRequest(method), context('health'))).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { host: 'dns-rebind.example' }, { host: 'localhost.rebind.example' }, { host: '127.0.0.1:99999' },
    { host: 'localhost:3000, other' }, { host: '' }, { 'x-forwarded-host': 'external.example' },
    { 'x-forwarded-host': 'localhost:3001' }, { 'x-forwarded-host': 'localhost:3000, external.example' },
  ])('blocks untrusted Host or forwarded Host %j', async (headers) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await route.GET(makeRequest('GET', headers), context('health'))).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { origin: 'http://external.example' }, { origin: 'http://127.0.0.1:3000' },
    { origin: 'http://localhost:3001' }, { origin: 'https://localhost:3000' },
    { origin: 'http://localhost:3000/anything' }, { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
  ])('blocks cross-origin browser requests %j', async (headers) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await route.POST(makeRequest('POST', headers, '{}'), context('triage'))).status).toBe(403);
    expect((await route.GET(makeRequest('GET', headers), context('health'))).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps unrelated loopback routes outside the MIP proxy', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await route.GET(makeRequest('GET'), context('unrelated'))).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires explicit Origin on writes', async () => {
    const request = new NextRequest(`${ORIGIN}/api/plane1/batch-issues/triage`, {
      method: 'POST', headers: { host: HOST, 'content-type': 'application/json' }, body: '{}',
    });
    expect((await route.POST(request, context('triage'))).status).toBe(403);
  });

  it.each(METHODS)('does not contact the runtime without credentials on %s', async (method) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await route[method](makeRequest(method), context('health'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, code: 'MIP_SESSION_TOKEN_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'short-token', 'invalid token value'])('rejects invalid BFF token configuration', async (configured) => {
    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', configured);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await route.POST(makeRequest('POST', {}, '{}'), context('triage'))).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['', 'Bearer', 'Bearer short', 'Basic wrong', 'Bearer invalid, Bearer other'])(
    'rejects an explicit malformed Authorization header before contacting the runtime',
    async (authorization) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      expect((await route.GET(makeRequest('GET', { authorization }), context('health'))).status).toBe(401);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('forwards a client Bearer token when the BFF has no configured token', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const response = await route.GET(makeRequest('GET', { authorization: `Bearer ${SESSION}` }), context('health'));
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers(fetch.mock.calls[0]?.[1].headers).get('authorization')).toBe(`Bearer ${SESSION}`);
    expect(await response.text()).not.toContain(SESSION);
  });

  it.each([
    'http://198.51.100.10:4312', 'http://rebind.example', 'http://127.1:4312',
    'http://2130706433:4312', 'https://127.0.0.1:4312', 'http://localhost@remote.example',
    'http://remote.example@localhost', 'http://localhost/path', 'http://localhost?query', 'http://[::2]:4312',
  ])('rejects invalid upstream %s without exposing upstream settings', async (value) => {
    vi.stubEnv('PLANE1_MIP_RUNTIME_URL', value);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await route.GET(makeRequest('GET'), context('health'));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, code: 'MIP_UPSTREAM_FORBIDDEN' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([['..'], ['%2e%2e'], ['health/../triage'], ['//remote.example'], ['health?next']])(
    'rejects unsafe forwarded segment %s',
    async (segment) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      expect((await route.GET(makeRequest('GET'), context(String(segment)))).status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [undefined, 'http://127.0.0.1:4312'],
    ['http://LOCALHOST:4312/', 'http://127.0.0.1:4312'],
    ['http://[::1]:4313', 'http://[::1]:4313'],
  ])('only proxies JSON over the fixed loopback origin (%s)', async (configured, origin) => {
    vi.stubEnv('PLANE1_MIP_RUNTIME_URL', configured);
    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', SESSION);
    const fetch = vi.fn(async () => Response.json({ ok: true }, {
      headers: { 'set-cookie': 'upstream-cookie=private', 'authorization': SESSION },
    }));
    vi.stubGlobal('fetch', fetch);
    const response = await route.POST(makeRequest('POST', {
      host: 'LOCALHOST:3000', origin: ORIGIN, cookie: 'browser-cookie=private',
    }, '{"receipt":{"protocol":"mip_appr.v1"}}'), context('triage', 'apply'));
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);

    const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(target.href).toBe(`${origin}/triage/apply?probe=ok`);
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
    expect(Array.from(new Headers(init.headers).entries())).toEqual([
      ['accept', 'application/json'], ['authorization', `Bearer ${SESSION}`],
      ['content-type', 'application/json'], ['origin', origin],
    ]);
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"receipt":{"protocol":"mip_appr.v1"}}');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('authorization')).toBeNull();
    expect(await response.text()).not.toContain(SESSION);
  });

  it('refuses redirects and non-JSON responses, keeping upstream diagnostics private', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.redirect('http://external.example'))
      .mockResolvedValueOnce(new Response('<script></script>', { headers: { 'content-type': 'text/html' } }))
      .mockRejectedValueOnce(new Error(SESSION));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', SESSION);
    for (const [status, code] of [[502, 'MIP_UPSTREAM_REDIRECT'], [502, 'MIP_UPSTREAM_INVALID_RESPONSE'], [503, 'MIP_UPSTREAM_UNREACHABLE']] as const) {
      const response = await route.GET(makeRequest('GET'), context('health'));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ ok: false, code });
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('discovers the page and BFF only outside the commercial profile', async () => {
    const app = join(ROOT, 'app');
    for (const commercial of [true, false]) {
      vi.stubEnv('OPCORBIT_BUILD_PROFILE', commercial ? 'commercial' : undefined);
      vi.resetModules();
      const { default: config } = await import('../../../next.config');
      for (const route of ['cockpit/batch-issues/page', 'api/plane1/batch-issues/[...path]/route']) {
        const found = await findPageFile(app, `/${route}`, [...config.pageExtensions!], true);
        expect(found).toBe(commercial ? null : `/${route}.plane1.${route.endsWith('page') ? 'tsx' : 'ts'}`);
      }
    }
  });

  it('hard-gates server rendering and passes no credentials or other props to the client view', async () => {
    vi.stubEnv('OPCORBIT_BUILD_PROFILE', 'commercial');
    await expect(BatchIssuesPage()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
    expect(headersMock).not.toHaveBeenCalled();

    vi.stubEnv('OPCORBIT_BUILD_PROFILE', 'internal');
    vi.stubEnv('OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT', '0');
    await expect(BatchIssuesPage()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);

    vi.stubEnv('OPCORBIT_ENABLE_PLANE1_WEB_COCKPIT', '1');
    headersMock.mockResolvedValueOnce(new Headers({ host: 'external.example' }));
    await expect(BatchIssuesPage()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);

    headersMock.mockResolvedValueOnce(new Headers({ host: 'LOCALHOST:3000', 'x-forwarded-host': 'external.example' }));
    await expect(BatchIssuesPage()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);

    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', SESSION);
    const element = await BatchIssuesPage();
    expect(element.props).toEqual({});
    expect(JSON.stringify(element)).not.toContain(SESSION);
  });
});

function moduleReferences(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const add = (node: ts.Node | undefined) => imports.push(node && ts.isStringLiteralLike(node) ? node.text : '<computed>');
  function visit(node: ts.Node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

describe('MIP web module boundaries', () => {
  it('uses an HTTP-only BFF and confines cockpit imports to the existing UI and browser-local modules', () => {
    expect(moduleReferences(BFF)).toEqual(['next/server']);
    expect(moduleReferences(DTOS)).toEqual([]);
    for (const file of [PAGE, VIEW]) {
      const allow = new Set(file === PAGE ? ['./BatchIssuesClientView'] : ['./client-types']);
      for (const name of moduleReferences(file)) {
        expect(allow.has(name) || name === 'react' || name === 'next' || name.startsWith('next/') ||
          name === '@opcorbit/plane1-cockpit-ui', `${relative(ROOT, file)}: ${name}`).toBe(true);
      }
    }
  });

  it('finds no local server, driver or Node import in the cockpit UI source graph', () => {
    const ui = join(ROOT, 'packages/plane1-cockpit-ui/src');
    const visited = new Set<string>();
    const options: ts.CompilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX };
    function visit(file: string) {
      if (visited.has(file)) return;
      visited.add(file);
      for (const name of moduleReferences(file)) {
        if (name === '@opcorbit/plane1-cockpit-ui') visit(join(ui, 'index.ts'));
        else if (name.startsWith('.')) {
          const found = ts.resolveModuleName(name, file, options, ts.sys).resolvedModule?.resolvedFileName;
          expect(found, `${relative(ROOT, file)}: ${name}`).toBeDefined();
          if (!found) continue;
          const canonical = resolve(dirname(file), found);
          expect(canonical.startsWith(`${ui}/`) || [PAGE, VIEW, DTOS].includes(canonical), name).toBe(true);
          visit(canonical);
        } else {
          expect(/^(?:react(?:\/.*)?|next(?:\/.*)?|react-dom(?:\/.*)?|lucide-react)$/.test(name), name).toBe(true);
        }
      }
    }
    visit(PAGE);
    expect(visited.has(join(ui, 'index.ts'))).toBe(true);
  });
});
