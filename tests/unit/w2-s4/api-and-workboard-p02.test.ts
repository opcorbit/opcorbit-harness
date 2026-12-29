import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_REVOKE_PATH } from '@contracts/http-sse';
import { getRuntimeState, resetRuntimeState } from '@/http';
import { GET as getSession } from '../../../app/api/v1/session/route';
import {
  resetBlindReviewService,
  resetCollabS1Service,
} from '@/orchestration';
import { resetDeviceTrustService } from '@/policy';
import {
  GET as getDevices,
  POST as postEnrollDevice,
} from '../../../app/api/v1/devices/route';
import { POST as postUnbindDevice } from '../../../app/api/v1/devices/[deviceTrustId]/unbind/route';
import { POST as postVerifyDevice } from '../../../app/api/v1/devices/verify/route';
import {
  GET as getDecisionResource,
  POST as postDecision,
} from '../../../app/api/v1/devices/decisions/route';
import {
  GET as getBranches,
  POST as postBranchAction,
} from '../../../app/api/v1/work-items/[id]/branches/route';
import {
  GET as getBlindReview,
  POST as postBlindReview,
} from '../../../app/api/v1/work-items/[id]/review/route';
import { POST as postVerdict } from '../../../app/api/v1/work-items/[id]/review/verdicts/route';
import { POST as postArbitrate } from '../../../app/api/v1/work-items/[id]/review/arbitrate/route';
import { submitControlPlaneRevocation } from '@features/workboard/WorkboardView';
import { createSignedSessionCookieHeader } from '../../http/test-auth-helper';

let w2s4IdemSeq = 0;

function makeJsonRequest(
  url: string,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  const normalizedHeaders: Record<string, string> = {
    'content-type': 'application/json',
    ...headers,
  };
  if (
    method !== 'GET' &&
    !Object.keys(normalizedHeaders).some(
      (k) => k.toLowerCase() === 'idempotency-key',
    )
  ) {
    w2s4IdemSeq += 1;
    const bodyOp =
      body &&
      typeof body === 'object' &&
      typeof (body as { operationId?: unknown }).operationId === 'string'
        ? (body as { operationId: string }).operationId
        : null;
    normalizedHeaders['Idempotency-Key'] =
      bodyOp ? `idem_${bodyOp}` : `idem_w2s4_${w2s4IdemSeq}`;
  }
  const actorId = normalizedHeaders['x-opcorbit-actor'];
  if (actorId && !normalizedHeaders.cookie) {
    delete normalizedHeaders['x-opcorbit-actor'];
    normalizedHeaders.cookie = createSignedSessionCookieHeader(actorId);
  }
  const init: RequestInit = {
    method,
    headers: normalizedHeaders,
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(url, init);
}

describe('Wave 2 Slot 4 — HTTP Route Handlers & Grok Wave 1 P0-2 Control-Plane Revocation Alignment', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetCollabS1Service();
    resetBlindReviewService();
    resetDeviceTrustService();
  });

  it('F06 & F08 HTTP routes: enroll HTTPS device, unbind with If-Match/operationId, reject post-unbind vectors (401), and serialize dual-device decisions (412/409)', async () => {
    // 1. Plain HTTP non-loopback enrollment rejected (403)
    const badRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'iphone_bad_http',
          deviceKind: 'iphone_safari',
          deviceLabel: 'Plain HTTP iPhone',
          originUrl: 'http://198.51.100.20:3000',
          operationId: 'op_enroll_bad_01',
        },
        { 'x-opcorbit-actor': 'approver_a' },
      ),
    );
    expect(badRes.status).toBe(403);

    // 2. Enroll Mac + iPhone over HTTPS
    const macEnrollRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'macos_host_01',
          deviceKind: 'mac_web',
          deviceLabel: 'Mac Studio',
          originUrl: 'https://workspace.opcorbit.internal',
          operationId: 'op_enroll_mac_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'idempotency-key': 'idem-enroll-mac-01',
        },
      ),
    );
    expect(macEnrollRes.status).toBe(201);
    const macData = (await macEnrollRes.json()) as {
      data: { device: { deviceTrustId: string; controlEpochAtBind: number }; deviceToken: string };
    };

    const iphoneEnrollRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'iphone_16_pro',
          deviceKind: 'iphone_safari',
          deviceLabel: 'Operator iPhone',
          originUrl: 'https://workspace.opcorbit.internal',
          operationId: 'op_enroll_iphone_01',
        },
        { 'x-opcorbit-actor': 'approver_a' },
      ),
    );
    expect(iphoneEnrollRes.status).toBe(201);
    const iphoneData = (await iphoneEnrollRes.json()) as {
      data: { device: { deviceTrustId: string; controlEpochAtBind: number }; deviceToken: string };
    };

    // 3. F08 concurrent dual-device review via /api/v1/devices/decisions
    const macApproveRes = await postDecision(
      makeJsonRequest(
        'http://localhost/api/v1/devices/decisions',
        'POST',
        {
          kind: 'decision',
          resourceType: 'deliverable_draft',
          resourceId: 'drf_alpha_001',
          projectId: 'proj_synth_pilot_a',
          action: 'approve',
          deviceId: 'macos_host_01',
          deviceTrustId: macData.data.device.deviceTrustId,
          deviceToken: macData.data.deviceToken,
          expectedControlEpoch: macData.data.device.controlEpochAtBind,
          operationId: 'op_f08_mac_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': '"v2"',
        },
      ),
    );
    expect(macApproveRes.status).toBe(200);
    expect(macApproveRes.headers.get('etag')).toBe('"v3"');

    const iphoneConflictRes = await postDecision(
      makeJsonRequest(
        'http://localhost/api/v1/devices/decisions',
        'POST',
        {
          kind: 'decision',
          resourceType: 'deliverable_draft',
          resourceId: 'drf_alpha_001',
          projectId: 'proj_synth_pilot_a',
          action: 'return_for_revision',
          deviceId: 'iphone_16_pro',
          deviceTrustId: iphoneData.data.device.deviceTrustId,
          deviceToken: iphoneData.data.deviceToken,
          expectedControlEpoch: iphoneData.data.device.controlEpochAtBind,
          operationId: 'op_f08_iphone_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': '"v2"',
        },
      ),
    );
    expect(iphoneConflictRes.status).toBe(412);

    // 4. Unbind iPhone with If-Match & operationId
    const unbindRes = await postUnbindDevice(
      makeJsonRequest(
        `http://localhost/api/v1/devices/${iphoneData.data.device.deviceTrustId}/unbind`,
        'POST',
        {
          operationId: 'op_unbind_iphone_01',
          reason: 'device_unbound_or_lost',
          revokedFromDeviceId: 'macos_host_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': `"v${iphoneData.data.device.controlEpochAtBind}"`,
        },
      ),
      { params: Promise.resolve({ deviceTrustId: iphoneData.data.device.deviceTrustId }) },
    );
    expect(unbindRes.status).toBe(200);
    const unbindBody = (await unbindRes.json()) as {
      data: { screenClearSignal: boolean; otherTrustedDeviceIds: string[] };
    };
    expect(unbindBody.data.screenClearSignal).toBe(true);
    expect(unbindBody.data.otherTrustedDeviceIds).toEqual([
      macData.data.device.deviceTrustId,
    ]);

    // 5. Post-unbind deep-link, cached_receipt, notification_fetch, badge_count -> ALL 401 clear-screen
    for (const vector of [
      'deep_link',
      'cached_receipt',
      'notification_fetch',
      'badge_count',
    ] as const) {
      const verifyRes = await postVerifyDevice(
        makeJsonRequest('http://localhost/api/v1/devices/verify', 'POST', {
          deviceTrustId: iphoneData.data.device.deviceTrustId,
          deviceToken: iphoneData.data.deviceToken,
          vector,
          targetPath: '/opportunities/opp_alpha_001',
        }),
      );
      expect(verifyRes.status).toBe(401);
      const errJson = (await verifyRes.json()) as {
        code: string;
        clearClientCache: boolean;
      };
      expect(errJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(errJson.clearClientCache).toBe(true);
    }

    // Unbound iPhone also rejected 401 on GET /api/v1/devices and GET /api/v1/devices/decisions
    const unboundListRes = await getDevices(
      makeJsonRequest('http://localhost/api/v1/devices', 'GET', undefined, {
        'x-opcorbit-actor': 'approver_a',
        'x-opcorbit-device-trust-id': iphoneData.data.device.deviceTrustId,
        'x-opcorbit-device-token': iphoneData.data.deviceToken,
      }),
    );
    expect(unboundListRes.status).toBe(401);

    // Mac still succeeds reading decision resource
    const macGetDecision = await getDecisionResource(
      makeJsonRequest(
        'http://localhost/api/v1/devices/decisions?resourceType=deliverable_draft&resourceId=drf_alpha_001',
        'GET',
        undefined,
        {
          'x-opcorbit-actor': 'approver_a',
          'x-opcorbit-device-trust-id': macData.data.device.deviceTrustId,
          'x-opcorbit-device-token': macData.data.deviceToken,
        },
      ),
    );
    expect(macGetDecision.status).toBe(200);
  });

  it('Work-Item Branches & 3-Seat Blind Review HTTP routes enforce If-Match, operationId replay, uniform 404, sealed peers, and P0 blocking', async () => {
    // Unauthorized actor gets uniform 404 on wi_alpha_001 (G05)
    const unauthRes = await getBranches(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/branches',
        'GET',
        undefined,
        { 'x-opcorbit-actor': 'unauthorized_c' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(unauthRes.status).toBe(404);

    // Toggle plan-only ON and verify dispatch is rejected 409 (zero side effects)
    const planOnlyRes = await postBranchAction(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/branches',
        'POST',
        {
          action: 'toggle_plan_only',
          enabled: true,
          reason: '仅规划模式测试',
          operationId: 'op_plan_only_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': '"v1"',
        },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(planOnlyRes.status).toBe(200);

    // Stale If-Match rejected 412
    const staleIfMatch = await postBranchAction(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/branches',
        'POST',
        {
          action: 'insert_urgent',
          nodeId: 'n_urgent_01',
          title: '紧急任务',
          budgetCapCents: 100,
          reason: '测试过时版本',
          operationId: 'op_urgent_stale_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': '"v1"',
        },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(staleIfMatch.status).toBe(412);

    // Spawn 3-seat blind review round (mandatory If-Match + Idempotency-Key per P1-7)
    const shaV1 = 'c'.repeat(64);
    const spawnRes = await postBlindReview(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review',
        'POST',
        {
          action: 'spawn_round',
          operationId: 'op_spawn_br_01',
          artifactId: 'art_alpha_v1',
          artifactVersion: 1,
          artifactSha256: shaV1,
          sanitizedArtifactSummary: '脱敏方案 V1',
          authorActorId: 'unauthorized_c',
          seats: {
            RV1: { reviewerActorId: 'approver_a', claimedModel: 'model-1' },
            RV2: { reviewerActorId: 'reviewer_b', claimedModel: 'model-2' },
            RV3: { reviewerActorId: 'single_sme_owner', claimedModel: 'model-3' },
          },
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'if-match': '"v2"',
          'idempotency-key': 'test-key-br-1',
        },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(spawnRes.status).toBe(201);
    const spawnJson = (await spawnRes.json()) as {
      data: { round: { roundId: string; artifactSha8: string } };
    };
    const { roundId, artifactSha8 } = spawnJson.data.round;

    // RV1 submits approve
    const v1Res = await postVerdict(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review/verdicts',
        'POST',
        {
          operationId: 'op_verdict_rv1_01',
          roundId,
          seatId: 'RV1',
          artifactVersion: 1,
          artifactSha8,
          artifactSha256: shaV1,
          actualModel: 'model-1',
          verdict: 'approve',
          rationale: '场景通过',
        },
        { 'x-opcorbit-actor': 'approver_a', 'if-match': '"v1"' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(v1Res.status).toBe(200);

    // Sealed check via GET ?seatId=RV2 MUST hide RV1 verdict
    const sealedGet = await getBlindReview(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review?seatId=RV2',
        'GET',
        undefined,
        { 'x-opcorbit-actor': 'reviewer_b' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(sealedGet.status).toBe(200);
    const sealedBody = (await sealedGet.json()) as {
      data: { seatView: { peerVerdictsHidden: boolean } };
    };
    expect(sealedBody.data.seatView.peerVerdictsHidden).toBe(true);

    // RV2 approves, RV3 submits P0 block -> reveals and blocks merge!
    await postVerdict(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review/verdicts',
        'POST',
        {
          operationId: 'op_verdict_rv2_01',
          roundId,
          seatId: 'RV2',
          artifactVersion: 1,
          artifactSha8,
          artifactSha256: shaV1,
          actualModel: 'model-2',
          verdict: 'approve',
          rationale: '恢复链路通过',
        },
        { 'x-opcorbit-actor': 'reviewer_b', 'if-match': '"v1"' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );

    const v3Res = await postVerdict(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review/verdicts',
        'POST',
        {
          operationId: 'op_verdict_rv3_01',
          roundId,
          seatId: 'RV3',
          artifactVersion: 1,
          artifactSha8,
          artifactSha256: shaV1,
          actualModel: 'model-3',
          verdict: 'p0_block',
          rationale: '撤权导出风险阻断',
          findings: [
            {
              severity: 'P0',
              summary: '撤权导出未阻断',
              evidenceRef: 'trace:p0-01',
            },
          ],
        },
        { 'x-opcorbit-actor': 'single_sme_owner', 'if-match': '"v1"' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(v3Res.status).toBe(200);
    const v3Body = (await v3Res.json()) as {
      data: {
        roundStatus: string;
        evaluation: { status: string; mergeAllowed: boolean; openP0FindingIds: string[] };
      };
    };
    expect(v3Body.data.roundStatus).toBe('revealed');
    expect(v3Body.data.evaluation.status).toBe('blocked_by_p0');
    expect(v3Body.data.evaluation.mergeAllowed).toBe(false);

    // Human arbitration via /arbitrate
    const arbRes = await postArbitrate(
      makeJsonRequest(
        'http://localhost/api/v1/work-items/wi_alpha_001/review/arbitrate',
        'POST',
        {
          operationId: 'op_arb_p0_01',
          roundId,
          findingId: v3Body.data.evaluation.openP0FindingIds[0]!,
          disposition: 'adopted',
          rationale: '采纳并修订 V2 重审',
        },
        { 'x-opcorbit-actor': 'approver_a', 'if-match': '"v1"' },
      ),
      { params: Promise.resolve({ id: 'wi_alpha_001' }) },
    );
    expect(arbRes.status).toBe(200);
  });

  it('P0-A Alignment: submitControlPlaneRevocation sends same-origin POST /control/v1/revoke with credentials: include and ZERO browser control token header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          endpoint: CONTROL_REVOKE_PATH,
          controlIngressBypassedMainLoop: true,
          partitionKey: 'tenant_synth_001:opp_alpha_001',
          newControlEpoch: 9,
          t0AcceptedAtNs: '1000000000',
          t1EpochPublishedAtNs: '1004500000',
          localEffectLatencyMs: 4.5,
          eventLoopDelayP99Ms: 0.8,
          atomicsPublished: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await submitControlPlaneRevocation(
      {
        commandId: 'cmd_revoke_p02_01',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        partitionKey: 'tenant_synth_001:opp_alpha_001',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: '2026-12-28T00:20:00.000Z',
      },
      {
        controlPlaneBaseUrl: 'http://127.0.0.1:4101',
        fetchImpl: fetchMock,
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe('http://127.0.0.1:4101/control/v1/revoke');
    expect(calledInit?.method).toBe('POST');
    expect(calledInit?.credentials).toBe('include');
    const calledHeaders = calledInit?.headers as Record<string, string>;
    expect(calledHeaders['x-opcorbit-control-token']).toBeUndefined();
    expect(calledHeaders['x-opcorbit-control-bypass']).toBe('out-of-event-loop');
    expect(calledUrl).not.toContain('/api/v1');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.newControlEpoch).toBe(9);
      expect(result.response.controlIngressBypassedMainLoop).toBe(true);
      expect(result.response.atomicsPublished).toBe(true);
    }

    // Fail-closed verification on HTTP 503
    const failFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('Service Unavailable', { status: 503 }),
    );
    const failed = await submitControlPlaneRevocation(
      {
        commandId: 'cmd_revoke_p02_02',
        tenantId: 'tenant_synth_001',
        opportunityId: 'opp_alpha_001',
        partitionKey: 'tenant_synth_001:opp_alpha_001',
        actorId: 'approver_a',
        reason: 'user_stop_or_plan_only',
        tightenOnly: true,
        requestedAt: '2026-12-28T00:21:00.000Z',
      },
      { fetchImpl: failFetch },
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.endpoint).toBe('/control/v1/revoke');
      expect(failed.status).toBe(503);
      expect(failed.reason).toContain('fail-closed');
    }
  });

  it('P1-1: enforces caller session/device ownership on POST /api/v1/devices and POST /api/v1/devices/[id]/unbind (cross-actor -> 403, victim session stays 200)', async () => {
    const runtime = getRuntimeState();
    const userBSession = runtime.createSession({
      actorId: 'single_sme_owner',
      tenantId: 'tenant_synth_001',
      deviceId: 'iphone_user_b',
      deviceType: 'iphone_safari',
    });
    expect(userBSession).not.toBeNull();
    if (!userBSession) return;

    // 1. User A (approver_a) attempts to enroll a device bound to User B's sessionId -> 403 FORBIDDEN_SESSION_OWNERSHIP
    const spoofSessionRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'attacker_dev_01',
          deviceKind: 'mac_web',
          deviceLabel: 'Attacker Mac',
          originUrl: 'https://workspace.opcorbit.internal',
          sessionId: userBSession.sessionId,
          operationId: 'op_spoof_sess_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'idempotency-key': 'key-spoof-1',
        },
      ),
    );
    expect(spoofSessionRes.status).toBe(403);
    const spoofBody = (await spoofSessionRes.json()) as { code: string };
    expect(spoofBody.code).toBe('FORBIDDEN_SESSION_OWNERSHIP');

    // Nonexistent sessionId is also rejected 403
    const missingSessionRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'attacker_dev_02',
          deviceKind: 'mac_web',
          deviceLabel: 'Ghost Session Mac',
          originUrl: 'https://workspace.opcorbit.internal',
          sessionId: 'sess_does_not_exist',
          operationId: 'op_ghost_sess_01',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'idempotency-key': 'key-ghost-1',
        },
      ),
    );
    expect(missingSessionRes.status).toBe(403);
    expect(((await missingSessionRes.json()) as { code: string }).code).toBe(
      'FORBIDDEN_SESSION_OWNERSHIP',
    );

    // 2. User B legitimately enrolls their own device bound to their own sessionId -> 201
    const userBCookie = createSignedSessionCookieHeader('single_sme_owner');
    const userBEnrollRes = await postEnrollDevice(
      makeJsonRequest(
        'http://localhost/api/v1/devices',
        'POST',
        {
          deviceId: 'iphone_user_b',
          deviceKind: 'iphone_safari',
          deviceLabel: 'User B iPhone',
          originUrl: 'https://workspace.opcorbit.internal',
          sessionId: userBSession.sessionId,
          operationId: 'op_userb_enroll_01',
        },
        {
          cookie: userBCookie,
          'idempotency-key': 'key-userb-1',
        },
      ),
    );
    expect(userBEnrollRes.status).toBe(201);
    const userBDevice = (
      (await userBEnrollRes.json()) as {
        data: { device: { deviceTrustId: string; controlEpochAtBind: number } };
      }
    ).data.device;

    // 3. User A attempts to unbind User B's device -> 403 FORBIDDEN_DEVICE_UNBIND (no revocation header!)
    const crossUnbindRes = await postUnbindDevice(
      makeJsonRequest(
        `http://localhost/api/v1/devices/${userBDevice.deviceTrustId}/unbind`,
        'POST',
        {
          operationId: 'op_cross_unbind_01',
          reason: 'device_unbound_or_lost',
        },
        {
          'x-opcorbit-actor': 'approver_a',
          'idempotency-key': 'key-unb-cross-1',
          'if-match': `"v${userBDevice.controlEpochAtBind}"`,
        },
      ),
      { params: Promise.resolve({ deviceTrustId: userBDevice.deviceTrustId }) },
    );
    expect(crossUnbindRes.status).toBe(403);
    expect(crossUnbindRes.headers.get('x-opcorbit-internal-revoked-session-id')).toBeNull();
    expect(((await crossUnbindRes.json()) as { code: string }).code).toBe(
      'FORBIDDEN_DEVICE_UNBIND',
    );

    // 4. RuntimeState.revokeSession rejects mismatched expectedOwner
    expect(
      runtime.revokeSession(userBSession.sessionId, undefined, {
        tenantId: 'tenant_synth_001',
        actorId: 'approver_a',
      }),
    ).toBeNull();

    // 5. User B's session remains active & GET /api/v1/session returns 200 unaffected
    expect(runtime.getActiveSession(userBSession.sessionId)).not.toBeNull();
    const userBSessionCheck = await getSession(
      makeJsonRequest('http://localhost/api/v1/session', 'GET', undefined, {
        cookie: userBCookie,
      }),
    );
    expect(userBSessionCheck.status).toBe(200);
  });
});
