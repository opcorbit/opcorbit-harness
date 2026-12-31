/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Same-Origin Acceptance Proxy per Isolated Sample (`http://127.0.0.1:45101`-`45129`).
 *
 * Security & Read-Only Contract:
 * 1. `/__acceptance/readback`:
 *    - Strictly `GET` only -> rejects POST/PUT/PATCH/DELETE/OPTIONS with HTTP 405 (`Allow: GET`).
 *    - Strictly same-origin loopback -> rejects invalid Host, mismatched x-forwarded-host,
 *      cross-origin Origin/Referer, or cross-site Sec-Fetch-Site with HTTP 403.
 *    - Enforces browser session identity (rejects unauthenticated/revoked token with HTTP 401).
 *    - Never issues redirects (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`).
 *    - Never mutates backend state; returns live read-only projection from `projectAcceptanceReadback`.
 * 2. `/api/plane1/*`:
 *    - Applies loopback Host/Origin/Sec-Fetch-Site validation matching `route.plane1.ts`.
 *    - Injects this sample's isolated session token and proxies directly to this sample's
 *      isolated `Plane1RuntimeServer`.
 *    - Passively observes authorized GET read scope (for `activeConversationId` / `activeProjectId`)
 *      and server-side denials, and runs sample fault plans without altering product routes.
 * 3. `/cockpit`, `/_next/*`, static assets:
 *    - Proxies `GET`/`HEAD` cleanly to the stateless Next.js production asset/SSR server while
 *      preserving exact same-origin browser URLs and zero redirects.
 */

import { timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type {
  Wb30ActorContext,
  Wb30Runtime,
} from '../../../packages/plane1-cockpit-runtime/src/wb30/index.ts';
import type { Wb30FixtureRuntimeServer } from './runtime-loader.ts';
import { WB30_READBACK_PATH, assertPortNotProtected } from './catalog.ts';
import {
  projectAcceptanceReadback,
  type SessionReadObserver,
} from './readback-projector.ts';
import type { SampleFaultController, SeedBaselineMetadata } from './seeder.ts';

const SESSION_TOKEN_HEADER = 'x-opcorbit-session-token';
const DISABLE_DEFAULT_SESSION_HEADER = 'x-opcorbit-disable-default-session';
const HUMAN_CONFIRM_HEADER = 'x-opcorbit-human-confirm-token';

export interface SampleAcceptanceProxyOptions {
  readonly port: number;
  readonly nextOrigin: string;
  readonly runtimeOrigin: string;
  readonly sessionToken: string;
  readonly runtime: Wb30Runtime;
  readonly server: Wb30FixtureRuntimeServer;
  readonly actor: Wb30ActorContext;
  readonly baseline: SeedBaselineMetadata;
  readonly faultController: SampleFaultController;
}

export interface SampleAcceptanceProxyHandle {
  readonly origin: string;
  readonly port: number;
  close(): Promise<void>;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 2_097_152) {
        reject(new Error('Request body exceeded 2MB limit'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validateSameOriginHeaders(
  req: IncomingMessage,
  expectedHost: string,
  expectedOrigin: string,
  requireOriginOnWrite: boolean,
): { readonly ok: true } | { readonly ok: false; readonly status: 403; readonly code: string; readonly message: string } {
  const rawHost = (req.headers.host ?? '').trim().toLowerCase();
  if (rawHost !== expectedHost) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_ACCEPTANCE_HOST_FORBIDDEN',
      message: `Rejected Host "${rawHost}" (expected "${expectedHost}").`,
    };
  }

  const rawFwdHost = req.headers['x-forwarded-host'];
  if (typeof rawFwdHost === 'string' && rawFwdHost.trim().length > 0) {
    if (rawFwdHost.trim().toLowerCase() !== expectedHost) {
      return {
        ok: false,
        status: 403,
        code: 'ERR_ACCEPTANCE_FORWARDED_HOST_FORBIDDEN',
        message: `Rejected mismatched x-forwarded-host "${rawFwdHost}".`,
      };
    }
  }

  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      code: 'ERR_ACCEPTANCE_CROSS_SITE_FORBIDDEN',
      message: `Rejected cross-site request (Sec-Fetch-Site=${secFetchSite}).`,
    };
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';

  if (requireOriginOnWrite && isWrite && rawOrigin.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_ACCEPTANCE_ORIGIN_REQUIRED',
      message: 'Write requests require an explicit same-origin Origin header.',
    };
  }

  if (rawOrigin.length > 0 && rawOrigin !== expectedOrigin) {
    return {
      ok: false,
      status: 403,
      code: 'ERR_ACCEPTANCE_CROSS_ORIGIN_FORBIDDEN',
      message: `Rejected cross-origin Origin "${rawOrigin}" (expected "${expectedOrigin}").`,
    };
  }

  const rawReferer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
  if (rawReferer.length > 0) {
    try {
      const refOrigin = new URL(rawReferer).origin;
      if (refOrigin !== expectedOrigin) {
        return {
          ok: false,
          status: 403,
          code: 'ERR_ACCEPTANCE_CROSS_ORIGIN_REFERER',
          message: `Rejected cross-origin Referer "${rawReferer}".`,
        };
      }
    } catch {
      return {
        ok: false,
        status: 403,
        code: 'ERR_ACCEPTANCE_INVALID_REFERER',
        message: 'Rejected malformed Referer header.',
      };
    }
  }

  return { ok: true };
}

export async function startSampleAcceptanceProxy(
  options: SampleAcceptanceProxyOptions,
): Promise<SampleAcceptanceProxyHandle> {
  assertPortNotProtected(options.port, 'web');
  const expectedHost = `127.0.0.1:${options.port}`;
  const expectedOrigin = `http://${expectedHost}`;

  let activeConversationId: string | null = null;
  let activeProjectId: string | null = null;
  const observedProjectReadMessageIds = new Set<string>();
  let observedDeniedHttpWrite: SessionReadObserver['observedDeniedHttpWrite'] = null;
  let observedLatestTrial: SessionReadObserver['observedLatestTrial'] = null;

  const observer: SessionReadObserver = {
    get activeConversationId() {
      return activeConversationId;
    },
    get activeProjectId() {
      return activeProjectId;
    },
    observedProjectReadMessageIds,
    get observedDeniedHttpWrite() {
      return observedDeniedHttpWrite;
    },
    get observedLatestTrial() {
      return observedLatestTrial;
    },
  };

  function resolveEffectiveSessionToken(req: IncomingMessage): string | null {
    const rawHeader = req.headers[SESSION_TOKEN_HEADER];
    const clientToken = typeof rawHeader === 'string' ? rawHeader.trim() : null;
    const defaultDisabled = req.headers[DISABLE_DEFAULT_SESSION_HEADER] !== undefined;
    if (clientToken !== null) {
      return clientToken.length > 0 ? clientToken : null;
    }
    if (defaultDisabled) {
      return null;
    }
    return options.sessionToken;
  }

  const httpServer: Server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const reqUrl = new URL(req.url ?? '/', expectedOrigin);
      const pathname = reqUrl.pathname;

      // 1. Same-origin strictly read-only `/__acceptance/readback`
      if (pathname === WB30_READBACK_PATH) {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            {
              ok: false,
              code: 'METHOD_NOT_ALLOWED',
              message: 'Readback endpoint strictly allows GET only.',
            },
            { allow: 'GET' },
          );
          return;
        }
        const originCheck = validateSameOriginHeaders(req, expectedHost, expectedOrigin, false);
        if (!originCheck.ok) {
          sendJson(res, originCheck.status, {
            ok: false,
            code: originCheck.code,
            message: originCheck.message,
          });
          return;
        }
        const token = resolveEffectiveSessionToken(req);
        if (!token || !safeTokenEqual(token, options.sessionToken)) {
          sendJson(res, 401, {
            ok: false,
            code: 'UNAUTHENTICATED',
            message: 'Missing or unauthorized browser session identity for readback.',
          });
          return;
        }
        if (
          options.runtime.host.isActorRevoked(
            options.actor.tenantId,
            options.actor.actorId,
          )
        ) {
          sendJson(res, 403, {
            ok: false,
            code: 'ACTOR_REVOKED',
            message: 'Session actor has been revoked.',
          });
          return;
        }

        const snapshot = await projectAcceptanceReadback({
          runtime: options.runtime,
          server: options.server,
          actor: options.actor,
          baseline: options.baseline,
          observer,
        });
        sendJson(res, 200, snapshot);
        return;
      }

      // 2. `/api/plane1/*` proxied to this sample's isolated `Plane1RuntimeServer`
      if (pathname.startsWith('/api/plane1/')) {
        const originCheck = validateSameOriginHeaders(req, expectedHost, expectedOrigin, true);
        if (!originCheck.ok) {
          sendJson(res, originCheck.status, {
            ok: false,
            code: originCheck.code,
            message: originCheck.message,
          });
          return;
        }

        // Fault plan hooks that run strictly through authentic server semantics
        if (method === 'GET' && pathname === '/api/plane1/ip01/wb30/home') {
          options.faultController.onHttpHomeReadAttempt();
        }
        if (
          method === 'POST' &&
          pathname === '/api/plane1/ip01/wb30/conversations' &&
          options.faultController.consumeFirstSendFailure()
        ) {
          sendJson(res, 503, {
            ok: false,
            status: 503,
            code: 'OFFLINE_EXECUTOR_SEND_REJECTED',
            message: '离线合成执行器拒绝了首次发送，草稿已保留且未写入最近列表。',
            retryable: true,
            error: {
              code: 'OFFLINE_EXECUTOR_SEND_REJECTED',
              httpStatus: 503,
              message: '离线合成执行器拒绝了首次发送，草稿已保留且未写入最近列表。',
              retryable: true,
            },
          });
          return;
        }
        if (
          options.baseline.prototypeAccessReadonly &&
          method === 'PATCH' &&
          /^\/api\/plane1\/ip01\/wb30\/bots\/[^/]+\/access$/.test(pathname)
        ) {
          sendJson(res, 422, {
            ok: false,
            status: 422,
            code: 'CAPABILITY_UNSUPPORTED',
            message: '当前样本为权限原型只读态，不产生有效授权改动。',
            retryable: false,
            error: {
              code: 'CAPABILITY_UNSUPPORTED',
              httpStatus: 422,
              message: '当前样本为权限原型只读态，不产生有效授权改动。',
              retryable: false,
            },
          });
          return;
        }

        const targetUrl = new URL(pathname + reqUrl.search, options.runtimeOrigin);
        const forwardHeaders = new Headers();
        const accept = req.headers.accept;
        if (typeof accept === 'string') forwardHeaders.set('accept', accept);
        const contentType = req.headers['content-type'];
        if (typeof contentType === 'string') forwardHeaders.set('content-type', contentType);

        const effectiveToken = resolveEffectiveSessionToken(req);
        if (effectiveToken) {
          forwardHeaders.set(SESSION_TOKEN_HEADER, effectiveToken);
        }
        const humanConfirm = req.headers[HUMAN_CONFIRM_HEADER];
        if (typeof humanConfirm === 'string' && humanConfirm.trim().length > 0) {
          forwardHeaders.set(HUMAN_CONFIRM_HEADER, humanConfirm.trim());
        }
        forwardHeaders.set('origin', options.runtimeOrigin);

        const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        const bodyBuf = hasBody ? await readRawBody(req) : undefined;

        const upstreamRes = await fetch(targetUrl, {
          method,
          headers: forwardHeaders,
          body: hasBody && bodyBuf && bodyBuf.byteLength > 0 ? new Uint8Array(bodyBuf) : undefined,
          cache: 'no-store',
          redirect: 'error',
        });

        const upstreamContentType = upstreamRes.headers.get('content-type') ?? '';

        // Stream SSE responses directly without buffering
        if (upstreamContentType.includes('text/event-stream')) {
          res.writeHead(upstreamRes.status, {
            'content-type': upstreamContentType,
            'cache-control': 'no-store, no-transform',
            'x-accel-buffering': 'no',
          });
          if (upstreamRes.body) {
            const reader = upstreamRes.body.getReader();
            req.once('close', () => {
              void reader.cancel().catch(() => {});
            });
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!res.destroyed && value) {
                  res.write(Buffer.from(value));
                }
              }
            } catch {
              // Client disconnected
            }
          }
          if (!res.writableEnded) res.end();
          return;
        }

        const respBuf = Buffer.from(await upstreamRes.arrayBuffer());

        // Passive observation of authorized GET responses (strictly read-only session scope tracking)
        if (method === 'GET' && upstreamRes.ok && upstreamContentType.includes('application/json')) {
          try {
            const parsed = JSON.parse(respBuf.toString('utf8')) as {
              ok?: boolean;
              data?: {
                conversationId?: string;
                space?: { kind?: string; projectId?: string };
                messages?: readonly { ref?: { messageId?: string } }[];
              };
            };
            const convMatch = /^\/api\/plane1\/ip01\/wb30\/conversations\/([^/]+)$/.exec(pathname);
            if (convMatch && parsed.ok && parsed.data?.conversationId) {
              activeConversationId = parsed.data.conversationId;
              if (parsed.data.space?.kind === 'personal') {
                activeProjectId = null;
              } else if (
                parsed.data.space?.kind === 'project' &&
                typeof parsed.data.space.projectId === 'string'
              ) {
                activeProjectId = parsed.data.space.projectId;
                for (const m of parsed.data.messages ?? []) {
                  if (m.ref?.messageId) {
                    observedProjectReadMessageIds.add(m.ref.messageId);
                  }
                }
              }
            } else if (pathname === '/api/plane1/ip01/wb30/bots') {
              const spaceKind = reqUrl.searchParams.get('space');
              const projParam = reqUrl.searchParams.get('projectId');
              if (spaceKind === 'project' && projParam) {
                activeProjectId = projParam;
              }
            }
          } catch {
            // Ignore non-JSON payloads
          }

          // Post-read concurrent version bump triggers (H02-expired / B09-conflict)
          if (
            pathname === '/api/plane1/ip01/wb30/home' ||
            pathname === '/api/plane1/decisions' ||
            /^\/api\/plane1\/ip01\/wb30\/decisions\/[^/]+\/source$/.test(pathname)
          ) {
            await options.faultController.onDecisionRead(options.server);
          }
          if (/^\/api\/plane1\/ip01\/wb30\/bots\/[^/]+\/role$/.test(pathname)) {
            await options.faultController.onRoleRead();
          }
        }

        // Passive observation of committed isolated profile trials (bound to real trialId in roleStore)
        const trialMatch = /^\/api\/plane1\/ip01\/wb30\/bots\/([^/]+)\/trials$/.exec(pathname);
        if (method === 'POST' && trialMatch && upstreamRes.ok && bodyBuf) {
          try {
            const parsedReq = JSON.parse(bodyBuf.toString('utf8')) as {
              draft?: { instruction?: string };
            };
            const parsedResp = JSON.parse(respBuf.toString('utf8')) as {
              ok?: boolean;
              data?: { trialId?: string };
            };
            if (
              parsedResp.ok &&
              typeof parsedResp.data?.trialId === 'string' &&
              typeof parsedReq.draft?.instruction === 'string'
            ) {
              observedLatestTrial = Object.freeze({
                trialId: parsedResp.data.trialId,
                botId: decodeURIComponent(trialMatch[1]!),
                instruction: parsedReq.draft.instruction,
              });
            }
          } catch {
            // Ignore malformed JSON
          }
        }

        // Passive observation of real server-side 403/404 write denials
        if (
          method === 'POST' &&
          pathname === '/api/plane1/ip01/wb30/artifacts' &&
          (upstreamRes.status === 403 || upstreamRes.status === 404)
        ) {
          let targetProjectId = options.baseline.primaryProjectId;
          try {
            if (bodyBuf) {
              const parsedReq = JSON.parse(bodyBuf.toString('utf8')) as { targetProjectId?: string };
              if (typeof parsedReq.targetProjectId === 'string') {
                targetProjectId = parsedReq.targetProjectId;
              }
            }
          } catch {
            // Fallback to primaryProjectId
          }
          observedDeniedHttpWrite = Object.freeze({
            action: 'save-project-artifact',
            projectId: targetProjectId,
            httpStatus: upstreamRes.status,
          });
        }

        const outHeaders: Record<string, string> = {
          'cache-control': 'no-store, no-transform',
          'x-content-type-options': 'nosniff',
        };
        if (upstreamContentType) {
          outHeaders['content-type'] = upstreamContentType;
        }
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(respBuf);
        return;
      }

      // 3. `/cockpit` and Next.js static assets -> stateless Next.js production server
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD' });
        return;
      }
      const hostCheck = validateSameOriginHeaders(req, expectedHost, expectedOrigin, false);
      if (!hostCheck.ok) {
        sendJson(res, hostCheck.status, {
          ok: false,
          code: hostCheck.code,
          message: hostCheck.message,
        });
        return;
      }

      const nextTarget = new URL(pathname + reqUrl.search, options.nextOrigin);
      const nextHeaders = new Headers();
      if (typeof req.headers.accept === 'string') nextHeaders.set('accept', req.headers.accept);
      if (typeof req.headers['user-agent'] === 'string') {
        nextHeaders.set('user-agent', req.headers['user-agent']);
      }
      const nextRes = await fetch(nextTarget, {
        method,
        headers: nextHeaders,
        redirect: 'manual',
      });
      const nextBuf = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await nextRes.arrayBuffer());
      const outHeaders: Record<string, string> = {
        'x-content-type-options': 'nosniff',
      };
      const ct = nextRes.headers.get('content-type');
      if (ct) outHeaders['content-type'] = ct;
      const cc = nextRes.headers.get('cache-control');
      if (cc) outHeaders['cache-control'] = cc;
      res.writeHead(nextRes.status, outHeaders);
      res.end(nextBuf);
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 502, {
          ok: false,
          code: 'ACCEPTANCE_PROXY_UPSTREAM_ERROR',
          message: error instanceof Error ? error.message : 'Acceptance proxy error',
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return {
    origin: expectedOrigin,
    port: options.port,
    async close(): Promise<void> {
      options.faultController.cleanup();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
