import { beforeEach, describe, expect, it } from 'vitest';
import { resetRuntimeState } from '@/http';
import { resetReconciliationService } from '@/domain/reconciliation';
import { resetDailyBriefService } from '@/domain/daily';
import { resetIncidentService } from '@/domain/incidents';
import {
  GET as getReconciliation,
  POST as postReconciliation,
} from '../../../app/api/v1/reconciliation/route';
import { POST as postPreconditions } from '../../../app/api/v1/reconciliation/preconditions/route';
import {
  GET as getHandoffs,
  POST as postHandoffs,
} from '../../../app/api/v1/reconciliation/handoffs/route';
import { GET as getCapabilities } from '../../../app/api/v1/reconciliation/capabilities/route';
import {
  GET as getDailyBriefs,
  POST as postDailyBriefs,
} from '../../../app/api/v1/daily/briefs/route';
import {
  GET as getIncidents,
  POST as postIncidents,
} from '../../../app/api/v1/incidents/route';
import { POST as postIncidentClose } from '../../../app/api/v1/incidents/[id]/close/route';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let w2s6IdemSeq = 0;

function authHeaders(extra: Record<string, string> = {}): HeadersInit {
  const hasIdem = Object.keys(extra).some(
    (k) => k.toLowerCase() === 'idempotency-key',
  );
  w2s6IdemSeq += 1;
  return createSignedAuthHeaders('single_sme_owner', {
    'x-opcorbit-tenant': 'tenant_synth_001',
    ...(hasIdem ? {} : { 'Idempotency-Key': `idem_w2s6_${w2s6IdemSeq}` }),
    ...extra,
  });
}

describe('W2-S6 REST API Handlers (/api/v1/{reconciliation,daily,incidents})', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetReconciliationService();
    resetDailyBriefService();
    resetIncidentService();
  });

  it('rejects unauthenticated requests with 401 UNAUTHENTICATED_CLEAR_SCREEN & clearClientCache=true', async () => {
    const res = await getReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation'),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(body.clearClientCache).toBe(true);
  });

  it('enforces If-Match (412), operationId replay & param conflict (409), and syntheticOnly guardrail (422) on /api/v1/reconciliation', async () => {
    const payload = {
      operationId: 'op_recon_001',
      projectId: 'proj_synth_pilot_a',
      periodLabel: '2026-12',
      syntheticOnly: true,
      records: [
        {
          mirrorKey: 'm_src_1',
          sourceSystem: 'official_receipt_ledger',
          logicalDelegationId: 'dlg_http_001',
          displayName: 'HTTP 对账测试',
          externalReceiptId: 'rcpt_http_01',
          amountCents: 600,
          refundCents: 0,
          costKnown: true,
          observedAt: '2026-12-28T01:00:00.000Z',
        },
      ],
    };

    // Missing If-Match -> 412
    const missingIfMatch = await postReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(payload),
      }),
    );
    expect(missingIfMatch.status).toBe(412);

    // Valid If-Match "v1" -> 201
    const created = await postReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v2"');

    // Exact retry with same operationId -> replays cleanly with X-Idempotency-Replayed: true
    const replayed = await postReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify(payload),
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // Same operationId with altered params -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const conflict = await postReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v2"' }),
        body: JSON.stringify({ ...payload, periodLabel: '2026-11' }),
      }),
    );
    expect(conflict.status).toBe(409);

    // syntheticOnly: false -> 422 rejected
    const nonSynthetic = await postReconciliation(
      new Request('http://localhost:3000/api/v1/reconciliation', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v2"' }),
        body: JSON.stringify({
          ...payload,
          operationId: 'op_recon_non_synth',
          syntheticOnly: false,
        }),
      }),
    );
    expect(nonSynthetic.status).toBe(422);
  });

  it('serves capabilities, preconditions, and dual-target handoffs via REST', async () => {
    const capRes = await getCapabilities(
      new Request(
        'http://localhost:3000/api/v1/reconciliation/capabilities?requireExternalDelivery=true',
        { headers: authHeaders() },
      ),
    );
    expect(capRes.status).toBe(200);
    const capBody = (await capRes.json()) as {
      data: { inventory: { delegationsInitiated: number; cards: unknown[] } };
    };
    expect(capBody.data.inventory.delegationsInitiated).toBe(0);
    expect(capBody.data.inventory.cards).toHaveLength(5);

    const preRes = await postPreconditions(
      new Request('http://localhost:3000/api/v1/reconciliation/preconditions', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          action: 'evaluate_preconditions',
          operationId: 'op_pre_001',
          projectId: 'proj_synth_pilot_a',
          workItemId: 'wi_alpha_001',
          syntheticOnly: true,
          globalExecutionAuthorizationGranted: false,
          branches: [
            {
              branchId: 'b_cost',
              branchTitle: '成本支',
              requiredBusinessInputs: ['budget'],
              providedBusinessInputs: { budget: 10000 },
              requiresPaidExecution: true,
            },
          ],
        }),
      }),
    );
    expect(preRes.status).toBe(200);
    const preBody = (await preRes.json()) as {
      data: { evaluation: { missingExecutionAuthorization: boolean; newPaidDelegationsCount: number } };
    };
    expect(preBody.data.evaluation.missingExecutionAuthorization).toBe(true);
    expect(preBody.data.evaluation.newPaidDelegationsCount).toBe(0);

    const hofRes = await postHandoffs(
      new Request('http://localhost:3000/api/v1/reconciliation/handoffs', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          action: 'dispatch',
          operationId: 'op_hof_001',
          handoffGroupId: 'hg_http_001',
          projectId: 'proj_synth_pilot_a',
          workItemId: 'wi_alpha_001',
          sourceThreadId: 'thr_plan_01',
          sourceVersion: 1,
          approvalVersion: 1,
          alignedUsIds: ['US-126'],
          syntheticOnly: true,
          targets: [
            {
              targetRoleLabel: '外部工具',
              targetKind: 'manual_external_draft',
              targetThreadId: 'thr_ext_01',
              gateId: 'gate_ext',
              returnLocation: '/work-items/wi_alpha_001',
              requiredReturnFields: ['summary'],
            },
          ],
        }),
      }),
    );
    expect(hofRes.status).toBe(201);

    const listHof = await getHandoffs(
      new Request('http://localhost:3000/api/v1/reconciliation/handoffs', {
        headers: authHeaders(),
      }),
    );
    expect(listHof.status).toBe(200);
  });

  it('enforces manual-only synthetic guardrails on /api/v1/daily/briefs', async () => {
    const autoCronRes = await postDailyBriefs(
      new Request('http://localhost:3000/api/v1/daily/briefs', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          action: 'morning_brief',
          operationId: 'op_daily_cron_bad',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          triggerSource: 'background_cron',
          autoScheduleEnabled: true,
          windowStart: '2026-12-28T00:00:00.000Z',
          windowEnd: '2026-12-28T15:59:59.000Z',
          sources: [
            {
              sourceId: 'src_wi',
              sourceKind: 'work_items',
              label: '工作项',
              syncState: 'synced',
              syncedAt: '2026-12-28T00:10:00.000Z',
              authorized: true,
            },
          ],
          sourceItems: [],
        }),
      }),
    );
    expect(autoCronRes.status).toBe(422);

    const okMorning = await postDailyBriefs(
      new Request('http://localhost:3000/api/v1/daily/briefs', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          action: 'morning_brief',
          operationId: 'op_daily_morning_01',
          projectId: 'proj_synth_pilot_a',
          businessDate: '2026-12-28',
          windowStart: '2026-12-28T00:00:00.000Z',
          windowEnd: '2026-12-28T15:59:59.000Z',
          sources: [
            {
              sourceId: 'src_wi',
              sourceKind: 'work_items',
              label: '工作项',
              syncState: 'synced',
              syncedAt: '2026-12-28T00:10:00.000Z',
              authorized: true,
            },
          ],
          sourceItems: [],
        }),
      }),
    );
    expect(okMorning.status).toBe(201);

    const getBundle = await getDailyBriefs(
      new Request(
        'http://localhost:3000/api/v1/daily/briefs?projectId=proj_synth_pilot_a&businessDate=2026-12-28',
        { headers: authHeaders() },
      ),
    );
    expect(getBundle.status).toBe(200);
  });

  it('handles incident ingest, 409 NEW_FAILURE_BLOCKS_CLOSE, 201 linked recurrence cycle, and uniform 404 via /api/v1/incidents', async () => {
    const ingestRes = await postIncidents(
      new Request('http://localhost:3000/api/v1/incidents', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          operationId: 'op_inc_ingest_01',
          syntheticOnly: true,
          autoRemediationEnabled: false,
          alerts: [
            {
              tenantId: 'tenant_synth_001',
              alertId: 'alt_http_01',
              fingerprint: 'fp_http_pg',
              subsystem: 'pg_pool',
              severity: 'high',
              summary: '连接池告警',
              observedAt: '2026-12-28T01:00:00.000Z',
              eventKind: 'alert',
              trustedEventId: 'evt_http_01',
            },
            {
              tenantId: 'tenant_synth_001',
              alertId: 'alt_http_rec',
              fingerprint: 'fp_http_pg',
              subsystem: 'pg_pool',
              severity: 'warn',
              summary: '连接池恢复',
              observedAt: '2026-12-28T01:10:00.000Z',
              eventKind: 'recovery',
              trustedEventId: 'evt_http_02',
            },
          ],
        }),
      }),
    );
    expect(ingestRes.status).toBe(201);
    const ingestBody = (await ingestRes.json()) as {
      data: { dedupResult: { clusters: Array<{ cycle: { incidentCycleId: string } }> } };
    };
    const cycleId = ingestBody.data.dedupResult.clusters[0]!.cycle.incidentCycleId;

    // Uniform 404 for nonexistent cycle
    const notFound = await postIncidentClose(
      new Request('http://localhost:3000/api/v1/incidents/inc_nonexistent/close', {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          operationId: 'op_close_404',
          expectedLatestFailureAt: '2026-12-28T01:00:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:10:00.000Z',
          closeRequestedAt: '2026-12-28T01:15:00.000Z',
          syntheticOnly: true,
        }),
      }),
      { params: Promise.resolve({ id: 'inc_nonexistent' }) },
    );
    expect(notFound.status).toBe(404);

    // Ordering 1: New failure commits BEFORE close -> 409 NEW_FAILURE_BLOCKS_CLOSE
    const blockedRes = await postIncidentClose(
      new Request(`http://localhost:3000/api/v1/incidents/${cycleId}/close`, {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v1"' }),
        body: JSON.stringify({
          operationId: 'op_close_blocked_01',
          expectedLatestFailureAt: '2026-12-28T01:00:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:10:00.000Z',
          closeRequestedAt: '2026-12-28T01:15:00.000Z',
          competingFailure: {
            alertId: 'alt_http_fail_before_close',
            summary: '结案前新故障',
            observedAt: '2026-12-28T01:14:00.000Z',
            committedAt: '2026-12-28T01:14:30.000Z',
          },
          syntheticOnly: true,
        }),
      }),
      { params: Promise.resolve({ id: cycleId }) },
    );
    expect(blockedRes.status).toBe(409);
    const blockedBody = (await blockedRes.json()) as { conflictCode: string };
    expect(blockedBody.conflictCode).toBe('NEW_FAILURE_BLOCKS_CLOSE');

    // Now close with fresh recovery after 01:14:00, while recurrence arrives AFTER close -> 201 linked cycle
    const linkedRes = await postIncidentClose(
      new Request(`http://localhost:3000/api/v1/incidents/${cycleId}/close`, {
        method: 'POST',
        headers: authHeaders({ 'if-match': '"v2"' }),
        body: JSON.stringify({
          operationId: 'op_close_linked_02',
          expectedLatestFailureAt: '2026-12-28T01:14:00.000Z',
          recoveryCheckPassedAt: '2026-12-28T01:20:00.000Z',
          closeRequestedAt: '2026-12-28T01:25:00.000Z',
          competingFailure: {
            alertId: 'alt_http_recur_after_close',
            summary: '结案后复发',
            observedAt: '2026-12-28T01:40:00.000Z',
            committedAt: '2026-12-28T01:40:05.000Z',
          },
          syntheticOnly: true,
        }),
      }),
      { params: Promise.resolve({ id: cycleId }) },
    );
    expect(linkedRes.status).toBe(201);
    const linkedBody = (await linkedRes.json()) as {
      data: {
        resolution: { linkedPriorCycleId: string };
        linkedNewIncident: { cycle: { cycleNumber: number; previousClosedCycleId: string } };
      };
    };
    expect(linkedBody.data.resolution.linkedPriorCycleId).toBe(cycleId);
    expect(linkedBody.data.linkedNewIncident.cycle.cycleNumber).toBe(2);
    expect(linkedBody.data.linkedNewIncident.cycle.previousClosedCycleId).toBe(cycleId);

    const listRes = await getIncidents(
      new Request('http://localhost:3000/api/v1/incidents', {
        headers: authHeaders(),
      }),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { data: { count: number } };
    expect(listBody.data.count).toBe(2);
  });
});
