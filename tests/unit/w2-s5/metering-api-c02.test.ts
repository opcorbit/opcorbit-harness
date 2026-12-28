import { beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import { MeteringReservationSchema } from '@contracts/commands';
import { resetRuntimeState } from '@/http';
import { createSignedSessionCookieHeader } from '../../http/test-auth-helper';
import { getMeteringRuntime, resetMeteringRuntime } from '@/ai/metering';
import { GET as getUsageSummary } from '../../../app/api/v1/usage/summary/route';
import {
  GET as getMeteringLimits,
  POST as postMeteringLimits,
} from '../../../app/api/v1/metering/limits/route';
import { POST as postManualClose } from '../../../app/api/v1/metering/reservations/[id]/manual-close/route';
import { POST as postReconcileRelease } from '../../../app/api/v1/metering/reservations/[id]/reconcile-release/route';
import {
  USAGE_DRILLDOWN_TABS,
  formatMicrosMoney,
  getCostStatusDisplay,
} from '@features/usage';

function makeRequest(
  url: string,
  options: {
    method?: string;
    actorId?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Request {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.actorId
      ? { cookie: createSignedSessionCookieHeader(options.actorId) }
      : {}),
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return new Request(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe('W2-S5 Usage & Metering API Routes + C02 End-to-End Wiring', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetMeteringRuntime({ seedSyntheticDemo: true });
  });

  it('GET /api/v1/usage/summary enforces 401 auth, G05 uniform 404 on unauthorized project, 6-dimension rollup, unknown-cost upper bound, and BYOS disclaimer', async () => {
    // 1. Unauthenticated -> 401 with clearClientCache=true
    const unauth = await getUsageSummary(
      makeRequest('http://localhost/api/v1/usage/summary'),
    );
    expect(unauth.status).toBe(401);
    const unauthJson = await unauth.json();
    expect(unauthJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(unauthJson.clearClientCache).toBe(true);

    // 2. Unauthorized projectId -> uniform 404 (approver_a only has proj_synth_pilot_a)
    const crossProj = await getUsageSummary(
      makeRequest(
        'http://localhost/api/v1/usage/summary?projectId=proj_synth_pilot_b',
        { actorId: 'approver_a' },
      ),
    );
    expect(crossProj.status).toBe(404);
    const crossJson = await crossProj.json();
    expect(crossJson.code).toBe('NOT_FOUND');
    expect(crossJson.message).toBe('Resource not found');

    // 3. Authorized summary for approver_a -> Project A only, all 6 dimensions + unknown upper bound > 0 + BYOS notice
    const okRes = await getUsageSummary(
      makeRequest('http://localhost/api/v1/usage/summary', {
        actorId: 'approver_a',
      }),
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.ok).toBe(true);
    expect(body.data.byProject.map((b: { key: string }) => b.key)).toEqual([
      'proj_synth_pilot_a',
    ]);
    expect(body.data.byAnswer.length).toBeGreaterThanOrEqual(4);
    expect(body.data.byConversation.length).toBe(1);
    expect(body.data.byBot.length).toBeGreaterThanOrEqual(3);
    expect(body.data.byWorkItem.length).toBe(1);
    expect(body.data.byExecutionPath.length).toBe(3);
    expect(body.data.totals.settledCostMicros).toBe(5_000_000);
    expect(body.data.totals.heldReservationMicros).toBe(4_000_000);
    expect(body.data.totals.unknownCostUpperBoundMicros).toBe(4_600_000);
    expect(body.data.executionModeDisclaimer.containsByosInternalSelfUse).toBe(
      true,
    );
    expect(body.data.executionModeDisclaimer.internalSelfUseNotice).toBe(
      INTERNAL_SELF_USE_NOTICE,
    );

    // 4. single_sme_owner sees both Project A and Project B
    const ownerRes = await getUsageSummary(
      makeRequest('http://localhost/api/v1/usage/summary', {
        actorId: 'single_sme_owner',
      }),
    );
    const ownerJson = await ownerRes.json();
    expect(
      ownerJson.data.byProject.map((b: { key: string }) => b.key).sort(),
    ).toEqual(['proj_synth_pilot_a', 'proj_synth_pilot_b']);
  });

  it('GET/POST /api/v1/metering/limits enforces If-Match concurrency, RBAC, idempotency, and forbids silent fallback flags', async () => {
    const listRes = await getMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        actorId: 'approver_a',
      }),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('etag')).toBe('"v1"');

    // Non-responsible actor -> 403
    const forbidden = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'reviewer_b',
        headers: { 'If-Match': '"v1"', 'Idempotency-Key': 'idem_limit_forbid_01' },
        body: { limitId: 'lim_pilot_a_byok', maxToolCallsPerTurn: 5 },
      }),
    );
    expect(forbidden.status).toBe(403);

    // Attempting to enable silent account fallback -> 422
    const badFallback = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'approver_a',
        headers: { 'If-Match': '"v1"', 'Idempotency-Key': 'idem_limit_badfb_01' },
        body: {
          limitId: 'lim_pilot_a_byok',
          maxToolCallsPerTurn: 5,
          allowSilentAccountFallback: true,
        },
      }),
    );
    expect(badFallback.status).toBe(422);

    // Missing or wrong If-Match -> 412
    const stale = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'approver_a',
        headers: { 'If-Match': '"v99"', 'Idempotency-Key': 'idem_limit_stale_01' },
        body: { limitId: 'lim_pilot_a_byok', maxToolCallsPerTurn: 5 },
      }),
    );
    expect(stale.status).toBe(412);
    expect((await stale.json()).code).toBe('PRECONDITION_VERSION_MISMATCH');

    // Valid If-Match + Idempotency-Key -> 200 and ETag v2
    const updated = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'approver_a',
        headers: {
          'If-Match': '"v1"',
          'Idempotency-Key': 'idem_limit_update_01',
        },
        body: {
          limitId: 'lim_pilot_a_byok',
          perTurnMaxCostMicros: 9_000_000,
          maxToolCallsPerTurn: 5,
        },
      }),
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.get('etag')).toBe('"v2"');
    const updatedJson = await updated.json();
    expect(updatedJson.data.limit.version).toBe(2);
    expect(updatedJson.data.limit.perTurnMaxCostMicros).toBe(9_000_000);
    expect(updatedJson.data.limit.allowSilentAccountFallback).toBe(false);

    // Identical Idempotency-Key replay -> 200 with X-Idempotency-Replayed
    const replay = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'approver_a',
        headers: {
          'If-Match': '"v1"',
          'Idempotency-Key': 'idem_limit_update_01',
        },
        body: {
          limitId: 'lim_pilot_a_byok',
          perTurnMaxCostMicros: 9_000_000,
          maxToolCallsPerTurn: 5,
        },
      }),
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params -> 409
    const conflict = await postMeteringLimits(
      makeRequest('http://localhost/api/v1/metering/limits', {
        method: 'POST',
        actorId: 'approver_a',
        headers: {
          'If-Match': '"v2"',
          'Idempotency-Key': 'idem_limit_update_01',
        },
        body: {
          limitId: 'lim_pilot_a_byok',
          perTurnMaxCostMicros: 7_000_000,
          maxToolCallsPerTurn: 5,
        },
      }),
    );
    expect(conflict.status).toBe(409);
  });

  it('C02 API: manual-close rejects non-responsible actors with 403, retains held reservation until formal reconcile-release, permanently excludes operationId, and reports unfreezable independent branches', async () => {
    const resId = 'res_c02_pending_001';

    // 1. Non-responsible actor in same project (`reviewer_b`) -> 403
    const nonResp = await postManualClose(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/manual-close`,
        {
          method: 'POST',
          actorId: 'reviewer_b',
          body: {
            riskAcceptanceNote:
              '复核人尝试绕过负责人直接执行人工结案，应返回 403 拒绝。',
            unknownCostUpperBoundMicros: 4_600_000,
            independentBranchIds: ['branch_compliance_check'],
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(nonResp.status).toBe(403);
    expect((await nonResp.json()).code).toBe('FORBIDDEN_ACTION');

    // 2. Out-of-scope actor (`unauthorized_c`, only Project B) -> uniform 404
    const outOfScope = await postManualClose(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/manual-close`,
        {
          method: 'POST',
          actorId: 'unauthorized_c',
          body: {
            riskAcceptanceNote: '跨项目越权尝试人工结案，应统一返回 404。',
            unknownCostUpperBoundMicros: 4_600_000,
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(outOfScope.status).toBe(404);
    expect((await outOfScope.json()).code).toBe('NOT_FOUND');

    // 3. Zero unknownCostUpperBoundMicros -> 422
    const zeroBound = await postManualClose(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/manual-close`,
        {
          method: 'POST',
          actorId: 'approver_a',
          body: {
            riskAcceptanceNote: '试图将未知费用上界设为 0，应被拒绝。',
            unknownCostUpperBoundMicros: 0,
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(zeroBound.status).toBe(422);

    // 4. Responsible lead (`approver_a`) executes C02 manual_close -> 200 (with mandatory If-Match + Idempotency-Key)
    const mcRes = await postManualClose(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/manual-close`,
        {
          method: 'POST',
          actorId: 'approver_a',
          headers: {
            'If-Match': '"v1"',
            'Idempotency-Key': 'idem_c02_mc_001',
          },
          body: {
            riskAcceptanceNote:
              '远端模型通道超时 30 分钟无回执，负责人确认承担上界风险并保留预占待正式账单核销。',
            unknownCostUpperBoundMicros: 4_800_000,
            independentBranchIds: [
              'branch_quote_verify', // own blocked branch -> MUST be filtered out!
              'branch_compliance_check',
              'branch_competitor_scan',
            ],
            executionMode: 'byok',
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(mcRes.status).toBe(200);
    const mcJson = await mcRes.json();
    expect(mcJson.ok).toBe(true);
    expect(mcJson.data.reservation.status).toBe('manual_closed');
    expect(mcJson.data.autoReleaseForbidden).toBe(true);
    expect(mcJson.data.excludedFromTicketIssuance).toBe(true);
    expect(mcJson.data.permanentlyExcludedOperationId).toBe(
      'op_c02_remote_timeout_001',
    );
    // Held reservation MUST stay locked (¥4.00 = 4_000_000 micros)!
    expect(mcJson.data.reservation.heldMicros).toBe(4_000_000);
    expect(mcJson.data.accountSnapshot.reservedMicros).toBe(4_000_000);
    // Own branch filtered out; only independent sibling branches reported!
    expect(mcJson.data.unfreezableIndependentBranches).toEqual([
      'branch_compliance_check',
      'branch_competitor_scan',
    ]);
    // Contract schema validates cleanly
    expect(
      MeteringReservationSchema.safeParse(mcJson.data.contractReservation)
        .success,
    ).toBe(true);
    // MeteringRuntime permanently excludes operationId
    expect(
      getMeteringRuntime().excludedTicketOperationIds.has(
        'op_c02_remote_timeout_001',
      ),
    ).toBe(true);

    // 5. Usage summary immediately reflects updated upper bound (¥4.80) and locked reservation (¥4.00)
    const afterMcSummary = await getUsageSummary(
      makeRequest('http://localhost/api/v1/usage/summary', {
        actorId: 'approver_a',
      }),
    );
    const afterMcJson = await afterMcSummary.json();
    expect(afterMcJson.data.totals.heldReservationMicros).toBe(4_000_000);
    expect(afterMcJson.data.totals.unknownCostUpperBoundMicros).toBe(4_800_000);

    // 6. Formal billing reconciliation release rejects non-responsible actor (403)
    const nonRespRec = await postReconcileRelease(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/reconcile-release`,
        {
          method: 'POST',
          actorId: 'reviewer_b',
          body: {
            reconciliationRef: 'INV-2026-12-9999',
            reconciledCostMicros: 3_000_000,
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(nonRespRec.status).toBe(403);

    // 7. Responsible actor executes formal reconcile-release with provider bill proof -> 200
    const recRes = await postReconcileRelease(
      makeRequest(
        `http://localhost/api/v1/metering/reservations/${resId}/reconcile-release`,
        {
          method: 'POST',
          actorId: 'approver_a',
          headers: { 'Idempotency-Key': 'idem_c02_rec_001' },
          body: {
            reconciliationRef: 'INV-2026-12-0089',
            reconciledCostMicros: 3_000_000,
            executionMode: 'byok',
          },
        },
      ),
      { params: Promise.resolve({ id: resId }) },
    );
    expect(recRes.status).toBe(200);
    const recJson = await recRes.json();
    expect(recJson.data.reservation.status).toBe(
      'reconciled_after_manual_close',
    );
    expect(recJson.data.reservation.heldMicros).toBe(0);
    expect(recJson.data.reservation.settledMicros).toBe(3_000_000);
    expect(recJson.data.accountSnapshot.reservedMicros).toBe(0);
    // Still permanently excluded from ticket issuance!
    expect(recJson.data.excludedFromTicketIssuance).toBe(true);
    expect(
      getMeteringRuntime().ledger.isOperationExcluded(
        'op_c02_remote_timeout_001',
      ),
    ).toBe(true);

    // 8. Usage summary after formal reconciliation shows ¥8.00 settled, ¥0 held, ¥0 unknown upper bound
    const finalSummary = await getUsageSummary(
      makeRequest('http://localhost/api/v1/usage/summary', {
        actorId: 'approver_a',
      }),
    );
    const finalJson = await finalSummary.json();
    expect(finalJson.data.totals.settledCostMicros).toBe(8_000_000);
    expect(finalJson.data.totals.heldReservationMicros).toBe(0);
    expect(finalJson.data.totals.unknownCostUpperBoundMicros).toBe(0);
  });

  it('Usage UI model provides all 6 clean commercial drill-down tabs with zero internal slot labels', () => {
    expect(USAGE_DRILLDOWN_TABS.map((t) => t.label)).toEqual([
      '按回答',
      '按会话',
      '按 Bot',
      '按工作项',
      '按项目',
      '按通道与账单',
    ]);
    for (const tab of USAGE_DRILLDOWN_TABS) {
      expect(tab.label).not.toMatch(/W2|S5|X10|K2|C02|US-/i);
      expect(tab.description).not.toMatch(/W2|S5|X10|K2|C02|US-/i);
    }
    expect(formatMicrosMoney(4_600_000, 'CNY')).toBe('¥4.60');
    expect(formatMicrosMoney(null, 'CNY')).toBe('多币种分列');
    expect(getCostStatusDisplay('manual_closed').tone).toBe('warn');
  });
});
