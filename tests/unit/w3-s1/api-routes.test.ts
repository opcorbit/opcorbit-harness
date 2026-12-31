import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import {
  ensureControlPlaneStarted,
  stopRuntimeControlPlane,
} from '@/http/integrated-adapters';
import { sendControlRevokeRequest } from '@/control-plane';
import { resetOutcomesP1Service } from '@/orchestration/outcomes-p1';
import { resetRemindersP9Service } from '@/orchestration/reminders-p9';
import { resetMigrationDrillService } from '@/orchestration/migration-drill';
import {
  GET as getOutcomes,
  POST as postOutcomes,
} from '../../../app/api/v1/outcomes/route';
import {
  GET as getOutcomeById,
  PATCH as patchOutcomeById,
} from '../../../app/api/v1/outcomes/[id]/route';
import {
  GET as getReminders,
  POST as postReminders,
} from '../../../app/api/v1/reminders/route';
import {
  GET as getReminderById,
  PATCH as patchReminderById,
} from '../../../app/api/v1/reminders/[id]/route';
import {
  GET as getMigrationsDrill,
  POST as postMigrationsDrill,
} from '../../../app/api/v1/migrations-drill/route';
import {
  GET as getMigrationDrillById,
  PATCH as patchMigrationDrillById,
} from '../../../app/api/v1/migrations-drill/[id]/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

const SHA_1 = 'a'.repeat(64);
const SHA_2 = 'b'.repeat(64);

function auth(actorId: string, extra: Record<string, string> = {}) {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...extra,
  });
}

describe('W3-S1 Authenticated REST API Routes (/api/v1/{outcomes,reminders,migrations-drill}/**)', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetOutcomesP1Service();
    resetRemindersP9Service();
    resetMigrationDrillService();
  });

  afterEach(async () => {
    await stopRuntimeControlPlane();
  });

  afterAll(async () => {
    await stopRuntimeControlPlane();
  });

  it('P0-1: rejects unauthenticated requests across all 3 route families with 401 UNAUTHENTICATED_CLEAR_SCREEN & clearClientCache=true', async () => {
    for (const call of [
      () => getOutcomes(new Request('https://opcorbit.local/api/v1/outcomes')),
      () =>
        getReminders(new Request('https://opcorbit.local/api/v1/reminders')),
      () =>
        getMigrationsDrill(
          new Request('https://opcorbit.local/api/v1/migrations-drill'),
        ),
    ]) {
      const res = await call();
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(body.clearClientCache).toBe(true);
    }
  });

  it('P1-7 + G05: enforces mandatory Idempotency-Key (400/replay/409), mandatory If-Match (412), and byte-identical uniform 404 on /api/v1/outcomes', async () => {
    const payload = {
      action: 'create_next_step',
      outcomeId: 'out_http_001',
      projectId: 'proj_synth_pilot_a',
      sourceKind: 'release',
      sourceId: 'rel_001',
      sourceVersion: 1,
      nextStepKey: 'http_step_1',
      title: 'HTTP 下一步待办',
      summary: '验证幂等与版本并发控制',
    };

    // Missing Idempotency-Key -> 400
    const noIdem = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', { 'if-match': '"v1"' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(noIdem.status).toBe(400);

    // Missing If-Match -> 412
    const noIfMatch = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', { 'idempotency-key': 'idem-out-1' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(noIfMatch.status).toBe(412);

    // Valid POST -> 201 + ETag "v2"
    const created = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-out-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(payload),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');

    // Exact retry with same Idempotency-Key -> replays cleanly with X-Idempotency-Replayed: true
    const replayed = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-out-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(payload),
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params -> 409 conflict
    const conflict = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-out-1',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({ ...payload, title: '被篡改的标题' }),
      }),
    );
    expect(conflict.status).toBe(409);

    // PATCH follow-up + pause + reopen over /api/v1/outcomes/[id]
    const paused = await patchOutcomeById(
      new Request('https://opcorbit.local/api/v1/outcomes/out_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-out-pause',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'pause',
          reviewerActorId: 'reviewer_b',
          reviewDueAt: '2026-12-30T10:00:00.000Z',
          reason: '等待复查',
        }),
      }),
      { params: Promise.resolve({ id: 'out_http_001' }) },
    );
    expect(paused.status).toBe(200);
    expect(paused.headers.get('etag')).toBe('"v2"');

    const reopened = await patchOutcomeById(
      new Request('https://opcorbit.local/api/v1/outcomes/out_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-out-reopen',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'reopen',
          evidenceValid: true,
          verifiedSourceVersion: 2,
          verifiedSourceDigestSha256: SHA_1,
          reason: '证据复核通过重开',
        }),
      }),
      { params: Promise.resolve({ id: 'out_http_001' }) },
    );
    expect(reopened.status).toBe(200);
    const reopenedJson = (await reopened.json()) as {
      data: { outcome: { priorVersions: unknown[]; lifecycleState: string } };
    };
    expect(reopenedJson.data.outcome.lifecycleState).toBe('active');
    expect(reopenedJson.data.outcome.priorVersions).toHaveLength(2);

    // G05 Uniform 404: unauthorized cross-project actor (`unauthorized_c`) vs nonexistent ID return byte-identical 404
    const unauthGet = await getOutcomeById(
      new Request('https://opcorbit.local/api/v1/outcomes/out_http_001', {
        headers: auth('unauthorized_c'),
      }),
      { params: Promise.resolve({ id: 'out_http_001' }) },
    );
    const missingGet = await getOutcomeById(
      new Request('https://opcorbit.local/api/v1/outcomes/out_nonexistent', {
        headers: auth('approver_a'),
      }),
      { params: Promise.resolve({ id: 'out_nonexistent' }) },
    );
    expect(unauthGet.status).toBe(404);
    expect(missingGet.status).toBe(404);
    const unauthText = await unauthGet.text();
    const missingText = await missingGet.text();
    expect(unauthText).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(missingText).toBe(unauthText);
  });

  it('serves /api/v1/reminders/** end-to-end (5-stage audit, late receipt, US-097 mobile single-answer, US-118 counter-examples)', async () => {
    const createRem = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-rem-1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'create_reminder',
          reminderId: 'rem_http_001',
          projectId: 'proj_synth_pilot_a',
          title: 'HTTP 提醒测试',
          body: '验证五阶段审计',
          scheduleKind: 'one_shot',
          dueAt: '2026-12-28T10:00:00.000Z',
          pushChannelRequested: true,
          pushPermission: 'granted',
        }),
      }),
    );
    expect(createRem.status).toBe(201);

    // Trigger due -> dispatched (push delivery evidence = unknown)
    const dueRes = await patchReminderById(
      new Request('https://opcorbit.local/api/v1/reminders/rem_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-rem-due',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'trigger_due',
          expectedEventVersion: 1,
          targetPushChannel: 'ios_push',
        }),
      }),
      { params: Promise.resolve({ id: 'rem_http_001' }) },
    );
    expect(dueRes.status).toBe(200);
    expect(dueRes.headers.get('etag')).toBe('"v2"');

    // Advance directly to handled via internal inbox
    const handledRes = await patchReminderById(
      new Request('https://opcorbit.local/api/v1/reminders/rem_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-rem-handle',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'advance_stage',
          nextStage: 'handled',
          channel: 'internal_inbox',
          expectedEventVersion: 1,
        }),
      }),
      { params: Promise.resolve({ id: 'rem_http_001' }) },
    );
    expect(handledRes.status).toBe(200);

    // Late receipt after handled -> never resurrects!
    const lateRes = await patchReminderById(
      new Request('https://opcorbit.local/api/v1/reminders/rem_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-rem-late',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'record_late_receipt',
          channel: 'ios_push',
          receiptId: 'rcpt_late_http_1',
          reportedStage: 'delivered',
        }),
      }),
      { params: Promise.resolve({ id: 'rem_http_001' }) },
    );
    expect(lateRes.status).toBe(200);
    const lateJson = (await lateRes.json()) as {
      data: { resurrected: boolean; reminder: { itemClosed: boolean } };
    };
    expect(lateJson.data.resurrected).toBe(false);
    expect(lateJson.data.reminder.itemClosed).toBe(true);

    // Other recipient (`reviewer_b`) cannot read approver_a's reminder -> G05 uniform 404
    const otherGet = await getReminderById(
      new Request('https://opcorbit.local/api/v1/reminders/rem_http_001', {
        headers: auth('reviewer_b'),
      }),
      { params: Promise.resolve({ id: 'rem_http_001' }) },
    );
    expect(otherGet.status).toBe(404);
    expect(await otherGet.text()).toBe(UNIFORM_NOT_FOUND_BODY);

    // GET /api/v1/reminders?previewSharedQuestionKey=... works cleanly
    const listRes = await getReminders(
      new Request(
        'https://opcorbit.local/api/v1/reminders?previewSharedQuestionKey=q_shared',
        { headers: auth('approver_a') },
      ),
    );
    expect(listRes.status).toBe(200);

    // US-097 over HTTP: register 2 matching + 1 independent-approval waiting items, preview & commit single answer
    const wq1 = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-wq-1',
          'if-match': '"v5"',
        }),
        body: JSON.stringify({
          action: 'register_waiting_question',
          waitingItemId: 'wq_http_1',
          projectId: 'proj_synth_pilot_a',
          workItemId: 'wi_alpha_001',
          branchId: 'br_1',
          recipientActorId: 'approver_a',
          sharedQuestionKey: 'q_http_shared',
          questionPrompt: '请确认试点上线时间',
          requiresIndependentApproval: false,
          grantApprovalEpoch: 1,
          currentApprovalEpoch: 1,
          grantExpiresAt: new Date(
            Date.now() + 24 * 60 * 60 * 1000,
          ).toISOString(),
        }),
      }),
    );
    expect(wq1.status).toBe(201);

    const wq2 = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-wq-2',
          'if-match': '"v6"',
        }),
        body: JSON.stringify({
          action: 'register_waiting_question',
          waitingItemId: 'wq_http_2',
          projectId: 'proj_synth_pilot_a',
          workItemId: 'wi_alpha_001',
          branchId: 'br_2',
          recipientActorId: 'approver_a',
          sharedQuestionKey: 'q_http_shared',
          questionPrompt: '请确认试点上线时间',
          requiresIndependentApproval: true,
          grantApprovalEpoch: 1,
          currentApprovalEpoch: 1,
          grantExpiresAt: new Date(
            Date.now() + 24 * 60 * 60 * 1000,
          ).toISOString(),
        }),
      }),
    );
    expect(wq2.status).toBe(201);

    const ansRes = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-wq-ans',
          'if-match': '"v7"',
        }),
        body: JSON.stringify({
          action: 'submit_shared_answer',
          sharedQuestionKey: 'q_http_shared',
          answerText: '2027-01-10',
        }),
      }),
    );
    expect(ansRes.status).toBe(200);
    const ansJson = (await ansRes.json()) as {
      data: {
        answerResult: {
          resolvedWaitingItemIds: string[];
          blockedIndependentApprovalIds: string[];
        };
      };
    };
    expect(ansJson.data.answerResult.resolvedWaitingItemIds).toEqual([
      'wq_http_1',
    ]);
    expect(ansJson.data.answerResult.blockedIndependentApprovalIds).toEqual([
      'wq_http_2',
    ]);

    // US-118 over HTTP: create decision analysis, reweight & defer
    const decRes = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-dec-1',
          'if-match': '"v8"',
        }),
        body: JSON.stringify({
          action: 'create_decision_analysis',
          analysisId: 'dec_http_001',
          projectId: 'proj_synth_pilot_a',
          title: 'HTTP 反例分析',
          weights: { cost: 0.7, speed: 0.3 },
          options: [
            {
              optionId: 'opt_1',
              title: '本地优先',
              evidence: ['边际成本低'],
              assumptions: ['并发不超过6'],
              counterExamples: [
                {
                  counterExampleId: 'ce_h1',
                  raisedByRole: 'infra',
                  claimChallenged: '高并发稳定',
                  counterEvidence: '8并发延迟翻倍',
                  severity: 'high',
                },
              ],
              minimumValidationAction: '压测10分钟',
              criteriaScores: { cost: 90, speed: 40 },
            },
            {
              optionId: 'opt_2',
              title: '云端BYOK',
              evidence: ['当日上线'],
              assumptions: ['预算充足'],
              counterExamples: [
                {
                  counterExampleId: 'ce_h2',
                  raisedByRole: 'finance',
                  claimChallenged: '预算可控',
                  counterEvidence: '长文档重试超额',
                  severity: 'medium',
                },
              ],
              minimumValidationAction: '跑5份合同核算',
              criteriaScores: { cost: 45, speed: 95 },
            },
          ],
        }),
      }),
    );
    expect(decRes.status).toBe(201);

    const reweightRes = await postReminders(
      new Request('https://opcorbit.local/api/v1/reminders', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-dec-reweight',
          'if-match': '"v9"',
        }),
        body: JSON.stringify({
          action: 'reweight_decision',
          analysisId: 'dec_http_001',
          newWeights: { cost: 0.2, speed: 0.8 },
        }),
      }),
    );
    expect(reweightRes.status).toBe(200);
    const reweightJson = (await reweightRes.json()) as {
      data: {
        decisionAnalysis: {
          rankedOptions: Array<{ optionId: string }>;
        };
      };
    };
    expect(reweightJson.data.decisionAnalysis.rankedOptions[0]?.optionId).toBe(
      'opt_2',
    );
  });

  it('serves US-114 EOD closeout, US-130 requirement split, US-113 paused takeover & US-115 readiness assessment over HTTP', async () => {
    // US-114 EOD closeout over POST /api/v1/outcomes
    const eodRes = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-eod-http',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'eod_closeout',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          sourceConversion: {
            conversionId: 'conv_http_prev_01',
            tenantId: 'tenant_synth_001',
            conversationId: 'conv_http_01',
            previewCount: 3,
            targets: [
              { previewId: 'p_1', disposition: 'work_item', targetId: 'wi_1', title: '签收单页' },
              { previewId: 'p_2', disposition: 'work_item', targetId: 'wi_2', title: '报价补证' },
              { previewId: 'p_3', disposition: 'draft', targetId: 'dr_1', title: '未派草稿' },
            ],
            createdWorkItemCount: 2,
            createdDraftCount: 1,
            createdAt: '2026-12-28T09:00:00.000Z',
          },
          originalMinutesId: 'min_http_1',
          originalMinutesVersion: 1,
          originalMinutesDigestSha256: SHA_1,
          items: [
            {
              previewId: 'p_1',
              title: '签收单页',
              disposition: 'work_item',
              targetId: 'wi_1',
              eodStatus: 'signed_off',
              evidenceNote: '已签收',
              adoptedFromMinutesExcerpt: '早会#1',
            },
            {
              previewId: 'p_2',
              title: '报价补证',
              disposition: 'work_item',
              targetId: 'wi_2',
              eodStatus: 'awaiting_evidence',
              evidenceNote: '待补证',
              adoptedFromMinutesExcerpt: '早会#2',
            },
            {
              previewId: 'p_3',
              title: '未派草稿',
              disposition: 'draft',
              targetId: 'dr_1',
              eodStatus: 'undispatched_draft',
              evidenceNote: '未派',
              adoptedFromMinutesExcerpt: '早会#3',
            },
          ],
        }),
      }),
    );
    expect(eodRes.status).toBe(201);

    // US-130 requirement split + freeze contract over HTTP
    const splitRes = await postOutcomes(
      new Request('https://opcorbit.local/api/v1/outcomes', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-split-http',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'split_requirement',
          splitId: 'reqsplit_http_01',
          projectId: 'proj_synth_pilot_a',
          requirementId: 'req_http_1',
          requirementTitle: 'HTTP 拆包测试',
          calendarAssumptionNote: '契约冻结后执行',
          packages: [
            {
              packageId: 'pkg_c',
              title: '契约包',
              ownerActorId: 'approver_a',
              roleKind: 'contract_maintainer',
              inputs: ['spec'],
              outputs: ['contract.ts'],
              dependsOnPackageIds: [],
              acceptanceCriteria: ['frozen'],
              estimatedPersonDays: 1,
              calendarDaysAssumption: 1,
            },
            {
              packageId: 'pkg_i',
              title: '实现包',
              ownerActorId: 'reviewer_b',
              roleKind: 'implementation_package',
              inputs: ['contract.ts'],
              outputs: ['impl.ts'],
              dependsOnPackageIds: ['pkg_c'],
              acceptanceCriteria: ['tests pass'],
              estimatedPersonDays: 2,
              calendarDaysAssumption: 2,
            },
          ],
        }),
      }),
    );
    expect(splitRes.status).toBe(201);

    const freezeRes = await patchOutcomeById(
      new Request('https://opcorbit.local/api/v1/outcomes/reqsplit_http_01', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-freeze-http',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'freeze_contract',
          contractDigestSha256: SHA_2,
        }),
      }),
      { params: Promise.resolve({ id: 'reqsplit_http_01' }) },
    );
    expect(freezeRes.status).toBe(200);

    // US-113 paused takeover + US-115 readiness assessment over POST /api/v1/migrations-drill
    const takeoverRes = await postMigrationsDrill(
      new Request('https://opcorbit.local/api/v1/migrations-drill', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-tko-http',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'takeover_paused_task',
          takeoverId: 'tko_http_01',
          projectId: 'proj_synth_pilot_a',
          sourceTool: 'orca',
          sourceTaskKey: 'orca_http_stopped_1',
          taskTitle: 'HTTP 接手已停下的任务',
          externalToolState: 'stopped',
          inFlightWorkCount: 0,
          fromActorId: 'reviewer_b',
          oldToolHandoffPoint: 'orca://session/http#turn-2',
          conclusions: [
            {
              conclusionId: 'c_h1',
              text: '转述结论',
              epistemicStatus: 'relayed_unverified',
              evidenceRef: null,
            },
          ],
          newSideAuthorizationGranted: true,
          authorizedScopeTask: '仅做第二问',
        }),
      }),
    );
    expect(takeoverRes.status).toBe(201);

    const assessRes = await postMigrationsDrill(
      new Request('https://opcorbit.local/api/v1/migrations-drill', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-assess-http',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'assess_readiness',
          projectId: 'proj_synth_pilot_a',
          samples: [
            {
              sampleId: 's_1',
              workCategory: 'briefing',
              title: '晨报',
              outcome: 'independently_completed',
              independentlySignedOff: true,
              returnStep: null,
              blockingReason: null,
              manualMinutesSpent: 5,
              inFlightOnOrigin: false,
            },
          ],
        }),
      }),
    );
    expect(assessRes.status).toBe(201);
  });

  it('serves /api/v1/migrations-drill/** end-to-end & enforces P0-2 live C01 revocation fence', async () => {
    // 1. Create synthetic migration drill while old client still running
    const createDrill = await postMigrationsDrill(
      new Request('https://opcorbit.local/api/v1/migrations-drill', {
        method: 'POST',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-drill-create',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'create_migration_drill',
          drillId: 'mdr_http_001',
          projectId: 'proj_synth_pilot_a',
          workCategory: 'daily_brief_review',
          sourceTool: 'orca_legacy',
          syntheticOnly: true,
          oldClientStillRunning: true,
          inFlightCleared: false,
          initialPendingTodos: [
            { todoId: 'td_1', businessKey: 'E', title: '事件 E' },
          ],
        }),
      }),
    );
    expect(createDrill.status).toBe(201);

    // 2. Attempt takeover while old client still running -> 409 blocked!
    const blockedTakeover = await patchMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-drill-takeover-bad',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'approve_takeover',
          fromActorId: 'operator_c',
          reason: '非法提前接手',
        }),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(blockedTakeover.status).toBe(409);

    // 3. Record stop proof -> approve takeover -> rollback audited
    const stopProof = await patchMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-drill-stop',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'record_stop_proof',
          oldTriggerStopped: true,
          inFlightCleared: true,
          stopWatermarkSeq: 42,
        }),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(stopProof.status).toBe(200);
    expect(stopProof.headers.get('etag')).toBe('"v2"');

    const takeoverOk = await patchMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-drill-takeover-ok',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'approve_takeover',
          fromActorId: 'operator_c',
          reason: '已停旧触发且核清在途，批准接手',
        }),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(takeoverOk.status).toBe(200);

    const rollbackOk = await patchMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        method: 'PATCH',
        headers: auth('approver_a', {
          'idempotency-key': 'idem-drill-rollback',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'rollback_to_original',
          returnToActorId: 'operator_c',
          reason: '受控演练反向回退',
        }),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(rollbackOk.status).toBe(200);
    const rbJson = (await rollbackOk.json()) as {
      data: { drill: { generationEpoch: number; rollbackAuditLog: unknown[] } };
    };
    expect(rbJson.data.drill.generationEpoch).toBe(3);
    expect(rbJson.data.drill.rollbackAuditLog).toHaveLength(1);

    // Verify GET /api/v1/migrations-drill/[id]
    const fetched = await getMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        headers: auth('approver_a'),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(fetched.status).toBe(200);

    // 4. P0-2 Live C01 out-of-loop revocation fence blocks stale session mutation with 409 CONTROL_EPOCH_STALE!
    const ctrl = await ensureControlPlaneStarted({
      heartbeatIntervalMs: 30,
      defaultMaxHeartbeatAgeMs: 1000,
    });
    const staleHeaders = auth('approver_a', {
      'idempotency-key': 'idem-post-revoke',
      'if-match': '"v4"',
    });
    const revResp = await sendControlRevokeRequest(
      {
        host: ctrl.host,
        port: ctrl.port,
        controlAuthToken: ctrl.controlAuthToken,
      },
      {
        commandId: `cmd_w3s1_rev_${Date.now()}`,
        tenantId: 'tenant_synth_001',
        opportunityId: null,
        partitionKey: 'tenant_synth_001:*',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: new Date().toISOString(),
      },
    );
    expect(revResp.ok).toBe(true);

    const blockedAfterRevoke = await patchMigrationDrillById(
      new Request('https://opcorbit.local/api/v1/migrations-drill/mdr_http_001', {
        method: 'PATCH',
        headers: staleHeaders,
        body: JSON.stringify({
          action: 'simulate_restart_replay',
          replayBusinessKeys: ['E'],
        }),
      }),
      { params: Promise.resolve({ id: 'mdr_http_001' }) },
    );
    expect(blockedAfterRevoke.status).toBe(409);
    const blockedJson = (await blockedAfterRevoke.json()) as { code: string };
    expect(blockedJson.code).toBe('CONTROL_EPOCH_STALE');
    expect(SHA_2).toHaveLength(64);
  });
});
