/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  EnqueueMergeCandidateInput, HumanApprovalReceipt, MipServicePort, TriageRulesConfig,
} from './service-port.js';

type JsonObject = Record<string, unknown>;
type ApprovalAction = HumanApprovalReceipt['action'];

export interface MipRouteHandlerOptions {
  sessionToken: string;
  nowMs?: () => number;
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/;
const SAFE_SEGMENT = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_BODY_BYTES = 1024 * 1024;

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function parseHost(value: string | null): string | null {
  const host = value?.trim().toLowerCase();
  const match = host && LOOPBACK_HOST.exec(host);
  return match && Number(match[1] ?? 80) <= 65535 ? host : null;
}

function assertLoopback(request: Request): void {
  const host = parseHost(request.headers.get('host'));
  const forwardedHost = request.headers.get('x-forwarded-host');
  if (!host || (forwardedHost !== null && parseHost(forwardedHost) !== host)) {
    throw new RequestError(403, 'MIP_HOST_FORBIDDEN');
  }

  const site = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    throw new RequestError(403, 'MIP_CROSS_SITE_FORBIDDEN');
  }

  const origin = request.headers.get('origin');
  if (origin === null) {
    if (WRITES.has(request.method)) throw new RequestError(403, 'MIP_ORIGIN_REQUIRED');
    return;
  }

  const originHost = /^http:\/\/[^\s]+$/i.test(origin) ? parseHost(origin.slice(7)) : null;
  if (!originHost || new URL(`http://${originHost}`).host !== new URL(`http://${host}`).host) {
    throw new RequestError(403, 'MIP_ORIGIN_FORBIDDEN');
  }
}

export function isMipSessionToken(value: unknown): value is string {
  // The Bearer alphabet is ASCII, so the measured length is also its byte length.
  return typeof value === 'string' && value.length >= 16 && value.trim() === value &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest();
}

function authorized(header: string | null, expectedDigest: Buffer): boolean {
  const token = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  return isMipSessionToken(token) && timingSafeEqual(tokenDigest(token), expectedDigest);
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(request: Request): Promise<JsonObject> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw new RequestError(415, 'MIP_JSON_REQUIRED');
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    throw new RequestError(413, 'MIP_BODY_TOO_LARGE');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'MIP_INVALID_JSON');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        throw new RequestError(413, 'MIP_BODY_TOO_LARGE');
      }
      text += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (isRecord(body)) return body;
  } catch (error) {
    if (error instanceof RequestError) throw error;
  } finally {
    reader.releaseLock();
  }
  throw new RequestError(400, 'MIP_INVALID_JSON');
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function requiredString(body: JsonObject, key: string): string {
  const value = body[key];
  if (!nonEmpty(value)) throw new RequestError(400, 'MIP_INVALID_INPUT');
  return value;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isMipTriageConfig(value: unknown): value is Partial<TriageRulesConfig> {
  if (!isRecord(value) ||
      !Object.keys(value).every((key) => key === 'staleWarnDays' || key === 'staleCloseDays')) {
    return false;
  }
  const { staleWarnDays, staleCloseDays } = value;
  if ((staleWarnDays !== undefined && !positiveInteger(staleWarnDays)) ||
      (staleCloseDays !== undefined && !positiveInteger(staleCloseDays))) {
    return false;
  }
  return staleWarnDays === undefined || staleCloseDays === undefined || staleWarnDays <= staleCloseDays;
}

function assertReceipt(
  value: unknown, action: ApprovalAction, targetId: string, now: number,
): asserts value is HumanApprovalReceipt {
  if (!isRecord(value) || value.v !== 1 || value.protocol !== 'mip_appr.v1' ||
      value.action !== action || value.targetId !== targetId ||
      !nonEmpty(value.receiptId) || !nonEmpty(value.approvedBy) || !nonEmpty(value.nonce) ||
      !nonEmpty(value.signature) || typeof value.payloadSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.payloadSha256) ||
      !positiveInteger(value.issuedAtMs) || !positiveInteger(value.expiresAtMs) ||
      value.issuedAtMs > now || value.expiresAtMs <= now) {
    throw new RequestError(403, 'MIP_APPROVAL_FORBIDDEN');
  }
}

function enqueueCandidate(body: JsonObject): EnqueueMergeCandidateInput {
  return {
    repoSlug: requiredString(body, 'repoSlug'),
    branchName: requiredString(body, 'branchName'),
    runId: requiredString(body, 'runId'),
    unitId: requiredString(body, 'unitId'),
  };
}

function failure(error: unknown): Response {
  if (error instanceof RequestError) return json({ ok: false, code: error.code }, error.status);
  // Map the engine's domain failures without reflecting driver diagnostics.
  if (error instanceof Error) {
    if (/^Unknown (?:execution plan|triage proposal|pipeline run|merge queue item)$/.test(error.message)) {
      return json({ ok: false, code: 'MIP_NOT_FOUND' }, 404);
    }
    if (/^Cannot (?:merge|reject) candidate in state [a-z_]+$/.test(error.message) ||
        error.name === 'PlanCycleError' || error.name === 'TriageAlreadyAppliedError' ||
        error.message === 'MIP pool lease refused: rejected_lease_conflict' ||
        error.message === 'Merge candidate must come from a successful guarded execution unit' ||
        error.message === 'Main advanced. Rebase and review a new proof.') {
      return json({ ok: false, code: 'MIP_STATE_CONFLICT' }, 409);
    }
    if (error.message === 'Invalid stale thresholds' || error.message === 'Invalid execution plan' ||
        error.message === 'Invalid candidate commit SHA' ||
        error.message === 'maxBatchIssuesPerPr must be an integer between 1 and 4') {
      return json({ ok: false, code: 'MIP_INVALID_INPUT' }, 400);
    }
  }
  if (typeof error === 'object' && error !== null) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code.toUpperCase() : '';
    const status = 'status' in error ? error.status : undefined;
    if (status === 404 || /(?:NOT_FOUND|UNKNOWN_(?:RUN|PLAN|PROPOSAL|QUEUE))/.test(code)) {
      return json({ ok: false, code: 'MIP_NOT_FOUND' }, 404);
    }
    if (status === 409 || /(?:CONFLICT|INVALID_STATE|NOT_AWAITING|ALREADY_REJECTED|TRIAGE_ALREADY_APPLIED|PLAN_CYCLE)/.test(code)) {
      return json({ ok: false, code: 'MIP_STATE_CONFLICT' }, 409);
    }
    if (status === 403 || /(?:APPROVAL|RECEIPT|REPLAY|REJECTED|YELLOW_GATE)/.test(code)) {
      return json({ ok: false, code: 'MIP_APPROVAL_FORBIDDEN' }, 403);
    }
    if (status === 400 || /INVALID_(?:INPUT|REPO|GIT_REF|ARGUMENT|PARAM)/.test(code)) {
      return json({ ok: false, code: 'MIP_INVALID_INPUT' }, 400);
    }
  }
  return json({ ok: false, code: 'MIP_SERVICE_FAILURE' }, 500);
}

export function createMipRouteHandler(service: MipServicePort, options: MipRouteHandlerOptions) {
  if (!isMipSessionToken(options?.sessionToken)) {
    throw new TypeError('MIP requires a random Bearer session token of at least 16 bytes');
  }
  const expectedDigest = tokenDigest(options.sessionToken);
  const nowMs = options.nowMs ?? Date.now;
  const used = new Map<string, number>();
  const inFlight = new Set<string>();

  async function withApproval<T>(
    raw: unknown, action: ApprovalAction, targetId: string,
    invoke: (receipt: HumanApprovalReceipt) => Promise<T>,
  ): Promise<T> {
    const now = nowMs();
    assertReceipt(raw, action, targetId, now);
    for (const [key, expiresAt] of used) {
      if (expiresAt <= now) used.delete(key);
    }

    const keys = [`receipt:${raw.receiptId}`, `nonce:${raw.nonce}`];
    if (keys.some((key) => used.has(key) || inFlight.has(key))) {
      throw new RequestError(403, 'MIP_APPROVAL_REPLAY');
    }
    for (const key of keys) inFlight.add(key);
    try {
      // The service authenticates the signature and atomically consumes the receipt.
      const result = await invoke(raw);
      for (const key of keys) used.set(key, raw.expiresAtMs);
      return result;
    } finally {
      for (const key of keys) inFlight.delete(key);
    }
  }

  return async function handleMipRequest(request: Request): Promise<Response> {
    try {
      assertLoopback(request);
      if (!authorized(request.headers.get('authorization'), expectedDigest)) {
        return Response.json({ ok: false, code: 'MIP_UNAUTHORIZED' }, {
          status: 401, headers: { 'www-authenticate': 'Bearer', 'cache-control': 'no-store' },
        });
      }

      const path = new URL(request.url).pathname;
      if (request.method === 'GET') {
        switch (path) {
          case '/health': return json(await service.getHealth());
          case '/runs': return json(await service.listRuns());
          case '/merge-queue': return json(await service.listMergeQueue());
        }
      }

      const [, resource, rawId, operation, ...rest] = path.split('/');
      const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
      if (rest.length || (id !== undefined && (!SAFE_SEGMENT.test(id) || id === '.' || id === '..'))) {
        throw new RequestError(400, 'MIP_INVALID_PATH');
      }
      if (request.method === 'GET' && resource === 'runs' && id && operation === undefined) {
        const run = await service.getRun(id);
        if (!run) throw new RequestError(404, 'MIP_NOT_FOUND');
        return json(run);
      }

      if (request.method !== 'POST') throw new RequestError(404, 'MIP_NOT_FOUND');
      switch (path) {
        case '/triage': {
          const body = await readJson(request);
          const repoSlug = requiredString(body, 'repoSlug');
          const { config, nowIso } = body;
          if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug) ||
              repoSlug.split('/').some((part) => part === '.' || part === '..') ||
              (config !== undefined && !isMipTriageConfig(config)) ||
              (nowIso !== undefined && (!nonEmpty(nowIso) || !Number.isFinite(Date.parse(nowIso))))) {
            throw new RequestError(400, 'MIP_INVALID_INPUT');
          }
          return json(await service.runTriage({ repoSlug, config, nowIso }));
        }
        case '/triage/apply': {
          const body = await readJson(request);
          const proposalId = requiredString(body, 'proposalId');
          return json(await withApproval(body.receipt, 'triage_apply', proposalId,
            (receipt) => service.applyTriage({ proposalId, receipt })));
        }
        case '/plan': {
          const body = await readJson(request);
          const proposalId = requiredString(body, 'proposalId');
          const { maxBatchIssuesPerPr } = body;
          if (maxBatchIssuesPerPr !== undefined && (!positiveInteger(maxBatchIssuesPerPr) || maxBatchIssuesPerPr > 4)) {
            throw new RequestError(400, 'MIP_INVALID_INPUT');
          }
          return json(await service.buildPlan({ proposalId, maxBatchIssuesPerPr }));
        }
        case '/runs': {
          const body = await readJson(request);
          const planId = requiredString(body, 'planId');
          const approval = body.yellowApprovalReceipt;
          if (approval === null || approval === undefined) {
            // The engine checks the stored plan before admitting a run.
            return json(await service.startExecution({ planId, yellowApprovalReceipt: approval }));
          }
          return json(await withApproval(approval, 'plan_yellow_gate', planId,
            (yellowApprovalReceipt) => service.startExecution({ planId, yellowApprovalReceipt })));
        }
        case '/merge-queue/enqueue': {
          const body = await readJson(request);
          return json(await service.enqueueMergeCandidate(enqueueCandidate(body)));
        }
        case '/merge-queue/process-next':
          return json(await service.processNextMergeCandidate());
      }

      if (id && resource === 'runs' && operation === 'abort') {
        return json(await service.abortRun({ runId: id, reason: requiredString(await readJson(request), 'reason') }));
      }
      if (id && resource === 'merge-queue') {
        if (operation === 'approve') {
          const body = await readJson(request);
          return json(await withApproval(body.receipt, 'merge_queue_execute', id,
            (receipt) => service.approveAndMerge({ queueItemId: id, receipt })));
        }
        if (operation === 'reject') {
          return json(await service.rejectMergeCandidate({
            queueItemId: id, reason: requiredString(await readJson(request), 'reason'),
          }));
        }
      }
      throw new RequestError(404, 'MIP_NOT_FOUND');
    } catch (error) {
      if (error instanceof URIError) return failure(new RequestError(400, 'MIP_INVALID_PATH'));
      return failure(error);
    }
  };
}
