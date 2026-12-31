import { beforeEach, describe, expect, it } from 'vitest';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import { resetResearchP11Engine } from '@/domain/conversations/research-p11';
import { resetSessionEnhanceP2Engine } from '@/domain/conversations/session-enhance-p2';
import { resetCrossToolReconcile154Engine } from '@/domain/conversations/cross-tool-reconcile-154';
import {
  GET as getResearch,
  POST as postResearch,
} from '../../../app/api/v1/research/route';
import { GET as getResearchById } from '../../../app/api/v1/research/[id]/route';
import {
  GET as getSessionTools,
  POST as postSessionTools,
} from '../../../app/api/v1/session-tools/route';
import {
  GET as getReconcile154,
  POST as postReconcile154,
} from '../../../app/api/v1/session-tools/reconcile/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

function authHeaders(
  extra: Record<string, string> = {},
  actorId = 'single_sme_owner',
): HeadersInit {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...extra,
  });
}

describe('W3-S3 Authenticated REST API Handlers (/api/v1/{research,session-tools,session-tools/reconcile})', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetResearchP11Engine();
    resetSessionEnhanceP2Engine();
    resetCrossToolReconcile154Engine();
  });

  it('enforces P0-1 signed cookie auth (401 UNAUTHENTICATED_CLEAR_SCREEN + clearClientCache=true) on all endpoints', async () => {
    const endpoints = [
      () => getResearch(new Request('http://localhost:3000/api/v1/research')),
      () =>
        getSessionTools(
          new Request('http://localhost:3000/api/v1/session-tools'),
        ),
      () =>
        getReconcile154(
          new Request('http://localhost:3000/api/v1/session-tools/reconcile'),
        ),
      () =>
        postResearch(
          new Request('http://localhost:3000/api/v1/research', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-opcorbit-actor': 'single_sme_owner', // spoofed header must be rejected!
            },
            body: JSON.stringify({ action: 'run_research' }),
          }),
        ),
    ];

    for (const invoke of endpoints) {
      const res = await invoke();
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(body.clearClientCache).toBe(true);
    }
  });

  it('enforces mandatory Idempotency-Key (400), If-Match (412), replay, 409 conflict, G05 uniform 404, and US-075 research allowlist on /api/v1/research', async () => {
    const payload = {
      action: 'run_research',
      operationId: 'op_res_001',
      projectId: 'proj_synth_pilot_a',
      query: '核查合规白皮书与未授权站点拦截',
      allowedDomains: ['docs.opcorbit.cn'],
      candidateUrls: [
        'https://docs.opcorbit.cn/public/compliance',
        'https://blocked.external.invalid/leak',
      ],
      sourceDocumentsByUrl: {
        'https://docs.opcorbit.cn/public/compliance': {
          url: 'https://docs.opcorbit.cn/public/compliance',
          title: '合规指南 v1',
          bodyText: '事实：仅允许白名单来源。',
          evidenceDate: '2026-12-28',
        },
      },
    };

    // Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingIdem = await postResearch(
      new Request('http://localhost:3000/api/v1/research', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(missingIdem.status).toBe(400);

    // Missing If-Match -> 412 PRECONDITION_REQUIRED
    const missingIfMatch = await postResearch(
      new Request('http://localhost:3000/api/v1/research', {
        method: 'POST',
        headers: authHeaders({ 'idempotency-key': 'idem_res_001' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(missingIfMatch.status).toBe(412);

    // Valid request -> 201 + ETag "v2"
    const created = await postResearch(
      new Request('http://localhost:3000/api/v1/research', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_res_001',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(payload),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');
    const createdBody = (await created.json()) as {
      data: {
        research: {
          researchId: string;
          sources: unknown[];
          blockedUnauthorizedUrls: string[];
          audit: { unauthorizedOutboundRequests: number };
        };
      };
    };
    expect(createdBody.data.research.sources).toHaveLength(1);
    expect(createdBody.data.research.blockedUnauthorizedUrls).toEqual([
      'https://blocked.external.invalid/leak',
    ]);
    expect(createdBody.data.research.audit.unauthorizedOutboundRequests).toBe(0);

    // Exact retry -> replays cleanly with X-Idempotency-Replayed: true
    const replayed = await postResearch(
      new Request('http://localhost:3000/api/v1/research', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_res_001',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(payload),
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const conflict = await postResearch(
      new Request('http://localhost:3000/api/v1/research', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_res_001',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({ ...payload, query: '篡改后的查询' }),
      }),
    );
    expect(conflict.status).toBe(409);

    // GET /api/v1/research/[id] works for authorized actor & returns G05 byte-identical 404 for nonexistent
    const found = await getResearchById(
      new Request(
        `http://localhost:3000/api/v1/research/${createdBody.data.research.researchId}`,
        { headers: authHeaders() },
      ),
      { params: Promise.resolve({ id: createdBody.data.research.researchId }) },
    );
    expect(found.status).toBe(200);

    const missing = await getResearchById(
      new Request('http://localhost:3000/api/v1/research/res_nonexistent', {
        headers: authHeaders(),
      }),
      { params: Promise.resolve({ id: 'res_nonexistent' }) },
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe(UNIFORM_NOT_FOUND_BODY);
  });

  it('serves US-083..088 flows through /api/v1/session-tools with ETag progression', async () => {
    // 1. US-083 retain-tool handoff + hijack block
    const hofRes = await postSessionTools(
      new Request('http://localhost:3000/api/v1/session-tools', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_st_01',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'create_retain_tool_handoff',
          projectId: 'proj_synth_pilot_a',
          toActorId: 'reviewer_b',
          originalToolName: 'orca',
          externalTaskRef: 'orca-wt-99',
          statePayload: 'snapshot-v1',
        }),
      }),
    );
    expect(hofRes.status).toBe(201);
    expect(hofRes.headers.get('etag')).toBe('"v2"');
    const hofData = (await hofRes.json()) as {
      data: { handoff: { contract: { handoffId: string } } };
    };

    const hijackRes = await postSessionTools(
      new Request('http://localhost:3000/api/v1/session-tools', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_st_02',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'attempt_workbench_execution',
          handoffId: hofData.data.handoff.contract.handoffId,
          attemptedAction: 'run_external_tool_directly',
        }),
      }),
    );
    expect(hijackRes.status).toBe(200);
    const hijackData = (await hijackRes.json()) as {
      data: {
        executionGuard: {
          allowed: boolean;
          dispatchesExecuted: number;
          externalToolExecutionHijackBlocked: boolean;
        };
      };
    };
    expect(hijackData.data.executionGuard.allowed).toBe(false);
    expect(hijackData.data.executionGuard.dispatchesExecuted).toBe(0);
    expect(hijackData.data.executionGuard.externalToolExecutionHijackBlocked).toBe(true);

    // 2. US-084 three-task preview -> confirm (2 work items + 1 draft)
    const prevRes = await postSessionTools(
      new Request('http://localhost:3000/api/v1/session-tools', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_st_03',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'create_three_task_preview',
          projectId: 'proj_synth_pilot_a',
          conversationId: 'conv_api_084',
          sourceSentence: '一句话交办：纪要、报价、提纲',
          now: '2026-12-28T06:00:00.000Z',
        }),
      }),
    );
    expect(prevRes.status).toBe(201);
    expect(prevRes.headers.get('etag')).toBe('"v3"');
    const prevData = (await prevRes.json()) as {
      data: { previewBatch: { previewBatchId: string; previews: unknown[] } };
    };
    expect(prevData.data.previewBatch.previews).toHaveLength(3);

    const confirmRes = await postSessionTools(
      new Request('http://localhost:3000/api/v1/session-tools', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_st_04',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'confirm_preview_conversion',
          previewBatchId: prevData.data.previewBatch.previewBatchId,
          explicitConfirmed: true,
          now: '2026-12-28T06:05:00.000Z',
        }),
      }),
    );
    expect(confirmRes.status).toBe(200);
    const confirmData = (await confirmRes.json()) as {
      data: {
        previewBatch: {
          committedWorkItemCount: number;
          committedDraftCount: number;
        };
      };
    };
    expect(confirmData.data.previewBatch.committedWorkItemCount).toBe(2);
    expect(confirmData.data.previewBatch.committedDraftCount).toBe(1);

    // 3. GET snapshot reflects state
    const snapRes = await getSessionTools(
      new Request('http://localhost:3000/api/v1/session-tools', {
        headers: authHeaders(),
      }),
    );
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as {
      data: { retainToolHandoffs: unknown[]; previewBatches: unknown[] };
    };
    expect(snapBody.data.retainToolHandoffs).toHaveLength(1);
    expect(snapBody.data.previewBatches).toHaveLength(1);
  });

  it('serves US-154 4-way reconcile over /api/v1/session-tools/reconcile including revocation body block (403) and unstopped takeover block (409)', async () => {
    const regRes = await postReconcile154(
      new Request('http://localhost:3000/api/v1/session-tools/reconcile', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_r154_01',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'register_dispatch',
          projectId: 'proj_synth_pilot_a',
          correlationId: 'corr_http_154',
          direction: 'workbench_to_external',
          sourceClientId: 'opcorbit_web',
          targetClientId: 'codex_cli',
          sourceVersion: 1,
          payloadBody: '绝密复核正文',
          expiresAt: new Date(
            Date.parse('2026-12-28T07:00:00.000Z') + 3600_000,
          ).toISOString(),
          deliveredAt: '2026-12-28T07:00:00.000Z',
          syntheticOnly: true,
          now: '2026-12-28T07:00:00.000Z',
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    expect(regRes.headers.get('etag')).toBe('"v2"');
    const regBody = (await regRes.json()) as {
      data: { exchange: { dispatchId: string } };
    };
    const dispatchId = regBody.data.exchange.dispatchId;

    // Attempt takeover while old client not stopped -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const blockedTakeover = await postReconcile154(
      new Request('http://localhost:3000/api/v1/session-tools/reconcile', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_r154_02',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'attempt_takeover',
          dispatchId,
          requestingClientId: 'opcorbit_desktop',
        }),
      }),
    );
    expect(blockedTakeover.status).toBe(409);

    // Revoke exchange -> ETag "v3"
    const revokeRes = await postReconcile154(
      new Request('http://localhost:3000/api/v1/session-tools/reconcile', {
        method: 'POST',
        headers: authHeaders({
          'idempotency-key': 'idem_r154_03',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'revoke_exchange',
          dispatchId,
          reason: '撤权后拒读正文测试',
        }),
      }),
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.headers.get('etag')).toBe('"v3"');

    // GET ?includeBody=true after revocation -> 403 FORBIDDEN_ACTION (body unreadable!)
    const readBlocked = await getReconcile154(
      new Request(
        `http://localhost:3000/api/v1/session-tools/reconcile?dispatchId=${dispatchId}&includeBody=true`,
        { headers: authHeaders() },
      ),
    );
    expect(readBlocked.status).toBe(403);
    const readBlockedText = await readBlocked.text();
    expect(readBlockedText).not.toContain('绝密复核正文');
  });
});
