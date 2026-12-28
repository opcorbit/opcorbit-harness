import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  getCapabilityDegradeService,
  resetCapabilityDegradeService,
} from '@/delegation/common/capability-degrade';
import {
  getBillingP8L2Service,
  resetBillingP8L2Service,
} from '@/domain/reconciliation/billing-p8-l2';
import { getRuntimeState, resetRuntimeState } from '@/http';
import {
  GET as getBillingAudit,
  POST as postBillingAudit,
} from '../../../app/api/v1/billing-audit/route';
import {
  GET as getCapabilityDegrade,
  POST as postCapabilityDegrade,
} from '../../../app/api/v1/billing-audit/capability-degrade/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

function authHeaders(
  actorId = 'single_sme_owner',
  tenantId = 'tenant_synth_001',
  extra: Record<string, string> = {},
): HeadersInit {
  return createSignedAuthHeaders(actorId, {
    'x-opcorbit-tenant': tenantId,
    ...extra,
  });
}

describe('Wave 3 Slot 5 — Authenticated /api/v1/billing-audit/** & Quiet v4 Panel', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetBillingP8L2Service();
    resetCapabilityDegradeService();
  });

  it('enforces P0-1 cookie auth (rejects unauthenticated & spoofed actor headers with 401 + clearClientCache=true)', async () => {
    const res1 = await getBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit'),
    );
    expect(res1.status).toBe(401);
    const body1 = (await res1.json()) as Record<string, unknown>;
    expect(body1.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(body1.clearClientCache).toBe(true);

    // Spoofed x-opcorbit-actor header MUST be ignored and rejected with 401
    const res2 = await getCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        headers: { 'x-opcorbit-actor': 'single_sme_owner' },
      }),
    );
    expect(res2.status).toBe(401);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(body2.clearClientCache).toBe(true);
  });

  it('enforces mandatory Idempotency-Key (400/replay/409), mandatory If-Match (412), and syntheticOnly (422) on /api/v1/billing-audit', async () => {
    const weeklyPayload = {
      action: 'weekly_reconcile',
      operationId: 'op_wk_audit_001',
      projectId: 'proj_synth_pilot_a',
      weekLabel: '2026-W52',
      windowStartDate: '2026-12-21',
      windowEndDate: '2026-12-27',
      syntheticOnly: true,
      expectedSources: ['src_stripe'],
      observedSources: ['src_stripe'],
      subscriptions: [],
      receipts: [
        {
          receiptId: 'rcpt_api_1',
          originalTransactionId: 'tx_api_dup_01',
          subscriptionId: 'sub_api_1',
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          observedBillingPeriod: '2026-11',
          sourceId: 'src_stripe',
          status: 'charged',
          amountCents: 1500,
          costKnown: true,
          actualChargedAt: '2026-11-30T23:55:00.000Z',
          observedAt: '2026-11-30T23:56:00.000Z',
        },
        {
          receiptId: 'rcpt_api_2',
          originalTransactionId: 'tx_api_dup_01',
          subscriptionId: 'sub_api_1',
          payerEntity: 'OpcOrbit-CN-HQ',
          currency: 'CNY',
          observedBillingPeriod: '2026-12',
          sourceId: 'src_stripe',
          status: 'charged',
          amountCents: 1500,
          costKnown: true,
          actualChargedAt: '2026-11-30T23:55:00.000Z',
          observedAt: '2026-12-01T00:02:00.000Z',
        },
      ],
    };

    // Missing Idempotency-Key -> 400
    const noIdem = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'if-match': '"v1"',
        }),
        body: JSON.stringify(weeklyPayload),
      }),
    );
    expect(noIdem.status).toBe(400);

    // Missing If-Match -> 412
    const noIfMatch = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_wk_001',
        }),
        body: JSON.stringify(weeklyPayload),
      }),
    );
    expect(noIfMatch.status).toBe(412);

    // Valid POST -> 201 + ETag "v2"
    const created = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_wk_001',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(weeklyPayload),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');
    const createdJson = (await created.json()) as {
      data: { weeklyReport: { totalActualPaidCents: number; crossMonthDuplicatesCollapsed: number } };
    };
    expect(createdJson.data.weeklyReport.totalActualPaidCents).toBe(1500);
    expect(createdJson.data.weeklyReport.crossMonthDuplicatesCollapsed).toBe(1);

    // Exact replay with same Idempotency-Key -> 201 + X-Idempotency-Replayed: true
    const replay = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_wk_001',
          'if-match': '"v1"',
        }),
        body: JSON.stringify(weeklyPayload),
      }),
    );
    expect(replay.status).toBe(201);
    expect(replay.headers.get('x-idempotency-replayed')).toBe('true');

    // Same Idempotency-Key with altered params -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const conflict = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_wk_001',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({ ...weeklyPayload, weekLabel: '2026-W51' }),
      }),
    );
    expect(conflict.status).toBe(409);

    // syntheticOnly: false -> 422 rejected
    const nonSynth = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_wk_nonsynth',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({ ...weeklyPayload, syntheticOnly: false }),
      }),
    );
    expect(nonSynth.status).toBe(422);

    // Run US-156 split_accounting & US-163 monthly_coverage via REST
    const splitRes = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_split_001',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'split_accounting',
          projectId: 'proj_synth_pilot_a',
          reconciliationPeriod: '2026-12',
          syntheticOnly: true,
          charges: [
            {
              receiptKey: 'rk_1',
              originalTransactionId: 'tx_1',
              category: 'payg',
              payerEntity: 'OpcOrbit-CN-HQ',
              currency: 'CNY',
              originalBillingPeriod: '2026-12',
              observedInPeriod: '2026-12',
              postingStatus: 'settled',
              amountCents: 2800,
              observedAt: '2026-12-20T00:00:00.000Z',
            },
          ],
          refunds: [
            {
              refundId: 'ref_1',
              originalTransactionId: 'tx_1',
              payerEntity: 'OpcOrbit-CN-HQ',
              currency: 'CNY',
              originalBillingPeriod: '2026-12',
              observedInPeriod: '2026-12',
              refundAmountCents: 300,
              postingStatus: 'settled',
              observedAt: '2026-12-21T00:00:00.000Z',
            },
          ],
        }),
      }),
    );
    expect(splitRes.status).toBe(201);
    expect(splitRes.headers.get('etag')).toBe('"v3"');

    const monthlyRes = await postBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_mo_001',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'monthly_coverage',
          projectId: 'proj_synth_pilot_a',
          cycleLabel: '2026-12',
          cycleStartDate: '2026-11-28',
          currentDate: '2026-12-27',
          asOfTimestamp: '2026-12-27T18:00:00.000Z',
          syntheticOnly: true,
          records: [],
        }),
      }),
    );
    expect(monthlyRes.status).toBe(201);
    expect(monthlyRes.headers.get('etag')).toBe('"v4"');

    // GET reflects all 3 persisted reports for tenant_synth_001
    const getRes = await getBillingAudit(
      new Request('http://localhost:3000/api/v1/billing-audit', {
        headers: authHeaders(),
      }),
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      data: {
        weeklyReports: unknown[];
        splitAccountingRuns: unknown[];
        monthlyReports: unknown[];
      };
    };
    expect(getJson.data.weeklyReports).toHaveLength(1);
    expect(getJson.data.splitAccountingRuns).toHaveLength(1);
    expect(getJson.data.monthlyReports).toHaveLength(1);
  });

  it('serves Grok separation, multi-tool inventory backfill, and near-quota manual degrade via /api/v1/billing-audit/capability-degrade with strict tenant isolation', async () => {
    // 1. Classify Grok (US-161)
    const grokRes = await postCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_grok_1',
          'if-match': '"v1"',
        }),
        body: JSON.stringify({
          action: 'classify_grok',
          projectId: 'proj_synth_pilot_a',
          syntheticOnly: true,
          events: [
            {
              eventId: 'ev_g_bot',
              mirrorKey: 'm_g_bot',
              role: 'grok_bot',
              displayName: 'Grok',
              originApp: 'Feishu',
              receivingTool: 'Grok Bot',
              observedAt: '2026-12-27T10:00:00.000Z',
            },
            {
              eventId: 'ev_g_conn',
              mirrorKey: 'm_g_conn',
              role: 'grok_connection_event',
              displayName: 'Grok',
              originApp: 'Gateway',
              receivingTool: 'WS',
              observedAt: '2026-12-27T10:00:00.000Z',
            },
          ],
        }),
      }),
    );
    expect(grokRes.status).toBe(201);
    expect(grokRes.headers.get('etag')).toBe('"v2"');

    // 2. Register multi-tool inventory & manually backfill evidence (US-162)
    const invRes = await postCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_inv_1',
          'if-match': '"v2"',
        }),
        body: JSON.stringify({
          action: 'register_inventory',
          projectId: 'proj_synth_pilot_a',
          syntheticOnly: true,
          tools: [
            { toolId: 'windsurf', toolName: 'Windsurf', vendor: 'Codeium' },
          ],
        }),
      }),
    );
    expect(invRes.status).toBe(201);
    expect(invRes.headers.get('etag')).toBe('"v3"');

    const backfillRes = await postCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_bf_1',
          'if-match': '"v3"',
        }),
        body: JSON.stringify({
          action: 'backfill_tool_evidence',
          toolId: 'windsurf',
          evidenceDate: '2026-12-27T14:00:00.000Z',
          sourceRef: 'manual_audit_01',
          verifiableCapabilities: ['代码只读分析'],
          remainingGaps: [],
        }),
      }),
    );
    expect(backfillRes.status).toBe(200);
    expect(backfillRes.headers.get('etag')).toBe('"v4"');

    // 3. Evaluate near-quota manual degrade (US-157)
    const evalRes = await postCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        headers: authHeaders('single_sme_owner', 'tenant_synth_001', {
          'idempotency-key': 'idem_qdeg_1',
          'if-match': '"v4"',
        }),
        body: JSON.stringify({
          action: 'evaluate_quota_degrade',
          projectId: 'proj_synth_pilot_a',
          payerEntity: 'OpcOrbit-CN-HQ',
          billingCycle: '2026-12',
          quotaBucketId: 'bucket_main',
          thresholdSource: 'org_policy_20pct',
          bucketLimitCents: 10000,
          quotaKnown: true,
          quotaUpdatedAt: '2026-12-27T15:00:00.000Z',
          aliasUsages: [
            { aliasId: 'a1', aliasLabel: 'A1', consumedCents: 8500, reservedInFlightCents: 500 },
          ],
          inFlightActions: [
            {
              actionId: 'inf_1',
              workItemId: 'wi_1',
              aliasId: 'a1',
              reservedExposureCents: 500,
              status: 'in_flight_locked',
            },
          ],
          unsentActions: [
            {
              actionId: 'uns_1',
              workItemId: 'wi_2',
              title: '自动批处理',
              essential: false,
              estimatedCostCents: 200,
              requiresQuota: true,
              originalPermissionGranted: true,
            },
          ],
          syntheticOnly: true,
        }),
      }),
    );
    expect(evalRes.status).toBe(201);
    const evalJson = (await evalRes.json()) as {
      data: { quotaEvaluation: { evaluationId: string; unsentActionsDispatched: number } };
    };
    expect(evalJson.data.quotaEvaluation.unsentActionsDispatched).toBe(0);
    const evalId = evalJson.data.quotaEvaluation.evaluationId;

    // 4. Read-only GET manual view returns 0 retries, 0 path switches, 0 connections
    const getView = await getCapabilityDegrade(
      new Request(
        `http://localhost:3000/api/v1/billing-audit/capability-degrade?inspectEvaluationId=${evalId}`,
        { headers: authHeaders() },
      ),
    );
    expect(getView.status).toBe(200);
    const viewJson = (await getView.json()) as {
      data: {
        autoRetriesTriggered: number;
        silentPathSwitchTriggered: boolean;
        connectionsActivatedCount: number;
        manualView: { autoRetriesTriggered: number; newCallsInitiated: number };
      };
    };
    expect(viewJson.data.autoRetriesTriggered).toBe(0);
    expect(viewJson.data.silentPathSwitchTriggered).toBe(false);
    expect(viewJson.data.connectionsActivatedCount).toBe(0);
    expect(viewJson.data.manualView.newCallsInitiated).toBe(0);

    // 5. Cross-tenant isolation + uniform 404 + C01 revocation fail-closed:
    // 5a. Service-level tenant boundary isolation
    expect(
      getCapabilityDegradeService().getQuotaEvaluationById(
        'tenant_synth_002',
        evalId,
      ),
    ).toBeNull();
    expect(getBillingP8L2Service().listWeeklyReports('tenant_synth_002')).toEqual(
      [],
    );

    // 5b. Cross-tenant header mismatch rejected with 401 UNAUTHENTICATED_CLEAR_SCREEN
    const tenantMismatch = await getCapabilityDegrade(
      new Request(
        `http://localhost:3000/api/v1/billing-audit/capability-degrade?inspectEvaluationId=${evalId}`,
        {
          headers: authHeaders('single_sme_owner', 'tenant_synth_002'),
        },
      ),
    );
    expect(tenantMismatch.status).toBe(401);

    // 5c. Nonexistent evaluationId returns exact G05 uniform 404 body
    const unknownEval = await getCapabilityDegrade(
      new Request(
        'http://localhost:3000/api/v1/billing-audit/capability-degrade?inspectEvaluationId=qdeg_nonexistent',
        { headers: authHeaders() },
      ),
    );
    expect(unknownEval.status).toBe(404);
    expect(await unknownEval.text()).toBe(
      '{"code":"NOT_FOUND","message":"Resource not found"}',
    );

    // 5d. C01 revocation fail-closed: stale controlEpoch -> 409 CONTROL_EPOCH_STALE
    const preRevokeHeaders = authHeaders('single_sme_owner', 'tenant_synth_001', {
      'idempotency-key': 'idem_post_revoke_1',
      'if-match': '"v5"',
    });
    const runtime = getRuntimeState();
    runtime.controlPlane.bumpControlEpoch('tenant_synth_001', null);
    runtime.controlPlane.assertNotRevokedSync = (tId, oppId, expectedEpoch) => {
      const current = runtime.controlPlane.getControlEpoch(tId, oppId);
      if (expectedEpoch !== undefined && expectedEpoch < current) {
        throw new ControlRevocationError(
          'REVOKED',
          `Control epoch advanced from ${expectedEpoch} to ${current}`,
          {
            partitionKey: `${tId}:*`,
            expectedEpoch,
            observedEpoch: current,
            heartbeatAgeMs: 0,
          },
        );
      }
    };
    const revokedPost = await postCapabilityDegrade(
      new Request('http://localhost:3000/api/v1/billing-audit/capability-degrade', {
        method: 'POST',
        headers: preRevokeHeaders,
        body: JSON.stringify({
          action: 'preview_quota_recovery',
          evaluationId: evalId,
          proposedBucketLimitCents: 20000,
          proposedQuotaKnown: true,
          authorizationChanges: ['恢复自动派发'],
          explicitRecoveryConfirmed: false,
        }),
      }),
    );
    expect(revokedPost.status).toBe(409);
    const revokedJson = (await revokedPost.json()) as { code: string };
    expect(revokedJson.code).toBe('CONTROL_EPOCH_STALE');
  });

  it('verifies Quiet v4 BillingReconcilePanel.tsx implements all 6 US tabs, revocation hygiene, InternalSelfUseBanner, and If-Match + Idempotency-Key', () => {
    const panelSource = fs.readFileSync(
      path.resolve(process.cwd(), 'features/usage/BillingReconcilePanel.tsx'),
      'utf8',
    );
    expect(panelSource).toContain('US-155');
    expect(panelSource).toContain('US-156');
    expect(panelSource).toContain('US-157');
    expect(panelSource).toContain('US-161');
    expect(panelSource).toContain('US-162');
    expect(panelSource).toContain('US-163');
    expect(panelSource).toContain('InternalSelfUseBanner');
    expect(panelSource).toContain('subscribeRevocation');
    expect(panelSource).toContain('clearAllOnRevocation');
    expect(panelSource).toContain("'If-Match'");
    expect(panelSource).toContain("'Idempotency-Key'");
  });
});
