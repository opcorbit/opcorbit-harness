/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMipCli } from '../src/cli/mip-cli.js';
import { MipHttpServer } from '../src/server/http-server.js';
import { createMipRouteHandler } from '../src/server/route-handler.js';
import { bindMipServicePort } from '../src/server/service-port.js';
import type {
  BacklogSnapshot, BatchExecutionPlan, EnqueueMergeCandidateInput, HumanApprovalReceipt, MergeQueueItem,
  MipHealthResponse, MipServicePort, PipelineRunSnapshot, TriageProposal,
} from '../src/server/service-port.js';

const NOW = Date.parse('2026-12-30T00:00:00Z');
const DIGEST = 'a'.repeat(64);
const SESSION = randomBytes(32).toString('hex');
const SIGNATURE = 'fixture-signature';
const proposal: TriageProposal = {
  proposalId: 'proposal-1', proposalSha256: DIGEST, repoSlug: 'owner/repo',
  nowIso: new Date(NOW).toISOString(), issues: [],
  proposedMutations: [{ issueNumber: 1, kind: 'close_issue' }], remoteWritesExecuted: 0,
};
const plan: BatchExecutionPlan = {
  planId: 'plan-1', planSha256: DIGEST, proposalId: proposal.proposalId, repoSlug: 'owner/repo',
  units: [], waves: [], redQuarantinedQueue: [], requiresPlanApproval: false, noConflictInvariantVerified: true,
};
const run: PipelineRunSnapshot = {
  runId: 'run-1', planId: plan.planId, repoSlug: 'owner/repo', status: 'running', units: [],
  peakActiveWorkers: 1, maxConcurrency: 2, reviewWipLimit: 1, silentDowngradePermitted: false,
};
const enqueue: EnqueueMergeCandidateInput = {
  repoSlug: 'owner/repo', branchName: 'mip/candidate', runId: run.runId, unitId: 'unit-1',
};
const candidate: MergeQueueItem = {
  ...enqueue, queueItemId: 'queue-1', candidateSha: 'a'.repeat(40), status: 'queued',
};
const health: MipHealthResponse = {
  ok: true, plane: 'plane1', executionMode: 'byos_internal_self_use',
  notice: '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）',
  activeRunIds: [run.runId], queueLength: 1,
};

function approval(action: HumanApprovalReceipt['action'], targetId: string): HumanApprovalReceipt {
  return {
    v: 1, protocol: 'mip_appr.v1', receiptId: `receipt-${action}`, action, targetId, payloadSha256: DIGEST,
    approvedBy: 'operator', nonce: `nonce-${action}`, issuedAtMs: NOW - 1, expiresAtMs: NOW + 60_000, signature: SIGNATURE,
  };
}

function verifyTestReceipt(value: HumanApprovalReceipt | null | undefined) {
  if (value?.signature !== SIGNATURE || value.payloadSha256 !== DIGEST) {
    throw Object.assign(new Error('private driver error'), { code: 'ERR_APPROVAL_INVALID' });
  }
}

function mockService() {
  return {
    getHealth: vi.fn<MipServicePort['getHealth']>().mockResolvedValue(health),
    runTriage: vi.fn<MipServicePort['runTriage']>().mockResolvedValue(proposal),
    applyTriage: vi.fn<MipServicePort['applyTriage']>().mockImplementation(async ({ receipt }) => {
      verifyTestReceipt(receipt);
      return { ...proposal, remoteWritesExecuted: 1 };
    }),
    buildPlan: vi.fn<MipServicePort['buildPlan']>().mockResolvedValue(plan),
    startExecution: vi.fn<MipServicePort['startExecution']>().mockImplementation(async ({ planId, yellowApprovalReceipt }) => {
      if (planId === 'yellow-plan') verifyTestReceipt(yellowApprovalReceipt);
      return { ...run, planId };
    }),
    getRun: vi.fn<MipServicePort['getRun']>().mockImplementation(async (runId) => runId === run.runId ? run : null),
    listRuns: vi.fn<MipServicePort['listRuns']>().mockResolvedValue([run]),
    abortRun: vi.fn<MipServicePort['abortRun']>().mockResolvedValue({ ...run, status: 'aborted' }),
    listMergeQueue: vi.fn<MipServicePort['listMergeQueue']>().mockResolvedValue([candidate]),
    enqueueMergeCandidate: vi.fn<MipServicePort['enqueueMergeCandidate']>().mockResolvedValue(candidate),
    processNextMergeCandidate: vi.fn<MipServicePort['processNextMergeCandidate']>().mockResolvedValue({
      ...candidate, status: 'ready_for_human_merge',
    }),
    approveAndMerge: vi.fn<MipServicePort['approveAndMerge']>().mockImplementation(async ({ receipt }) => {
      verifyTestReceipt(receipt);
      return { ...candidate, status: 'merged' };
    }),
    rejectMergeCandidate: vi.fn<MipServicePort['rejectMergeCandidate']>().mockResolvedValue({
      ...candidate, status: 'rejected_by_human',
    }),
  } satisfies MipServicePort;
}

type Reply = { status: number; headers: Record<string, unknown>; body: unknown };

describe('MipHttpServer on IPv4 loopback', () => {
  let service: ReturnType<typeof mockService>;
  let server: MipHttpServer;
  let address: NonNullable<MipHttpServer['address']>;

  beforeEach(async () => {
    service = mockService();
    server = new MipHttpServer(service, { port: 0, sessionToken: SESSION, nowMs: () => NOW });
    address = await server.start();
  });

  afterEach(async () => { await server.stop(); });

  function send(path: string, { method = 'GET', body, headers = {} }: {
    method?: string; body?: object; headers?: Record<string, string | null | undefined>;
  } = {}): Promise<Reply> {
    const defaults: Record<string, string | null | undefined> = {
      host: `127.0.0.1:${address.port}`, authorization: `Bearer ${SESSION}`,
      ...(method === 'POST' ? { origin: address.url } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    };
    const outgoing = Object.fromEntries(Object.entries(defaults).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: address.host, port: address.port, method, path, headers: outgoing,
        setHost: false,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null });
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }

  function post(path: string, body?: object) { return send(path, { method: 'POST', body }); }

  it.each([undefined, '', '   ', 'short-token', 'abcdefghijklmnop\n'])(
    'refuses to construct either HTTP entry point with an invalid token',
    (sessionToken) => {
      const options = { port: 0, sessionToken: sessionToken as string };
      expect(() => createMipRouteHandler(service, options)).toThrow(/random Bearer session token/);
      expect(() => new MipHttpServer(service, options)).toThrow(/random Bearer session token/);
    },
  );

  it('refuses untyped callers that omit the options argument entirely', () => {
    expect(() => Reflect.apply(createMipRouteHandler, undefined, [service])).toThrow(/random Bearer session token/);
    expect(() => Reflect.construct(MipHttpServer, [service])).toThrow(/random Bearer session token/);
  });

  it('binds to IPv4 loopback on an ephemeral port and disables health caching', async () => {
    expect(address).toMatchObject({ host: '127.0.0.1', port: expect.any(Number) });
    expect(address.port).toBeGreaterThan(0);
    await expect(send('/health')).resolves.toMatchObject({
      status: 200, headers: { 'cache-control': 'no-store' }, body: health,
    });
  });

  it.each(['bad.example', '127.0.0.1.bad.example', '127.1', '127.0.0.1:65536', null])('denies Host %s', async (host) => {
    await expect(send('/health', { headers: { host } })).resolves.toMatchObject({ status: 403 });
    expect(service.getHealth).not.toHaveBeenCalled();
  });

  it.each(['LOCALHOST', '[::1]'])('accepts the loopback alias %s', async (alias) => {
    const host = `${alias}:${address.port}`;
    await expect(send('/triage', {
      method: 'POST', body: { repoSlug: 'owner/repo' },
      headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' },
    })).resolves.toMatchObject({ status: 200 });
  });

  it.each([
    { origin: 'http://remote.example' }, { origin: 'http://localhost:1' },
    { origin: 'null' }, { origin: null }, { origin: 'http://localhost/path' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { 'x-forwarded-host': 'bad.example' },
  ])('rejects a browser or forwarded-host gate violation %j', async (headers) => {
    await expect(send('/triage', {
      method: 'POST', body: { repoSlug: 'owner/repo' }, headers,
    })).resolves.toMatchObject({ status: 403 });
    expect(service.runTriage).not.toHaveBeenCalled();
  });

  it.each([null, 'Bearer incorrect', `Bearer ${SESSION}, Bearer incorrect`])('requires the configured Bearer token', async (authorization) => {
    const reply = await send('/health', { headers: { authorization } });
    expect(reply).toMatchObject({ status: 401, headers: { 'www-authenticate': 'Bearer' } });
    expect(JSON.stringify(reply.body)).not.toContain(SESSION);
    expect(service.getHealth).not.toHaveBeenCalled();
  });

  it('dispatches every route and binds resource IDs to the request path', async () => {
    await expect(post('/triage', { repoSlug: 'owner/repo', config: {}, nowIso: proposal.nowIso })).resolves.toMatchObject({ status: 200, body: proposal });
    expect(service.runTriage).toHaveBeenCalledWith({ repoSlug: 'owner/repo', config: {}, nowIso: proposal.nowIso });
    expect(service.applyTriage).not.toHaveBeenCalled();
    await expect(post('/triage/apply', {
      proposalId: proposal.proposalId, receipt: approval('triage_apply', proposal.proposalId),
    })).resolves.toMatchObject({ status: 200, body: { remoteWritesExecuted: 1 } });
    await expect(post('/plan', { proposalId: proposal.proposalId, maxBatchIssuesPerPr: 2 })).resolves.toMatchObject({ status: 200, body: plan });
    await expect(send('/runs')).resolves.toMatchObject({ status: 200, body: [run] });
    await expect(post('/runs', { planId: plan.planId })).resolves.toMatchObject({ status: 200, body: run });
    await expect(send('/runs/run-1')).resolves.toMatchObject({ status: 200, body: run });
    await expect(send('/runs/missing')).resolves.toMatchObject({ status: 404 });
    await expect(post('/runs/run-1/abort', { runId: 'different', reason: 'operator' })).resolves.toMatchObject({ status: 200, body: { status: 'aborted' } });
    expect(service.abortRun).toHaveBeenCalledWith({ runId: run.runId, reason: 'operator' });
    await expect(send('/merge-queue')).resolves.toMatchObject({ status: 200, body: [candidate] });
    await expect(post('/merge-queue/enqueue', enqueue)).resolves.toMatchObject({ status: 200, body: candidate });
    await expect(post('/merge-queue/process-next')).resolves.toMatchObject({ status: 200, body: { status: 'ready_for_human_merge' } });
    expect(service.approveAndMerge).not.toHaveBeenCalled();
    await expect(post('/merge-queue/queue-1/approve', {
      receipt: approval('merge_queue_execute', candidate.queueItemId),
    })).resolves.toMatchObject({ status: 200, body: { status: 'merged' } });
    await expect(post('/merge-queue/queue-1/reject', { queueItemId: 'different', reason: 'operator' }))
      .resolves.toMatchObject({ status: 200, body: { status: 'rejected_by_human' } });
    expect(service.rejectMergeCandidate).toHaveBeenCalledWith({ queueItemId: candidate.queueItemId, reason: 'operator' });
  });

  it('rejects unsafe paths, invalid JSON input, and oversized bodies before dispatch', async () => {
    await expect(send('/runs/%2e%2e/health')).resolves.toMatchObject({ status: 400 });
    await expect(send('/runs/%2f')).resolves.toMatchObject({ status: 400 });
    await expect(post('/triage', { repoSlug: 'owner/..' })).resolves.toMatchObject({ status: 400 });
    await expect(post('/triage')).resolves.toMatchObject({ status: 415 });
    await expect(post('/triage', { repoSlug: 'owner/repo', config: { test: 'a'.repeat(1024 * 1024) } }))
      .resolves.toMatchObject({ status: 413 });
    expect(service.runTriage).not.toHaveBeenCalled();
  });

  it.each([
    null, [], { staleWarnDays: 0 }, { staleCloseDays: -1 }, { staleWarnDays: 1.2 },
    { staleCloseDays: '90' }, { staleWarnDays: null }, { staleCloseDays: Number.MAX_SAFE_INTEGER + 1 },
    { staleWarnDays: 60, staleCloseDays: 59 }, { staleWranDays: 60 },
  ].map((config) => ({ config })))('rejects invalid triage thresholds before calling the engine', async ({ config }) => {
    await expect(post('/triage', { repoSlug: 'owner/repo', config })).resolves.toMatchObject({
      status: 400, body: { ok: false, code: 'MIP_INVALID_INPUT' },
    });
    expect(service.runTriage).not.toHaveBeenCalled();
  });

  it('passes positive and ordered thresholds through to the engine', async () => {
    const config = { staleWarnDays: 1, staleCloseDays: 30 };
    await expect(post('/triage', { repoSlug: 'owner/repo', config })).resolves.toMatchObject({ status: 200 });
    expect(service.runTriage).toHaveBeenCalledWith({ repoSlug: 'owner/repo', config, nowIso: undefined });
  });

  it('maps known validation and state errors to fixed HTTP responses', async () => {
    service.runTriage.mockRejectedValueOnce(new Error('Invalid stale thresholds'));
    await expect(post('/triage', { repoSlug: 'owner/repo' })).resolves.toMatchObject({
      status: 400, body: { ok: false, code: 'MIP_INVALID_INPUT' },
    });
    const conflicts = [
      Object.assign(new Error(SESSION), { name: 'PlanCycleError' }),
      Object.assign(new Error(SESSION), { code: 'ERR_TRIAGE_ALREADY_APPLIED' }),
      new Error('MIP pool lease refused: rejected_lease_conflict'),
      new Error('Merge candidate must come from a successful guarded execution unit'),
    ];
    for (const error of conflicts) {
      service.buildPlan.mockRejectedValueOnce(error);
      await expect(post('/plan', { proposalId: proposal.proposalId })).resolves.toMatchObject({
        status: 409, body: { ok: false, code: 'MIP_STATE_CONFLICT' },
      });
    }
  });

  it('rejects missing, malformed, expired, wrong-target and forged approvals', async () => {
    const valid = approval('triage_apply', proposal.proposalId);
    for (const receipt of [undefined, {}, { ...valid, expiresAtMs: NOW },
      { ...valid, targetId: 'other' }, { ...valid, action: 'merge_queue_execute' }]) {
      await expect(post('/triage/apply', { proposalId: proposal.proposalId, receipt })).resolves.toMatchObject({ status: 403 });
    }
    expect(service.applyTriage).not.toHaveBeenCalled();
    const forged = await post('/triage/apply', { proposalId: proposal.proposalId, receipt: { ...valid, signature: 'forged' } });
    expect(forged).toMatchObject({ status: 403, body: { ok: false, code: 'MIP_APPROVAL_FORBIDDEN' } });
    await expect(post('/triage/apply', { proposalId: proposal.proposalId, receipt: valid })).resolves.toMatchObject({ status: 200 });
    await expect(post('/runs', { planId: 'yellow-plan' })).resolves.toMatchObject({ status: 403 });
    await expect(post('/runs', {
      planId: 'yellow-plan', yellowApprovalReceipt: approval('plan_yellow_gate', 'yellow-plan'),
    })).resolves.toMatchObject({ status: 200 });
    await expect(post('/merge-queue/queue-1/approve', {})).resolves.toMatchObject({ status: 403 });
    expect(service.approveAndMerge).not.toHaveBeenCalled();
  });

  it('blocks concurrent and completed receipt replay before executing writes again', async () => {
    const receipt = approval('triage_apply', proposal.proposalId);
    let unblock!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    service.applyTriage.mockImplementationOnce(async () => { started(); await blocked; return proposal; });
    const first = post('/triage/apply', { proposalId: proposal.proposalId, receipt });
    await startedPromise;
    try {
      const replay = { ...receipt, receiptId: 'different-id' };
      await expect(post('/triage/apply', { proposalId: proposal.proposalId, receipt: replay }))
        .resolves.toMatchObject({ status: 403, body: { code: 'MIP_APPROVAL_REPLAY' } });
    } finally {
      unblock();
    }
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(post('/triage/apply', { proposalId: proposal.proposalId, receipt })).resolves.toMatchObject({ status: 403 });
    expect(service.applyTriage).toHaveBeenCalledTimes(1);
  });

  it('maps durable replay and rejected-queue state without returning driver diagnostics', async () => {
    const receipt = approval('merge_queue_execute', candidate.queueItemId);
    service.approveAndMerge.mockRejectedValueOnce(Object.assign(new Error(SESSION), { code: 'ERR_APPROVAL_REPLAYED' }));
    await expect(post('/merge-queue/queue-1/approve', { receipt })).resolves.toMatchObject({
      status: 403, body: { ok: false, code: 'MIP_APPROVAL_FORBIDDEN' },
    });
    service.approveAndMerge.mockRejectedValueOnce(new Error('Cannot merge candidate in state rejected_by_human'));
    await expect(post('/merge-queue/queue-1/approve', { receipt })).resolves.toMatchObject({
      status: 409, body: { ok: false, code: 'MIP_STATE_CONFLICT' },
    });
  });
});

const pipelineModule = '../src/pipeline-service.ts';
const approvalModule = '../src/approval-receipt.ts';
const combinedEngine = existsSync(new URL(pipelineModule, import.meta.url)) &&
  existsSync(new URL(approvalModule, import.meta.url));

it.skipIf(!combinedEngine)('joins the CLI, authenticated HTTP server and the real PipelineService', async () => {
  const { createMipPipelineService }: {
    createMipPipelineService: (dependencies: object) => MipServicePort;
  } = await import(pipelineModule);
  const { FileBackedConsumedNonceStore, HumanApprovalVerifier, signHumanApprovalReceipt }: {
    FileBackedConsumedNonceStore: new (directory: string) => unknown;
    HumanApprovalVerifier: new (key: Buffer, store: unknown, clock: () => number) => unknown;
    signHumanApprovalReceipt: (key: Buffer, claims: Omit<HumanApprovalReceipt, 'signature'>) => HumanApprovalReceipt;
  } = await import(approvalModule);
  const directory = await mkdtemp(join(tmpdir(), 'mip-combined-'));
  const approvalKey = randomBytes(32);
  const sessionToken = randomBytes(32).toString('hex');
  const enteredRepository = Promise.withResolvers<void>();
  const releaseRepository = Promise.withResolvers<void>();
  const writeCount = vi.fn(async (draft: TriageProposal) => draft.proposedMutations.length);
  const worker = vi.fn(() => { throw new Error('This fixture must stop before worker dispatch'); });
  const nowIso = new Date(NOW).toISOString();
  const current = { labels: [], updatedAt: nowIso };
  const issue = { ...current, number: 1, title: 'Display a filter', paths: ['features/today/filter.ts'] };
  const cycle = [
    { ...issue, dependsOnIssueNumbers: [2] },
    { ...current, number: 2, title: 'Display a badge', paths: ['features/inbox/badge.ts'], dependsOnIssueNumbers: [1] },
  ];
  const service = createMipPipelineService({
    verifier: new HumanApprovalVerifier(approvalKey, new FileBackedConsumedNonceStore(join(directory, 'nonces')), () => NOW),
    async fetchOpenBacklog(repoSlug: string): Promise<BacklogSnapshot> {
      return {
        repoSlug, fetchedAt: nowIso,
        issues: repoSlug.endsWith('/cycle') ? cycle : [
          issue,
          { number: 3, title: 'Retire an old filter', labels: [], updatedAt: '2026-01-01T00:00:00.000Z' },
        ],
      };
    },
    triageExecutor: writeCount,
    execution: {
      async resolveRepository() {
        enteredRepository.resolve();
        await releaseRepository.promise;
        throw new Error('Local test released the repository barrier');
      },
      resolveWorkerCommand: worker,
      stateDirectory: join(directory, 'runtime'),
      quotaFamily: 'codex',
      reviewWipProvider: { getPendingReviewCount: () => 0 },
    },
    mergeQueue: { evidenceDirectory: join(directory, 'evidence'), gateCommands: [] },
  });
  const server = new MipHttpServer(service, { port: 0, sessionToken, nowMs: () => NOW });
  let runId: string | undefined;
  try {
    const { url } = await server.start();
    const newAuth = () => ({
      origin: url, 'content-type': 'application/json', authorization: `Bearer ${sessionToken}`,
    });
    const post = (path: string, body: object) => fetch(url + path, {
      method: 'POST', headers: newAuth(), body: JSON.stringify(body),
    });
    const assertError = async (response: Response, status: number, code: string) => {
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ ok: false, code });
    };
    await assertError(await fetch(url + '/health'), 401, 'MIP_UNAUTHORIZED');
    await assertError(await fetch(url + '/health', {
      headers: { authorization: `Bearer ${randomBytes(32).toString('hex')}` },
    }), 401, 'MIP_UNAUTHORIZED');
    const healthResponse = await fetch(url + '/health', { headers: newAuth() });
    expect(healthResponse.status).toBe(200);
    expect(await healthResponse.json()).toMatchObject({ ok: true, plane: 'plane1', notice: health.notice });

    const stdout = vi.fn<(text: string) => void>();
    const stderr = vi.fn<(text: string) => void>();
    const cli = (args: string[]) => runMipCli([...args, '--runtime-url', url], { stdout, stderr, sessionToken });
    const lastOutput = <T>(): T => JSON.parse(stdout.mock.lastCall?.[0] ?? '{}') as T;
    expect(await cli(['triage', 'fixture/normal'])).toBe(0);
    const draft = lastOutput<TriageProposal>();
    expect(draft.proposedMutations).toEqual([{ kind: 'close_issue', issueNumber: 3 }]);
    expect(writeCount).not.toHaveBeenCalled();

    const approveDraft = () => signHumanApprovalReceipt(approvalKey, {
      v: 1, protocol: 'mip_appr.v1', action: 'triage_apply', targetId: draft.proposalId,
      payloadSha256: draft.proposalSha256, receiptId: randomUUID(), nonce: randomUUID(),
      approvedBy: 'local-test', issuedAtMs: NOW - 1, expiresAtMs: NOW + 1_000,
    });
    const receipt = approveDraft();
    const receiptFile = join(directory, 'receipt.json');
    await writeFile(receiptFile, JSON.stringify(receipt), { mode: 0o600 });
    expect(await cli(['triage-apply', draft.proposalId, '--receipt-file', receiptFile])).toBe(0);
    expect(lastOutput<TriageProposal>()).toMatchObject({ status: 'applied', remoteWritesExecuted: 1 });
    await assertError(await post('/triage/apply', { proposalId: draft.proposalId, receipt }),
      403, 'MIP_APPROVAL_REPLAY');
    await assertError(await post('/triage/apply', { proposalId: draft.proposalId, receipt: approveDraft() }),
      409, 'MIP_STATE_CONFLICT');
    expect(writeCount).toHaveBeenCalledTimes(1);

    await assertError(await post('/triage', { repoSlug: 'fixture/normal', config: { staleCloseDays: 1 } }),
      400, 'MIP_INVALID_INPUT');
    expect(await cli(['triage', 'fixture/cycle'])).toBe(0);
    const cycleDraft = lastOutput<TriageProposal>();
    await assertError(await post('/plan', { proposalId: cycleDraft.proposalId }), 409, 'MIP_STATE_CONFLICT');
    await assertError(await post('/merge-queue/enqueue', { ...enqueue, repoSlug: draft.repoSlug }),
      409, 'MIP_STATE_CONFLICT');

    expect(await cli(['plan', draft.proposalId])).toBe(0);
    const execution = lastOutput<BatchExecutionPlan>();
    expect(execution.units).toHaveLength(1);
    expect(execution.requiresPlanApproval).toBe(false);
    expect(await cli(['run', execution.planId])).toBe(0);
    runId = lastOutput<PipelineRunSnapshot>().runId;
    await enteredRepository.promise;
    expect(await cli(['run', execution.planId])).toBe(1);
    expect(stderr).toHaveBeenLastCalledWith('MIP runtime returned HTTP 409');
    expect(worker).not.toHaveBeenCalled();
    expect(JSON.stringify(stdout.mock.calls)).not.toContain(sessionToken);
  } finally {
    const abortRun = runId ? service.abortRun({ runId, reason: 'local test completed' }) : undefined;
    releaseRepository.resolve();
    try {
      await abortRun;
    } finally {
      await server.stop();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe('MIP CLI', () => {
  it('preserves the engine receiver and rejects a mismatched legacy health notice', async () => {
    class Engine {
      readonly #result = { ...health, notice: String(health.notice) };
      async getHealth() { return this.#result; }
    }
    const compatible = bindMipServicePort(Object.assign(new Engine(), { ...mockService(), getHealth: Engine.prototype.getHealth }));
    await expect(compatible.getHealth()).resolves.toEqual(health);
    const wrong = bindMipServicePort({ ...mockService(), getHealth: async () => ({ ...health, notice: 'different' }) });
    await expect(wrong.getHealth()).rejects.toThrow('Unexpected MIP boundary notice');
  });

  it('dispatches commands through the injected service and reads approval files only on explicit apply', async () => {
    const service = mockService();
    const stdout = vi.fn<(text: string) => void>();
    const stderr = vi.fn<(text: string) => void>();
    const directory = await mkdtemp(join(tmpdir(), 'mip-cli-'));
    try {
      const receiptFile = join(directory, 'receipt.json');
      const configurationFile = join(directory, 'triage.json');
      const receipt = approval('triage_apply', proposal.proposalId);
      await writeFile(receiptFile, JSON.stringify(receipt));
      const cli = (args: string[]) => runMipCli(args, { service, stdout, stderr });
      expect(await cli(['triage', 'owner/repo'])).toBe(0);
      await writeFile(configurationFile, JSON.stringify({ staleWarnDays: 0 }));
      expect(await cli(['triage', 'owner/repo', '--config-file', configurationFile])).toBe(2);
      expect(service.runTriage).toHaveBeenCalledTimes(1);
      const config = { staleWarnDays: 1, staleCloseDays: 20 };
      await writeFile(configurationFile, JSON.stringify(config));
      expect(await cli(['triage', 'owner/repo', '--config-file', configurationFile])).toBe(0);
      expect(service.runTriage).toHaveBeenLastCalledWith({ repoSlug: 'owner/repo', config, nowIso: undefined });
      expect(await cli(['triage-apply', proposal.proposalId])).toBe(2);
      expect(service.applyTriage).not.toHaveBeenCalled();
      expect(await cli(['triage-apply', proposal.proposalId, '--receipt-file', receiptFile])).toBe(0);
      expect(service.applyTriage).toHaveBeenCalledWith({ proposalId: proposal.proposalId, receipt });
      expect(await cli(['plan', proposal.proposalId, '--max-batch-issues-per-pr', '2'])).toBe(0);
      expect(await cli(['run', plan.planId])).toBe(0);
      expect(await cli(['run', 'get', run.runId])).toBe(0);
      expect(await cli(['merge-queue', 'process-next'])).toBe(0);
      expect(await cli(['merge-queue', 'list'])).toBe(0);
      expect(service.processNextMergeCandidate).toHaveBeenCalledTimes(1);
      expect(service.approveAndMerge).not.toHaveBeenCalled();
      expect(JSON.stringify(stdout.mock.calls)).not.toContain(SIGNATURE);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses the configured token and shuts down through the injected signal', async () => {
    const stop = new AbortController();
    let listening!: (url: string) => void;
    const address = new Promise<string>((resolve) => { listening = resolve; });
    const serving = runMipCli(['serve', '--port', '0'], {
      service: mockService(), signal: stop.signal, sessionToken: SESSION,
      stdout: (line) => listening((JSON.parse(line) as { url: string }).url),
    });
    try {
      const url = await address;
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect((await fetch(`${url}/health`)).status).toBe(401);
      const response = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${SESSION}` } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(health);
    } finally {
      stop.abort();
      expect(await serving).toBe(0);
    }
  });
  it('sends separate CLI invocations to the same authenticated runtime over HTTP', async () => {
    const service = mockService();
    service.buildPlan.mockImplementationOnce(async ({ proposalId }) => {
      if (!service.runTriage.mock.calls.length) throw new Error('Unknown triage proposal');
      expect(proposalId).toBe(proposal.proposalId);
      return plan;
    });
    const server = new MipHttpServer(service, { port: 0, sessionToken: SESSION, nowMs: () => NOW });
    const { url } = await server.start();
    const stdout = vi.fn<(text: string) => void>();
    const stderr = vi.fn<(text: string) => void>();
    const options = { stdout, stderr, sessionToken: SESSION };
    try {
      expect(await runMipCli(['triage', 'owner/repo', '--runtime-url', url], options)).toBe(0);
      expect(await runMipCli(['plan', proposal.proposalId, '--runtime-url', url], options)).toBe(0);
      expect(service.runTriage).toHaveBeenCalledTimes(1);
      expect(service.buildPlan).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalled();
      expect(JSON.stringify(stdout.mock.calls)).not.toContain(SESSION);
      expect(await runMipCli(['triage', 'owner/repo', '--runtime-url', 'http://invalid.example'], options)).toBe(2);
    } finally {
      await server.stop();
    }
  });

  it('generates a private token when serve has no configured token', async () => {
    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', undefined);
    const service = mockService();
    const stop = new AbortController();
    const listening = Promise.withResolvers<string>();
    const stdout = vi.fn((line: string) => listening.resolve((JSON.parse(line) as { url: string }).url));
    const serving = runMipCli(['serve', '--port', '0'], { service, signal: stop.signal, stdout });
    try {
      const url = await Promise.race([
        listening.promise, serving.then((code) => { throw new Error(`serve exited before listening (${code})`); }),
      ]);
      expect((await fetch(`${url}/health`)).status).toBe(401);
      expect((await fetch(`${url}/health`, { headers: { authorization: `Bearer ${SESSION}` } })).status).toBe(401);
      expect(service.getHealth).not.toHaveBeenCalled();
      expect(JSON.parse(stdout.mock.calls[0]?.[0] ?? '{}')).toEqual({
        url, port: expect.any(Number), host: '127.0.0.1',
      });
    } finally {
      stop.abort();
      vi.unstubAllEnvs();
      expect(await serving).toBe(0);
    }
  });

  it.each(['', '   ', 'short-token'])('refuses to start when the configured serve token is invalid', async (token) => {
    vi.stubEnv('PLANE1_MIP_SESSION_TOKEN', token);
    try {
      const stdout = vi.fn<(text: string) => void>();
      const stderr = vi.fn<(text: string) => void>();
      const signal = AbortSignal.timeout(1000);
      expect(await runMipCli(['serve', '--port', '0'], { service: mockService(), stdout, stderr, signal })).toBe(2);
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('PLANE1_MIP_SESSION_TOKEN'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

});
