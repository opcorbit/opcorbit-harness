import { beforeEach, describe, expect, it } from 'vitest';
import { getRuntimeState, resetRuntimeState } from '@/http';
import { resetSyntheticMailGateService } from '@/domain/daily/synthetic-mail-p7';
import { resetCapturePriorityService } from '@/domain/daily/capture-priority-p6-opt';
import {
  GET as getSyntheticMail,
  POST as postSyntheticMail,
} from '../../../app/api/v1/synthetic-mail/route';
import {
  GET as getCaptures,
  POST as postCaptures,
} from '../../../app/api/v1/captures/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const PROJ_A = 'proj_synth_pilot_a';
const PROJ_B = 'proj_synth_pilot_b';
const BASE_TIME = '2026-12-28T09:00:00.000Z';

function authHeaders(
  actorId = 'single_sme_owner',
  extra: Record<string, string> = {},
): HeadersInit {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...extra,
  });
}

describe('Wave 3 Slot 6 · Authenticated REST API Routes (/api/v1/synthetic-mail & /api/v1/captures)', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetSyntheticMailGateService();
    resetCapturePriorityService();
  });

  it('enforces P0-1 401 UNAUTHENTICATED_CLEAR_SCREEN on unauthenticated requests to both endpoints', async () => {
    const r1 = await getSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail'),
    );
    expect(r1.status).toBe(401);
    const b1 = (await r1.json()) as Record<string, unknown>;
    expect(b1.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(b1.clearClientCache).toBe(true);

    const r2 = await getCaptures(
      new Request('http://localhost:3000/api/v1/captures'),
    );
    expect(r2.status).toBe(401);
    const b2 = (await r2.json()) as Record<string, unknown>;
    expect(b2.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(b2.clearClientCache).toBe(true);
  });

  it('enforces G05 uniform 404 for unauthorized project probes on both endpoints', async () => {
    // approver_a only has access to proj_synth_pilot_a, NOT proj_synth_pilot_b
    const unauthMail = await getSyntheticMail(
      new Request(
        `http://localhost:3000/api/v1/synthetic-mail?projectId=${PROJ_B}`,
        { headers: authHeaders('approver_a') },
      ),
    );
    const nonexistentMail = await getSyntheticMail(
      new Request(
        'http://localhost:3000/api/v1/synthetic-mail?projectId=proj_does_not_exist',
        { headers: authHeaders('approver_a') },
      ),
    );
    expect(unauthMail.status).toBe(404);
    expect(nonexistentMail.status).toBe(404);
    expect(await unauthMail.text()).toBe(await nonexistentMail.text());

    const unauthCap = await getCaptures(
      new Request(`http://localhost:3000/api/v1/captures?projectId=${PROJ_B}`, {
        headers: authHeaders('approver_a'),
      }),
    );
    expect(unauthCap.status).toBe(404);
  });

  it('enforces P1-7 mandatory Idempotency-Key (400), If-Match (412), replay, altered-params 409, and P0-2 C01 control epoch fence (409) on /api/v1/synthetic-mail', async () => {
    const body = {
      action: 'triage_inbox',
      operationId: 'op_mail_triage_01',
      projectId: PROJ_A,
      syntheticOnly: true,
      externalSendBlocked: true,
      useDefaultSevenFixture: true,
      triagedAt: BASE_TIME,
    };

    // Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const noIdem = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', { 'if-match': '"v1"' }),
        body: JSON.stringify(body),
      }),
    );
    expect(noIdem.status).toBe(400);

    // Missing If-Match -> 412 PRECONDITION_REQUIRED
    const noIfMatch = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', { 'idempotency-key': 'idem_mail_01' }),
        body: JSON.stringify(body),
      }),
    );
    expect(noIfMatch.status).toBe(412);

    // Valid mutation -> 201 with 2 of 7 priority threads selected and externalSendBlocked=true
    const created = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', {
          'idempotency-key': 'idem_mail_01',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(body),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');
    const createdJson = (await created.json()) as {
      data: {
        externalSendBlocked: boolean;
        externalEmailsSent: number;
        triageResult: { totalThreads: number; prioritySelectedCount: number };
      };
    };
    expect(createdJson.data.externalSendBlocked).toBe(true);
    expect(createdJson.data.externalEmailsSent).toBe(0);
    expect(createdJson.data.triageResult.totalThreads).toBe(7);
    expect(createdJson.data.triageResult.prioritySelectedCount).toBe(2);

    // Exact replay with same Idempotency-Key -> X-Idempotency-Replayed: true
    const replayed = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', {
          'idempotency-key': 'idem_mail_01',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(body),
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // Altered params with same Idempotency-Key -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const conflict = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', {
          'idempotency-key': 'idem_mail_01',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({ ...body, triagedAt: '2026-12-28T10:00:00.000Z' }),
      }),
    );
    expect(conflict.status).toBe(409);

    // Evaluate exit gate blocking external_email_send -> blocked with 0 sends
    const exitGateRes = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: authHeaders('approver_a', {
          'idempotency-key': 'idem_mail_gate_01',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'evaluate_exit_gate',
          operationId: 'op_mail_gate_01',
          projectId: PROJ_A,
          threadId: 'thr_p7_priority_72h',
          requestedAction: 'external_email_send',
        }),
      }),
    );
    expect(exitGateRes.status).toBe(200);
    const gateJson = (await exitGateRes.json()) as {
      data: { gateDecision: { blocked: boolean; blockReason: string; externalEmailsSent: number } };
    };
    expect(gateJson.data.gateDecision.blocked).toBe(true);
    expect(gateJson.data.gateDecision.blockReason).toBe(
      'EXTERNAL_SEND_HARD_FORBIDDEN',
    );
    expect(gateJson.data.gateDecision.externalEmailsSent).toBe(0);

    // P0-2 C01 control epoch bump invalidates stale session mutation with 409 CONTROL_EPOCH_STALE
    const staleHeaders = authHeaders('approver_a', {
      'idempotency-key': 'idem_mail_revoked',
      'if-match': '"v2"',
    });
    getRuntimeState().controlPlane.bumpControlEpoch('tenant_synth_001', null);
    const revokedRes = await postSyntheticMail(
      new Request('http://localhost:3000/api/v1/synthetic-mail', {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({
          action: 'evaluate_overdue',
          operationId: 'op_mail_revoked_01',
          projectId: PROJ_A,
          evaluatedAt: BASE_TIME,
        }),
      }),
    );
    expect(revokedRes.status).toBe(409);
    const revokedJson = (await revokedRes.json()) as { code: string };
    expect(revokedJson.code).toBe('CONTROL_EPOCH_STALE');
  });

  it('executes full P6 quick capture, Bot classification, undoable restore, and OPT morning verify + multi-project priority via /api/v1/captures', async () => {
    // 1. Quick capture with inert lazy link (US-143)
    const capRes = await postCaptures(
      new Request('http://localhost:3000/api/v1/captures', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', {
          'idempotency-key': 'idem_cap_01',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'quick_capture',
          operationId: 'op_cap_01',
          projectId: PROJ_A,
          rawContent: '明天确认报价待办',
          lazyLinks: [{ url: 'https://synth-docs.invalid/q1', label: '报价链接' }],
          sourceSurface: 'mobile_quick_bar',
        }),
      }),
    );
    expect(capRes.status).toBe(201);
    const capJson = (await capRes.json()) as {
      data: {
        capture: {
          captureId: string;
          undoToken: string;
          webFetchRequestsMade: number;
          modelInferenceRunsOnCapture: number;
        };
      };
    };
    const { captureId, undoToken } = capJson.data.capture;
    expect(capJson.data.capture.webFetchRequestsMade).toBe(0);
    expect(capJson.data.capture.modelInferenceRunsOnCapture).toBe(0);

    // 2. Bot classify with explicit auth & scoped memory grant (US-144)
    const classifyRes = await postCaptures(
      new Request('http://localhost:3000/api/v1/captures', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', {
          'idempotency-key': 'idem_cap_02',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'classify_captures',
          operationId: 'op_cap_02',
          projectId: PROJ_A,
          captureIds: [captureId],
          modelClassificationAuthorized: true,
          scopedMemoryGrant: {
            grantId: 'grant_http_01',
            scope: 'project_only',
            projectId: PROJ_A,
            allowCrossProjectMemory: false,
            grantedByActorId: 'single_sme_owner',
            grantedAt: BASE_TIME,
          },
        }),
      }),
    );
    expect(classifyRes.status).toBe(200);

    // 3. Undo classification via undoToken (US-144)
    const undoRes = await postCaptures(
      new Request('http://localhost:3000/api/v1/captures', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', {
          'idempotency-key': 'idem_cap_03',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'undo_classification',
          operationId: 'op_cap_03',
          projectId: PROJ_A,
          captureId,
          undoToken,
        }),
      }),
    );
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      data: { capture: { lifecycleState: string; undoneAt: string | null } };
    };
    expect(undoJson.data.capture.lifecycleState).toBe('undone');
    expect(undoJson.data.capture.undoneAt).toBeTruthy();

    // 4. Morning verify yesterday conclusions (US-116)
    const verifyRes = await postCaptures(
      new Request('http://localhost:3000/api/v1/captures', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', {
          'idempotency-key': 'idem_cap_04',
          'if-match': '"v4"',
        }),
        body: JSON.stringify({
          action: 'morning_verify',
          operationId: 'op_cap_04',
          projectId: PROJ_A,
          businessDate: '2026-12-28',
          conclusions: [
            {
              conclusionId: 'conc_http_1',
              projectId: PROJ_A,
              title: '昨日报价结论',
              yesterdayJudgment: '报价 188,000',
              capturedAt: '2026-12-27T18:00:00.000Z',
              sourceVersionRef: 'ev@v1',
              sourceVersionUrl: '/opportunities/opp_alpha_001?v=1',
              evidenceId: 'ev_1',
              evidenceDigestSha256: 'a'.repeat(64),
            },
          ],
          currentEvidence: [
            {
              evidenceId: 'ev_1',
              currentVersionRef: 'ev@v2',
              currentDigestSha256: 'b'.repeat(64),
              currentSummary: '报价修订为 246,000',
              observedAt: BASE_TIME,
            },
          ],
        }),
      }),
    );
    expect(verifyRes.status).toBe(201);

    // 5. Multi-project today ordering (US-117)
    const prioRes = await postCaptures(
      new Request('http://localhost:3000/api/v1/captures', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', {
          'idempotency-key': 'idem_cap_05',
          'if-match': '"v5"',
        }),
        body: JSON.stringify({
          action: 'compute_priority_order',
          operationId: 'op_cap_05',
          businessDate: '2026-12-28',
          tasks: [
            {
              itemId: 't_a',
              projectId: PROJ_A,
              projectDisplayName: '项目甲',
              title: '今日优先处理',
              originItemUrl: '/projects/proj_synth_pilot_a/t_a',
              readiness: 'ready_today',
              urgencyScore: 90,
              rationaleHint: '截止临近',
            },
            {
              itemId: 't_b',
              projectId: PROJ_B,
              projectDisplayName: '项目乙',
              title: '等待外部审批',
              originItemUrl: '/projects/proj_synth_pilot_b/t_b',
              readiness: 'waiting_external',
              urgencyScore: 60,
              rationaleHint: '等外部法务',
              waitingOn: '法务负责人',
              nextReviewAt: '2026-12-30T09:00:00.000Z',
            },
          ],
        }),
      }),
    );
    expect(prioRes.status).toBe(201);
    const prioJson = (await prioRes.json()) as {
      data: {
        priorityView: {
          todayActionList: Array<{ itemId: string }>;
          waitingBlockedList: Array<{ itemId: string }>;
          agentRunsInitiated: number;
        };
      };
    };
    expect(prioJson.data.priorityView.todayActionList).toHaveLength(1);
    expect(prioJson.data.priorityView.waitingBlockedList).toHaveLength(1);
    expect(prioJson.data.priorityView.agentRunsInitiated).toBe(0);

    // 6. GET snapshot returns everything cleanly
    const getRes = await getCaptures(
      new Request(
        `http://localhost:3000/api/v1/captures?projectId=${PROJ_A}&businessDate=2026-12-28`,
        { headers: authHeaders('single_sme_owner') },
      ),
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      data: {
        captures: unknown[];
        morningVerification: { conflictCount: number };
        priorityView: { agentRunsInitiated: number };
      };
    };
    expect(getJson.data.captures).toHaveLength(1);
    expect(getJson.data.morningVerification.conflictCount).toBe(1);
    expect(getJson.data.priorityView.agentRunsInitiated).toBe(0);
  });
});
