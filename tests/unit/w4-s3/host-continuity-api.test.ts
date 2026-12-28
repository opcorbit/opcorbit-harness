import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOST_OFFLINE_UNAVAILABLE,
  getHostContinuityRegistry,
  resetHostContinuityRegistry,
} from '@/dispatch/host-continuity-d1a';
import { resetMissedRunRecoveryEngine } from '@/dispatch/missed-run-recovery-d4a';
import { resetRuntimeState } from '@/http';
import { UNIFORM_NOT_FOUND_BODY } from '@/http/errors';
import { getSyntheticActorTestPasscode } from '@/http/runtime-state';
import { POST as postSession } from '../../../app/api/v1/session/route';
import {
  GET as getHostContinuityList,
  POST as postHostContinuity,
} from '../../../app/api/v1/host-continuity/route';
import {
  GET as getHostContinuityById,
  PATCH as patchHostContinuityById,
} from '../../../app/api/v1/host-continuity/[continuityId]/route';
import {
  GET as getMissedRuns,
  POST as postMissedRuns,
} from '../../../app/api/v1/host-continuity/missed-runs/route';

const NOW = '2026-12-28T01:30:00.000Z';
const SHA_ART =
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeReq(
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
    makeReq('/api/v1/session', {
      method: 'POST',
      body: { actorId, passcode: getSyntheticActorTestPasscode(actorId) },
    }),
  );
  expect(res.status).toBe(201);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('W4-S3 Authenticated /api/v1/host-continuity/** (P0-1 Auth + If-Match + Idempotency-Key)', () => {
  beforeEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
    resetRuntimeState();
    resetHostContinuityRegistry();
    resetMissedRunRecoveryEngine();
  });

  afterEach(() => {
    delete process.env.OPCORBIT_ALLOW_TEST_ACTOR_HEADER;
  });

  it('enforces P0-1 signed cookie auth and rejects spoofed x-opcorbit-actor header with 401 UNAUTHENTICATED_CLEAR_SCREEN', async () => {
    const unauthGet = await getHostContinuityList(
      makeReq('/api/v1/host-continuity'),
    );
    expect(unauthGet.status).toBe(401);
    const unauthJson = await unauthGet.json();
    expect(unauthJson.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
    expect(unauthJson.clearClientCache).toBe(true);

    // Spoofed x-opcorbit-actor header without test opt-in MUST be rejected
    const spoofed = await getMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs', {
        headers: { 'x-opcorbit-actor': 'approver_a' },
      }),
    );
    expect(spoofed.status).toBe(401);
    expect((await spoofed.json()).clearClientCache).toBe(true);
  });

  it('enforces mandatory Idempotency-Key (400/replay/409) and If-Match (412 missing/mismatch), plus honest offline 503, cross-tenant uniform 404 & wake transition', async () => {
    const cookieA = await loginCookie('approver_a');

    // Seed an isolated record belonging to tenant_synth_002 to test strict cross-tenant Uniform 404
    getHostContinuityRegistry().registerOrEvaluate(
      {
        continuityId: 'hcont_tenant_b_secret',
        tenantId: 'tenant_synth_002',
        topology: 'always_on_host_48g',
        primaryHostId: 'macos-host-tenant-b',
        primaryHostOnline: true,
        serviceWindow: {
          timezone: 'Asia/Shanghai',
          opensAtLocal: '00:00',
          closesAtLocal: '23:59',
          mode: '24x7_always_on',
          isWithinWindow: true,
          lastHeartbeatAt: NOW,
          nextExpectedWakeAt: null,
        },
        deviceConnection: {
          macWindowState: 'closed',
          daemonAlive: true,
          mobileRemoteConnected: true,
        },
        executors: [
          {
            executorId: 'exec_tenant_b',
            branchKind: 'byok',
            hostId: 'macos-host-tenant-b',
            status: 'online',
            lastHeartbeatAt: NOW,
          },
        ],
        checkedAt: NOW,
      },
      0,
    );

    const sleepPayload = {
      continuityId: 'hcont_http_laptop_01',
      topology: 'laptop_sleep_wake' as const,
      primaryHostId: 'local-workstation',
      primaryHostOnline: false,
      failoverHostId: null,
      serviceWindow: {
        timezone: 'Asia/Shanghai',
        opensAtLocal: '08:00',
        closesAtLocal: '23:00',
        mode: 'best_effort_laptop' as const,
        isWithinWindow: false,
        lastHeartbeatAt: '2026-12-28T00:00:00.000Z',
        nextExpectedWakeAt: '2026-12-28T08:00:00.000Z',
      },
      deviceConnection: {
        macWindowState: 'asleep' as const,
        daemonAlive: false,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_laptop_agy',
          branchKind: 'byos_agy' as const,
          hostId: 'local-workstation',
          status: 'sleeping' as const,
          lastHeartbeatAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      checkedAt: NOW,
    };

    // 1. Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const noIdem = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'If-Match': '"v0"' },
        body: sleepPayload,
      }),
    );
    expect(noIdem.status).toBe(400);
    expect((await noIdem.json()).code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // 2. Missing If-Match -> 412 PRECONDITION_REQUIRED
    const noIfMatch = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_01' },
        body: sleepPayload,
      }),
    );
    expect(noIfMatch.status).toBe(412);
    expect((await noIfMatch.json()).code).toBe('PRECONDITION_REQUIRED');

    // 3. Stale If-Match -> 412 PRECONDITION_VERSION_MISMATCH
    const badIfMatch = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_02', 'If-Match': '"v99"' },
        body: sleepPayload,
      }),
    );
    expect(badIfMatch.status).toBe(412);
    expect((await badIfMatch.json()).code).toBe(
      'PRECONDITION_VERSION_MISMATCH',
    );

    // 4. Valid POST creates honest offline record (HOST_OFFLINE_UNAVAILABLE, NEVER fake succeeded)
    const created = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_03', 'If-Match': '"v0"' },
        body: sleepPayload,
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"v1"');
    const createdJson = await created.json();
    expect(createdJson.data.status).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(createdJson.data.errorCode).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(createdJson.data.succeeded).toBe(false);
    expect(createdJson.data.honestOffline).toBe(true);

    // 5. Idempotency replay with identical params -> X-Idempotency-Replayed: true
    const replayed = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_03', 'If-Match': '"v0"' },
        body: sleepPayload,
      }),
    );
    expect(replayed.status).toBe(201);
    expect(replayed.headers.get('x-idempotency-replayed')).toBe('true');

    // 6. Idempotency conflict with altered params -> 409 CONFLICT_PARAMS_OR_INVALIDATED
    const conflict = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_03', 'If-Match': '"v1"' },
        body: { ...sleepPayload, primaryHostOnline: true },
      }),
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe('CONFLICT_PARAMS_OR_INVALIDATED');

    // 7. Cross-tenant GET returns byte-identical Uniform 404 (G05) and list never leaks tenant B
    const crossTenantGet = await getHostContinuityById(
      makeReq('/api/v1/host-continuity/hcont_tenant_b_secret', {
        cookie: cookieA,
      }),
      { params: Promise.resolve({ continuityId: 'hcont_tenant_b_secret' }) },
    );
    const nonexistentGet = await getHostContinuityById(
      makeReq('/api/v1/host-continuity/hcont_does_not_exist', {
        cookie: cookieA,
      }),
      { params: Promise.resolve({ continuityId: 'hcont_does_not_exist' }) },
    );
    expect(crossTenantGet.status).toBe(404);
    expect(nonexistentGet.status).toBe(404);
    const crossBody = await crossTenantGet.text();
    const nonexistBody = await nonexistentGet.text();
    expect(crossBody).toBe(UNIFORM_NOT_FOUND_BODY);
    expect(crossBody).toBe(nonexistBody);

    const listTenantA = await getHostContinuityList(
      makeReq('/api/v1/host-continuity', { cookie: cookieA }),
    );
    expect(listTenantA.status).toBe(200);
    const listAJson = await listTenantA.json();
    expect(
      listAJson.data.records.some(
        (r: { continuityId: string }) =>
          r.continuityId === 'hcont_tenant_b_secret',
      ),
    ).toBe(false);

    // 8. PATCH wakes laptop up with valid If-Match: "v1" -> ETag: "v2", CONTINUITY_READY
    const woke = await patchHostContinuityById(
      makeReq('/api/v1/host-continuity/hcont_http_laptop_01', {
        method: 'PATCH',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_wake_01', 'If-Match': '"v1"' },
        body: {
          primaryHostOnline: true,
          deviceConnection: {
            macWindowState: 'open',
            daemonAlive: true,
            mobileRemoteConnected: true,
          },
          executors: [
            {
              executorId: 'exec_laptop_agy',
              branchKind: 'byos_agy',
              hostId: 'local-workstation',
              status: 'online',
              lastHeartbeatAt: '2026-12-28T08:02:00.000Z',
            },
          ],
          checkedAt: '2026-12-28T08:02:00.000Z',
          reason: 'Laptop woke up',
        },
      }),
      { params: Promise.resolve({ continuityId: 'hcont_http_laptop_01' }) },
    );
    expect(woke.status).toBe(200);
    expect(woke.headers.get('etag')).toBe('"v2"');
    const wokeJson = await woke.json();
    expect(wokeJson.data.status).toBe('CONTINUITY_READY');
    expect(wokeJson.data.succeeded).toBe(true);
    expect(wokeJson.data.honestOffline).toBe(false);

    // 9. requireOnlineHost: true on an offline sole host -> HTTP 503 CHANNEL_UNAVAILABLE_NO_FALLBACK
    const strictOffline = await postHostContinuity(
      makeReq('/api/v1/host-continuity', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_hc_503', 'If-Match': '"v2"' },
        body: {
          ...sleepPayload,
          continuityId: 'hcont_http_strict_off',
          requireOnlineHost: true,
        },
      }),
    );
    expect(strictOffline.status).toBe(503);
    const strictJson = await strictOffline.json();
    expect(strictJson.code).toBe('CHANNEL_UNAVAILABLE_NO_FALLBACK');
    expect(strictJson.message).toContain(HOST_OFFLINE_UNAVAILABLE);
  });

  it('handles DST spring/fall, timezone change, unknown query-only, already-generated zero-inference & dual-device race over /api/v1/host-continuity/missed-runs', async () => {
    const cookieA = await loginCookie('approver_a');

    // 1. GET DST preview for spring-forward gap & fall-back repeat
    const gapPreview = await getMissedRuns(
      makeReq(
        '/api/v1/host-continuity/missed-runs?previewTimezone=America/Los_Angeles&previewWallClock=2026-03-08T02:30:00',
        { cookie: cookieA },
      ),
    );
    expect(gapPreview.status).toBe(200);
    const gapPreviewJson = await gapPreview.json();
    expect(gapPreviewJson.data.dstPreview.dstTransitionKind).toBe(
      'spring_forward_gap',
    );
    expect(gapPreviewJson.data.dstPreview.utcExecutionTimestamp).toBeNull();

    // 2. POST spring-forward gap recovery -> skipped_dst_gap_empty_utc, executionCount=0
    const springRes = await postMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_mr_spring', 'If-Match': '"v0"' },
        body: {
          action: 'recover',
          jobId: 'job_daily',
          originalRunId: 'run_http_spring_01',
          timezone: 'America/Los_Angeles',
          scheduledLocalWallClock: '2026-03-08T02:30:00',
          priorStatus: 'confirmed_missed',
          decision: 'reauthorize_run_once',
          triggerDeviceId: 'dev_mac_01',
          triggerDeviceKind: 'desktop_tauri',
          reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
          nowIso: NOW,
        },
      }),
    );
    expect(springRes.status).toBe(200);
    expect(springRes.headers.get('etag')).toBe('"v1"');
    const springJson = await springRes.json();
    expect(springJson.data.checkpoint.utcExecutionTimestamp).toBeNull();
    expect(springJson.data.checkpoint.executionCount).toBe(0);
    expect(springJson.data.actionOutcome).toBe('skipped_dst_gap_empty_utc');

    // 3. POST unknown prior status -> query original run ID only, ZERO dispatch
    const unknownRes = await postMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_mr_unknown', 'If-Match': '"v1"' },
        body: {
          action: 'recover',
          jobId: 'job_daily',
          originalRunId: 'run_http_unknown_01',
          timezone: 'Asia/Shanghai',
          scheduledLocalWallClock: '2026-12-28T08:30:00',
          priorStatus: 'unknown',
          decision: 'reauthorize_run_once',
          triggerDeviceId: 'dev_iphone_01',
          triggerDeviceKind: 'mobile_ios',
          nowIso: NOW,
        },
      }),
    );
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.headers.get('etag')).toBe('"v2"');
    const unknownJson = await unknownRes.json();
    expect(unknownJson.data.dispatchedNewRun).toBe(false);
    expect(unknownJson.data.inferenceCallsMade).toBe(0);
    expect(unknownJson.data.queriedOriginalRunId).toBe('run_http_unknown_01');
    expect(unknownJson.data.checkpoint.executionCount).toBe(0);

    // 4. POST already-generated -> returns original artifact with ZERO inference calls
    const alreadyRes = await postMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs', {
        method: 'POST',
        cookie: cookieA,
        headers: { 'Idempotency-Key': 'idem_mr_already', 'If-Match': '"v2"' },
        body: {
          action: 'recover',
          jobId: 'job_daily',
          originalRunId: 'run_http_already_01',
          timezone: 'Asia/Shanghai',
          scheduledLocalWallClock: '2026-12-28T08:30:00',
          priorStatus: 'already_generated',
          decision: 'retrieve_existing',
          triggerDeviceId: 'dev_iphone_01',
          triggerDeviceKind: 'iphone_safari',
          existingArtifact: {
            artifactId: 'art_http_existing_01',
            artifactDigestSha256: SHA_ART,
            generatedAt: NOW,
          },
          redeliverNotification: true,
          notificationDedupKey: 'notif_http_01',
          nowIso: NOW,
        },
      }),
    );
    expect(alreadyRes.status).toBe(200);
    expect(alreadyRes.headers.get('etag')).toBe('"v3"');
    const alreadyJson = await alreadyRes.json();
    expect(alreadyJson.data.returnedOriginalArtifact).toBe(true);
    expect(alreadyJson.data.inferenceCallsMade).toBe(0);
    expect(alreadyJson.data.dispatchedNewRun).toBe(false);
    expect(alreadyJson.data.artifact.artifactId).toBe('art_http_existing_01');

    // 5. Dual-device concurrent HTTP race (Mac & iPhone simultaneously with If-Match: "v3")
    const [macRaceRes, iphoneRaceRes] = await Promise.all([
      postMissedRuns(
        makeReq('/api/v1/host-continuity/missed-runs', {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'idem_mr_race_mac',
            'If-Match': '"v3"',
          },
          body: {
            action: 'recover',
            jobId: 'job_daily',
            originalRunId: 'run_http_race_01',
            timezone: 'America/Los_Angeles',
            scheduledLocalWallClock: '2026-11-01T01:30:00',
            priorStatus: 'confirmed_missed',
            decision: 'reauthorize_run_once',
            triggerDeviceId: 'dev_mac_01',
            triggerDeviceKind: 'desktop_tauri',
            reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
            nowIso: NOW,
          },
        }),
      ),
      postMissedRuns(
        makeReq('/api/v1/host-continuity/missed-runs', {
          method: 'POST',
          cookie: cookieA,
          headers: {
            'Idempotency-Key': 'idem_mr_race_iphone',
            'If-Match': '"v3"',
          },
          body: {
            action: 'recover',
            jobId: 'job_daily',
            originalRunId: 'run_http_race_01',
            timezone: 'America/Los_Angeles',
            scheduledLocalWallClock: '2026-11-01T01:30:00',
            priorStatus: 'confirmed_missed',
            decision: 'reauthorize_run_once',
            triggerDeviceId: 'dev_iphone_01',
            triggerDeviceKind: 'mobile_ios',
            reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
            nowIso: NOW,
          },
        }),
      ),
    ]);

    // Either both return 200 (one winner, one deduped) OR the second hits 412 version conflict:
    // in ALL cases total new dispatches MUST be <= 1 (exact 1)!
    const raceBodies = await Promise.all([
      macRaceRes.json(),
      iphoneRaceRes.json(),
    ]);
    const dispatchedCount = raceBodies.filter(
      (b) => b.ok === true && b.data?.dispatchedNewRun === true,
    ).length;
    expect(dispatchedCount).toBe(1);

    // 6. Change timezone never re-opens closed historical batches
    const listAfterRace = await getMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs?jobId=job_daily', {
        cookie: cookieA,
      }),
    );
    const currentEtag = listAfterRace.headers.get('etag')!;
    const tzChangeRes = await postMissedRuns(
      makeReq('/api/v1/host-continuity/missed-runs', {
        method: 'POST',
        cookie: cookieA,
        headers: {
          'Idempotency-Key': 'idem_mr_tz_change',
          'If-Match': currentEtag,
        },
        body: {
          action: 'change_timezone',
          jobId: 'job_daily',
          newTimezone: 'Asia/Shanghai',
          effectiveFromUtc: NOW,
        },
      }),
    );
    expect(tzChangeRes.status).toBe(200);
    const tzJson = await tzChangeRes.json();
    expect(tzJson.data.reopenedBatchIds).toEqual([]);
    expect(tzJson.data.reopenedCount).toBe(0);
    expect(tzJson.data.preservedClosedBatchCount).toBeGreaterThanOrEqual(1);
  });
});
