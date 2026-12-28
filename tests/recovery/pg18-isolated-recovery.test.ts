import { describe, expect, it } from 'vitest';
import { IsolatedRecoveryVerificationSchema } from '@contracts/index';
import {
  resolveRecoveryTestDatabaseUrl,
  runIsolatedPgRecoveryRehearsal,
} from '../../app/api/v1/recovery/rehearsal-engine';
import {
  GET as getRecoveryRehearsal,
  POST as postRecoveryRehearsal,
} from '../../app/api/v1/recovery/rehearsal/route';
import { SESSION_COOKIE_NAME, getRuntimeState } from '@/http';
import { signSessionCookieValue } from '@/http/auth-context';
import { SYNTHETIC_ACTOR_IDS } from '@fixtures/v1/opportunities';

const TEST_DB_URL = resolveRecoveryTestDatabaseUrl();
const hasLivePg = Boolean(TEST_DB_URL);

describe.skipIf(!hasLivePg)('W2-S7 Role H: Live Isolated PG 18 Recovery & Out-of-Snapshot recoveryId Fencing (US-048, US-106, #07, L196)', () => {
  it('confirms opcorbit_harness_test connection is configured on this host', () => {
    expect(TEST_DB_URL).toBeTruthy();
    expect(TEST_DB_URL).toContain('opcorbit_harness_test');
  });

  it('captures live PG 18 logical snapshot, restores into isolated schema with fresh out-of-snapshot recoveryId, rejects stale leases on SAME fence=N, enforces L196 permanent exclusions, and proves Mac & iPhone projection consistency', async () => {
    const result = await runIsolatedPgRecoveryRehearsal({
      connectionString: TEST_DB_URL!,
      leaseFenceN: 9,
    });

    // 1. Contract & PG 18 live proof
    expect(
      IsolatedRecoveryVerificationSchema.safeParse(result.verification).success,
    ).toBe(true);
    expect(result.backendMode).toBe('live_pg18');
    expect(result.pgServerVersion).toMatch(/^18\./);
    expect(result.verification.restoredDatabaseName).toBe(
      'opcorbit_harness_test',
    );
    expect(result.verification.productionDatabaseUntouched).toBe(true);
    expect(result.activeRecoveryId).not.toBe(result.snapshotRecoveryId);
    expect(result.recoveryDurationMs).toBeGreaterThan(0);

    // 2. (#07 / US-048 / US-106) Stale pre-snapshot lease with SAME fence=9 CANNOT resurrect or write back
    expect(result.staleLeaseRejections).toHaveLength(3);
    for (const rej of result.staleLeaseRejections) {
      expect(rej.rejected).toBe(true);
      expect(rej.code).toBe('STALE_RECOVERY_EPOCH_REJECTED');
      expect(rej.presentedFence).toBe(9);
    }
    expect(result.snapshotDiffSummary.staleMutationsCommitted).toBe(0);

    // Branch A completed preserved, Branch B stays pending_remote_unknown, Branch C stays queued
    expect(result.macProjection.branchStates).toEqual([
      {
        nodeId: 'wn_rec_branch_a',
        nodeKey: 'branch_a',
        status: 'completed',
        executionId: 'exec_branch_a_001',
      },
      {
        nodeId: 'wn_rec_branch_b',
        nodeKey: 'branch_b',
        status: 'pending_remote_unknown',
        executionId: 'exec_branch_b_002',
      },
      {
        nodeId: 'wn_rec_branch_c',
        nodeKey: 'branch_c',
        status: 'queued',
        executionId: null,
      },
    ]);

    // 3. (L196 / C02) pending, pending_remote_unknown, and manual_closed operationIds are PERMANENTLY excluded
    const pendingDecision = result.l196Decisions.find(
      (d) => d.reservationStatus === 'reserved',
    )!;
    const unknownDecision = result.l196Decisions.find(
      (d) => d.reservationStatus === 'pending_remote_unknown',
    )!;
    const manualClosedDecision = result.l196Decisions.find(
      (d) => d.reservationStatus === 'manual_closed',
    )!;
    const cleanBranchCDecision = result.l196Decisions.find(
      (d) => d.reservationStatus === 'clean_queued',
    )!;

    expect(pendingDecision.reissueAllowed).toBe(false);
    expect(pendingDecision.code).toBe('L196_OPERATION_EXCLUDED_FROM_REISSUE');
    expect(unknownDecision.reissueAllowed).toBe(false);
    expect(unknownDecision.code).toBe('L196_OPERATION_EXCLUDED_FROM_REISSUE');
    expect(manualClosedDecision.reissueAllowed).toBe(false);
    expect(manualClosedDecision.code).toBe(
      'L196_OPERATION_EXCLUDED_FROM_REISSUE',
    );
    expect(cleanBranchCDecision.reissueAllowed).toBe(true);
    expect(cleanBranchCDecision.code).toBe('L196_ELIGIBLE_CLEAN_OPERATION');
    expect(result.manualClosedAutoReleaseStillForbidden).toBe(true);
    expect(result.verification.excludedPendingOrUnknownOpsCount).toBe(2);
    expect(result.verification.excludedManualClosedOpsCount).toBe(1);

    // 4. (US-106) Branch B late receipt adopted at most once, duplicate rejected, re-dispatch blocked
    expect(result.lateReceiptAdoption.firstDeliveryAdopted).toBe(true);
    expect(result.lateReceiptAdoption.duplicateDeliveryRejected).toBe(true);
    expect(result.lateReceiptAdoption.duplicateRejectionCode).toBe(
      'RECEIPT_ALREADY_ADOPTED',
    );
    expect(result.lateReceiptAdoption.redispatchAttemptBlocked).toBe(true);

    // 5. (US-048) Corrupted artifact blocked; Project Alpha reopened while Project Beta (missing revocation proof) frozen; Mac & iPhone projections match byte-for-byte
    expect(result.snapshotDiffSummary.corruptedArtifactsBlocked).toBe(1);
    expect(result.snapshotDiffSummary.reopenedProjectsCount).toBe(1);
    expect(result.snapshotDiffSummary.frozenProjectsCount).toBe(1);
    expect(result.macProjection.reopenedProjectIds).toEqual([
      'proj_synth_pilot_a',
    ]);
    expect(result.macProjection.frozenProjectIds).toEqual([
      'proj_synth_pilot_b',
    ]);
    expect(result.macProjection.blockedArtifactIds).toEqual([
      'art_rec_corrupt_002',
    ]);
    expect(result.dualDeviceProjectionConsistent).toBe(true);
    expect(result.macProjection.canonicalProjectionSha256).toBe(
      result.iphoneProjection.canonicalProjectionSha256,
    );
  });

  it('serves POST & GET /api/v1/recovery/rehearsal with role enforcement and live PG 18 verification payload', async () => {
    const runtime = getRuntimeState();
    const approverSession = runtime.createSession({
      actorId: SYNTHETIC_ACTOR_IDS.APPROVER_A,
      deviceId: 'dev_mac_recovery_01',
      deviceType: 'mac_web',
    });
    expect(approverSession).not.toBeNull();

    const reviewerSession = runtime.createSession({
      actorId: SYNTHETIC_ACTOR_IDS.REVIEWER_B,
      deviceId: 'dev_mac_recovery_02',
      deviceType: 'mac_web',
    });
    expect(reviewerSession).not.toBeNull();

    const reviewerCookie = signSessionCookieValue(
      reviewerSession!.sessionId,
      runtime.getAuthSecret(),
    );
    const approverCookie = signSessionCookieValue(
      approverSession!.sessionId,
      runtime.getAuthSecret(),
    );

    // Non-owner/non-approver gets 403
    const forbiddenRes = await postRecoveryRehearsal(
      new Request('http://127.0.0.1:3000/api/v1/recovery/rehearsal', {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${reviewerCookie}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ leaseFenceN: 12 }),
      }),
    );
    expect(forbiddenRes.status).toBe(403);

    // Authorized approver triggers live PG 18 rehearsal
    const postRes = await postRecoveryRehearsal(
      new Request('http://127.0.0.1:3000/api/v1/recovery/rehearsal', {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${approverCookie}`,
          'content-type': 'application/json',
          'idempotency-key': 'idem-recovery-rehearsal-1',
        },
        body: JSON.stringify({ leaseFenceN: 12 }),
      }),
    );
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      data: {
        backendMode: string;
        snapshotLeaseFenceN: number;
        dualDeviceProjectionConsistent: boolean;
      };
    };
    expect(postJson.ok).toBe(true);
    expect(postJson.data.backendMode).toBe('live_pg18');
    expect(postJson.data.snapshotLeaseFenceN).toBe(12);
    expect(postJson.data.dualDeviceProjectionConsistent).toBe(true);

    // GET returns the recorded latest rehearsal
    const getRes = await getRecoveryRehearsal(
      new Request('http://127.0.0.1:3000/api/v1/recovery/rehearsal', {
        method: 'GET',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${approverCookie}`,
        },
      }),
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      data: {
        testDatabaseConfigured: boolean;
        latestRehearsal: { snapshotLeaseFenceN: number } | null;
      };
    };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.testDatabaseConfigured).toBe(true);
    expect(getJson.data.latestRehearsal?.snapshotLeaseFenceN).toBe(12);
  });
});
