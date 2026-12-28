import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DualSlotS2Panel } from '@features/workboard/DualSlotS2Panel';
import { resetS2DualSlotStore } from '@/dispatch/dual-slot-s2';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { POST as postSession } from '../../../app/api/v1/session/route';
import {
  GET as getS2Overview,
  POST as postS2Run,
} from '../../../app/api/v1/dispatch/s2/route';
import {
  GET as getS2Run,
  PATCH as patchS2Run,
} from '../../../app/api/v1/dispatch/s2/runs/[runId]/route';
import {
  GET as getS2Checklists,
  POST as postS2Checklist,
} from '../../../app/api/v1/dispatch/s2/checklists/route';
import {
  GET as getS2ChecklistPlan,
  PATCH as patchS2ChecklistPlan,
} from '../../../app/api/v1/dispatch/s2/checklists/[planId]/route';

function req(
  urlPath: string,
  opts: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('cookie', opts.cookie);
  if (opts.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`https://opcorbit.local${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function loginCookie(actorId: string): Promise<string> {
  const res = await postSession(
    req('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('Wave 3 Slot 7 · Authenticated /api/v1/dispatch/s2/** & DualSlotS2Panel (P0-1 + If-Match + Idempotency-Key)', () => {
  beforeEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    resetRuntimeState();
    resetS2DualSlotStore();
  });

  afterEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
  });

  it('P0-1 Auth: rejects unauthenticated requests and spoofed x-opcorbit-actor header with 401 clearClientCache', async () => {
    const resUnauth = await getS2Overview(req('/api/v1/dispatch/s2'));
    expect(resUnauth.status).toBe(401);
    const bodyUnauth = await resUnauth.json();
    expect(bodyUnauth.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(bodyUnauth.clearClientCache).toBe(true);

    const resSpoof = await getS2Overview(
      req('/api/v1/dispatch/s2', {
        headers: { 'x-opcorbit-actor': 'approver_a' },
      }),
    );
    expect(resSpoof.status).toBe(401);
    const bodySpoof = await resSpoof.json();
    expect(bodySpoof.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
  });

  it('enforces mandatory Idempotency-Key + If-Match, replays idempotent mutations, detects param conflict, and executes 3-pair overlap proof', async () => {
    const cookie = await loginCookie('approver_a');

    // Fetch initial scheduler revision ETag
    const initialRes = await getS2Overview(
      req('/api/v1/dispatch/s2', { cookie }),
    );
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get('etag')).toBe('"v1"');

    // Missing Idempotency-Key -> 400
    const noIdem = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: { 'if-match': '"v1"' },
        body: {
          workGraphId: 'wg_http_s2_01',
          mode: 'three_pair_proof',
        },
      }),
    );
    expect(noIdem.status).toBe(400);
    expect((await noIdem.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Missing If-Match -> 412 PRECONDITION_REQUIRED
    const noIfMatch = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: { 'idempotency-key': 's2-idem-01' },
        body: {
          workGraphId: 'wg_http_s2_01',
          mode: 'three_pair_proof',
        },
      }),
    );
    expect(noIfMatch.status).toBe(412);
    expect((await noIfMatch.json()).code).toBe('PRECONDITION_REQUIRED');

    // Stale If-Match -> 412 PRECONDITION_VERSION_MISMATCH
    const staleIfMatch = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-02',
          'if-match': '"v99"',
        },
        body: {
          workGraphId: 'wg_http_s2_01',
          mode: 'three_pair_proof',
        },
      }),
    );
    expect(staleIfMatch.status).toBe(412);
    expect((await staleIfMatch.json()).code).toBe('PRECONDITION_VERSION_MISMATCH');

    // Valid 3-pair overlap proof run
    const payload = {
      runId: 's2run_http_3pair_01',
      workGraphId: 'wg_http_s2_01',
      mode: 'three_pair_proof' as const,
      taskDurationMs: 30,
    };
    const createRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-03',
          'if-match': '"v1"',
        },
        body: payload,
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('etag')).toBe('"v1"');
    const createdBody = await createRes.json();
    expect(createdBody.data.run.threePairOverlapVerified).toBe(true);
    expect(createdBody.data.run.overlapPairs.length).toBeGreaterThanOrEqual(3);
    for (const pair of createdBody.data.run.overlapPairs.slice(0, 3)) {
      expect(pair.overlapMs).toBeGreaterThan(0);
    }

    // Exact replay with same Idempotency-Key returns cached body & header
    const replayRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-03',
          'if-match': '"v1"',
        },
        body: payload,
      }),
    );
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params -> 409 conflict
    const conflictRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-03',
          'if-match': '"v2"',
        },
        body: { ...payload, workGraphId: 'wg_altered_conflict' },
      }),
    );
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).code).toBe('CONFLICT_PARAMS_OR_INVALIDATED');

    // Reject write task via custom_subgraph -> 422
    const writeRejectRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-04',
          'if-match': '"v2"',
        },
        body: {
          workGraphId: 'wg_http_write_bad',
          mode: 'custom_subgraph',
          tasks: [
            {
              nodeId: 'bad_write_node',
              title: '非法写入任务',
              readOnly: false,
              executionMode: 'byok',
            },
          ],
        },
      }),
    );
    expect(writeRejectRes.status).toBe(422);
    expect((await writeRejectRes.json()).message).toContain('S2_WRITE_TASK_REJECTED');

    // PATCH /runs/[runId]: urgent insert + safe S1 downgrade with mandatory If-Match & Idempotency-Key
    const urgentPatchRes = await patchS2Run(
      req('/api/v1/dispatch/s2/runs/s2run_http_3pair_01', {
        method: 'PATCH',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-05',
          'if-match': '"v1"',
        },
        body: {
          action: 'insert_urgent',
          task: {
            nodeId: 'urgent_http_node_01',
            title: '紧急插队只读核验',
            readOnly: true,
            executionMode: 'byok',
          },
        },
      }),
      { params: Promise.resolve({ runId: 's2run_http_3pair_01' }) },
    );
    expect(urgentPatchRes.status).toBe(200);
    expect(urgentPatchRes.headers.get('etag')).toBe('"v2"');
    const urgentBody = await urgentPatchRes.json();
    expect(urgentBody.data.run.urgentInsertedNodeIds).toContain('urgent_http_node_01');

    const downgradePatchRes = await patchS2Run(
      req('/api/v1/dispatch/s2/runs/s2run_http_3pair_01', {
        method: 'PATCH',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-06',
          'if-match': '"v2"',
        },
        body: {
          action: 'downgrade_s1',
          trigger: 'quota_breach',
          reason: 'BYOK 配额越界，安全降级 S1',
        },
      }),
      { params: Promise.resolve({ runId: 's2run_http_3pair_01' }) },
    );
    expect(downgradePatchRes.status).toBe(200);
    expect(downgradePatchRes.headers.get('etag')).toBe('"v3"');
    const downgradedBody = await downgradePatchRes.json();
    expect(downgradedBody.data.run.downgradedToS1).toBe(true);
    expect(downgradedBody.data.run.effectiveMaxConcurrency).toBe(1);
    expect(downgradedBody.data.run.status).toBe('downgraded_s1_completed');
  });

  it('G05 Uniform 404 & C01 Revocation: returns byte-identical 404 for nonexistent vs unauthorized run, and blocks mutations after revocation', async () => {
    const cookieA = await loginCookie('approver_a');
    const cookieC = await loginCookie('unauthorized_c');

    const createRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'idempotency-key': 's2-idem-07',
          'if-match': '"v1"',
        },
        body: {
          runId: 's2run_proj_a_secret',
          projectId: 'proj_synth_pilot_a',
          workGraphId: 'wg_g05_secret',
          mode: 'three_pair_proof',
          taskDurationMs: 20,
        },
      }),
    );
    expect(createRes.status).toBe(201);

    // unauthorized_c (only allowed proj_synth_pilot_b) -> byte-identical 404 vs nonexistent
    const unauthProbe = await getS2Run(
      req('/api/v1/dispatch/s2/runs/s2run_proj_a_secret', { cookie: cookieC }),
      { params: Promise.resolve({ runId: 's2run_proj_a_secret' }) },
    );
    const missingProbe = await getS2Run(
      req('/api/v1/dispatch/s2/runs/s2run_does_not_exist', { cookie: cookieC }),
      { params: Promise.resolve({ runId: 's2run_does_not_exist' }) },
    );
    expect(unauthProbe.status).toBe(404);
    expect(missingProbe.status).toBe(404);
    const unauthText = await unauthProbe.text();
    const missingText = await missingProbe.text();
    expect(unauthText).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(missingText).toBe(UNIFORM_NOT_FOUND_BODY);

    // C01 control-plane epoch bump -> 409 CONTROL_EPOCH_STALE on mutation
    const runtime = resetRuntimeState();
    const cookieRev = await loginCookie('approver_a');
    runtime.controlPlane.bumpControlEpoch('tenant_synth_001', null);

    const revokedRes = await postS2Run(
      req('/api/v1/dispatch/s2', {
        method: 'POST',
        cookie: cookieRev,
        headers: {
          'idempotency-key': 's2-idem-08',
          'if-match': '"v2"',
        },
        body: {
          workGraphId: 'wg_revoked',
          mode: 'three_pair_proof',
        },
      }),
    );
    expect(revokedRes.status).toBe(409);
    expect((await revokedRes.json()).code).toBe('CONTROL_EPOCH_STALE');
  });

  it('US-095 HTTP: partitions 122-item checklist into 16 non-auto-chained batches (<= 8 nodes), rejects autoChain: true, enforces per-batch approval', async () => {
    const cookie = await loginCookie('approver_a');

    // autoChain: true rejected with 422
    const autoChainBad = await postS2Checklist(
      req('/api/v1/dispatch/s2/checklists', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-09',
          'if-match': '"v1"',
        },
        body: {
          workGraphId: 'wg_122_bad',
          generateReadOnlyCount: 122,
          autoChain: true,
        },
      }),
    );
    expect(autoChainBad.status).toBe(422);
    expect((await autoChainBad.json()).message).toContain('S2_AUTO_CHAIN_FORBIDDEN');

    // Valid 122-item partition
    const partitionRes = await postS2Checklist(
      req('/api/v1/dispatch/s2/checklists', {
        method: 'POST',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-10',
          'if-match': '"v1"',
        },
        body: {
          planId: 's2plan_http_122',
          workGraphId: 'wg_http_122',
          generateReadOnlyCount: 122,
          autoChain: false,
        },
      }),
    );
    expect(partitionRes.status).toBe(201);
    const partitionBody = await partitionRes.json();
    const plan = partitionBody.data.plan;
    expect(plan.totalItems).toBe(122);
    expect(plan.batchCount).toBe(16);
    expect(plan.autoChain).toBe(false);
    expect(plan.batches[0].nodeCount).toBe(8);
    expect(plan.batches[15].nodeCount).toBe(2);

    const listRes = await getS2Checklists(
      req('/api/v1/dispatch/s2/checklists', { cookie }),
    );
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).data.authorizedTotalCount).toBe(1);

    const batch1Id = plan.batches[0].batchId as string;

    // Executing unapproved batch -> 409 S2_HUMAN_APPROVAL_REQUIRED
    const unapprovedExec = await patchS2ChecklistPlan(
      req('/api/v1/dispatch/s2/checklists/s2plan_http_122', {
        method: 'PATCH',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-11',
          'if-match': '"v1"',
        },
        body: {
          action: 'execute_batch',
          batchId: batch1Id,
        },
      }),
      { params: Promise.resolve({ planId: 's2plan_http_122' }) },
    );
    expect(unapprovedExec.status).toBe(409);
    expect((await unapprovedExec.json()).message).toContain(
      'S2_HUMAN_APPROVAL_REQUIRED',
    );

    // Explicitly approve batch 1
    const approveRes = await patchS2ChecklistPlan(
      req('/api/v1/dispatch/s2/checklists/s2plan_http_122', {
        method: 'PATCH',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-12',
          'if-match': '"v1"',
        },
        body: {
          action: 'approve_batch',
          batchId: batch1Id,
          approvalNote: '负责人已逐批核准第 1 子图',
        },
      }),
      { params: Promise.resolve({ planId: 's2plan_http_122' }) },
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.headers.get('etag')).toBe('"v2"');

    // Execute approved batch 1
    const execRes = await patchS2ChecklistPlan(
      req('/api/v1/dispatch/s2/checklists/s2plan_http_122', {
        method: 'PATCH',
        cookie,
        headers: {
          'idempotency-key': 's2-idem-13',
          'if-match': '"v2"',
        },
        body: {
          action: 'execute_batch',
          batchId: batch1Id,
          taskDurationMs: 25,
        },
      }),
      { params: Promise.resolve({ planId: 's2plan_http_122' }) },
    );
    expect(execRes.status).toBe(200);
    expect(execRes.headers.get('etag')).toBe('"v3"');
    const execBody = await execRes.json();
    expect(execBody.data.run.threePairOverlapVerified).toBe(true);
    expect(execBody.data.plan.batches[0].executed).toBe(true);
    expect(execBody.data.plan.batches[1].executed).toBe(false);
    expect(execBody.data.plan.batches[1].approvalStatus).toBe(
      'pending_human_approval',
    );

    // GET plan reflects version v3
    const getPlanRes = await getS2ChecklistPlan(
      req('/api/v1/dispatch/s2/checklists/s2plan_http_122', { cookie }),
      { params: Promise.resolve({ planId: 's2plan_http_122' }) },
    );
    expect(getPlanRes.status).toBe(200);
    expect(getPlanRes.headers.get('etag')).toBe('"v3"');
  });

  it('Quiet v4 UI: DualSlotS2Panel renders 3-pair overlap controls, S1 downgrade triggers, and 122-item 16-batch non-auto-chained checklist', () => {
    const html = renderToStaticMarkup(
      React.createElement(DualSlotS2Panel, {
        workGraphId: 'wg_ui_s2_verify',
        projectId: 'proj_synth_pilot_a',
        currentControlEpoch: 4,
      }),
    );

    expect(html).toContain('data-testid="dual-slot-s2-panel"');
    expect(html).toContain('S2 只读 BYOK 双槽位真并行与 3 组重叠实证');
    expect(html).toContain('紧急任务插队与安全降级 S1（US-094）');
    expect(html).toContain('122 项只读清单分批拆解（每批 ≤ 8 节点 · 严禁自动串联）');
    expect(html).toContain('autoChain: false');
    expect(html).toContain('data-testid="s2-batch-1"');
    expect(html).toContain('data-testid="s2-batch-16"');
    expect(html).toContain('15 × 8 + 1 × 2');
  });
});
