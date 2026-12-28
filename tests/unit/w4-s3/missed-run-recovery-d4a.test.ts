import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DstSafeMissedRunCheckpointSchema } from '@contracts/specialized-w4';
import {
  HOST_OFFLINE_UNAVAILABLE,
  evaluateHostContinuity,
} from '@/dispatch/host-continuity-d1a';
import {
  MissedRunRecoveryEngine,
  MissedRunRecoveryError,
  resolveDstSafeLocalWallClock,
} from '@/dispatch/missed-run-recovery-d4a';

const TENANT_A = 'tenant_synth_001';
const NOW = '2026-12-28T01:30:00.000Z';
const SHA_ART =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('W4-S3 D4a (US-160): DST-Safe & Deduplicated Missed-Run Recovery (RC3 Strict)', () => {
  let engine: MissedRunRecoveryEngine;

  beforeEach(() => {
    engine = new MissedRunRecoveryEngine();
  });

  it('Spring-forward DST gap: leaves slot empty in UTC (NEVER silently shifts to another hour) and executes 0 times', async () => {
    // 2026-03-08T02:30:00 does NOT exist in America/Los_Angeles (clocks jump 02:00 -> 03:00)
    const resolved = resolveDstSafeLocalWallClock(
      '2026-03-08T02:30:00',
      'America/Los_Angeles',
    );
    expect(resolved.dstTransitionKind).toBe('spring_forward_gap');
    expect(resolved.utcExecutionTimestamp).toBeNull();
    expect(resolved.candidateUtcTimestamps).toEqual([]);
    expect(resolved.gapSkipped).toBe(true);
    expect(resolved.shiftedSilently).toBe(false);

    // Also verify Europe/London spring-forward gap (2026-03-29T01:30:00)
    const londonGap = resolveDstSafeLocalWallClock(
      '2026-03-29T01:30:00',
      'Europe/London',
    );
    expect(londonGap.dstTransitionKind).toBe('spring_forward_gap');
    expect(londonGap.utcExecutionTimestamp).toBeNull();

    const executeSpy = vi.fn();
    const res = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_brief',
        originalRunId: 'run_spring_gap_01',
        timezone: 'America/Los_Angeles',
        scheduledLocalWallClock: '2026-03-08T02:30:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_mac_01',
        triggerDeviceKind: 'desktop_tauri',
        reauthorization: {
          actorId: 'approver_a',
          authorizedAt: NOW,
        },
        nowIso: NOW,
      },
      { executeRecoveryRun: executeSpy },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(res.actionOutcome).toBe('skipped_dst_gap_empty_utc');
    expect(res.checkpoint.dstTransitionKind).toBe('spring_forward_gap');
    expect(res.checkpoint.utcExecutionTimestamp).toBeNull();
    expect(res.checkpoint.executionCount).toBe(0);
    expect(res.checkpoint.recoveryOutcome).toBe('skipped_dst_gap_empty_utc');
    expect(res.dispatchedNewRun).toBe(false);
    expect(res.inferenceCallsMade).toBe(0);
    expect(
      DstSafeMissedRunCheckpointSchema.safeParse(res.checkpoint).success,
    ).toBe(true);
  });

  it('Fall-back DST repeated hour: executes strictly ONCE (firstOccurrenceOnly: true) and dedups repeated hour trigger', async () => {
    // 2026-11-01T01:30:00 occurs TWICE in America/Los_Angeles:
    // 1st occurrence: 2026-11-01T08:30:00.000Z (PDT, UTC-7)
    // 2nd occurrence: 2026-11-01T09:30:00.000Z (PST, UTC-8)
    const resolved = resolveDstSafeLocalWallClock(
      '2026-11-01T01:30:00',
      'America/Los_Angeles',
    );
    expect(resolved.dstTransitionKind).toBe('fall_back_repeat');
    expect(resolved.firstOccurrenceOnly).toBe(true);
    expect(resolved.candidateUtcTimestamps).toEqual([
      '2026-11-01T08:30:00.000Z',
      '2026-11-01T09:30:00.000Z',
    ]);
    expect(resolved.utcExecutionTimestamp).toBe('2026-11-01T08:30:00.000Z');

    const executeSpy = vi.fn(async () => ({
      runId: 'run_fall_exec_01',
      artifact: {
        artifactId: 'art_fall_01',
        artifactDigestSha256: SHA_ART,
        generatedAt: NOW,
      },
      inferenceCallsMade: 1,
    }));

    // Occurrence 1 executes once at earliest UTC instant
    const first = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_nightly_audit',
        originalRunId: 'run_fall_occ1',
        timezone: 'America/Los_Angeles',
        scheduledLocalWallClock: '2026-11-01T01:30:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_mac_01',
        triggerDeviceKind: 'desktop_tauri',
        fallBackOccurrenceIndex: 1,
        reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
        nowIso: NOW,
      },
      { executeRecoveryRun: executeSpy },
    );

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        utcExecutionTimestamp: '2026-11-01T08:30:00.000Z',
      }),
    );
    expect(first.firstOccurrenceOnly).toBe(true);
    expect(first.executedByThisCall).toBe(true);
    expect(first.checkpoint.executionCount).toBe(1);
    expect(first.checkpoint.dstTransitionKind).toBe('fall_back_repeat');
    expect(first.checkpoint.recoveryOutcome).toBe('deduped_fall_back_once');

    // Occurrence 2 (repeated wall-clock hour, even with a distinct run ID for the same slot!) -> ZERO extra runs
    const second = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_nightly_audit',
        originalRunId: 'run_fall_occ2',
        timezone: 'America/Los_Angeles',
        scheduledLocalWallClock: '2026-11-01T01:30:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_iphone_01',
        triggerDeviceKind: 'mobile_ios',
        fallBackOccurrenceIndex: 2,
        reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
        nowIso: NOW,
      },
      { executeRecoveryRun: executeSpy },
    );

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(second.executedByThisCall).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.dispatchedNewRun).toBe(false);
    expect(second.inferenceCallsMade).toBe(0);
    expect(second.actionOutcome).toBe('deduped_fall_back_once');
    expect(second.checkpoint.executionCount).toBe(1);
    expect(second.artifact?.artifactId).toBe('art_fall_01');
  });

  it('Timezone change: updates future timezone policy and NEVER re-opens already-closed historical batches', async () => {
    engine.recordClosedHistoricalBatch({
      tenantId: TENANT_A,
      jobId: 'job_daily_summary',
      batchKey: 'batch_2026_12_26',
      originalRunId: 'run_hist_20261226',
      closedUnderTimezone: 'America/Los_Angeles',
      scheduledLocalWallClock: '2026-12-26T09:00:00',
      closedAt: '2026-12-26T17:01:00.000Z',
      finalStatus: 'closed_executed',
    });

    engine.recordClosedHistoricalBatch({
      tenantId: TENANT_A,
      jobId: 'job_daily_summary',
      batchKey: 'batch_2026_12_27',
      originalRunId: 'run_hist_20261227',
      closedUnderTimezone: 'America/Los_Angeles',
      scheduledLocalWallClock: '2026-12-27T09:00:00',
      closedAt: '2026-12-27T17:01:00.000Z',
      finalStatus: 'closed_skipped',
    });

    const tzChange = engine.changeJobTimezone({
      tenantId: TENANT_A,
      jobId: 'job_daily_summary',
      newTimezone: 'Asia/Shanghai',
      actorId: 'approver_a',
      effectiveFromUtc: NOW,
    });

    expect(tzChange.policy.activeTimezone).toBe('Asia/Shanghai');
    expect(tzChange.preservedClosedBatchCount).toBe(2);
    expect(tzChange.preservedClosedBatchKeys).toEqual([
      'batch_2026_12_26',
      'batch_2026_12_27',
    ]);
    expect(tzChange.reopenedBatchIds).toEqual([]);
    expect(tzChange.reopenedCount).toBe(0);

    // Attempt to trigger missed-run recovery on an already-closed historical batch under new timezone -> MUST refuse
    const executeSpy = vi.fn();
    const attempt = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_daily_summary',
        originalRunId: 'run_hist_20261226',
        batchKey: 'batch_2026_12_26',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-26T09:00:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_mac_01',
        triggerDeviceKind: 'mac_web',
        reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
        nowIso: NOW,
      },
      { executeRecoveryRun: executeSpy },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(attempt.actionOutcome).toBe('historical_batch_closed_no_reopen');
    expect(attempt.reopenedHistoricalBatch).toBe(false);
    expect(attempt.dispatchedNewRun).toBe(false);
    expect(attempt.inferenceCallsMade).toBe(0);
    expect(attempt.executedByThisCall).toBe(false);
  });

  it('Dual-device concurrent recovery race (Mac + iPhone simultaneously): guarantees AT MOST ONCE execution', async () => {
    let executorInvocationCount = 0;
    const executeRecoveryRun = vi.fn(async (params: { triggerDeviceId: string }) => {
      executorInvocationCount += 1;
      // Simulate real async network/model latency so both callers overlap in flight
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        runId: `run_recovered_by_${params.triggerDeviceId}`,
        artifact: {
          artifactId: 'art_race_winner_01',
          artifactDigestSha256: SHA_ART,
          generatedAt: NOW,
        },
        inferenceCallsMade: 1,
      };
    });

    const basePayload = {
      tenantId: TENANT_A,
      jobId: 'job_morning_check',
      originalRunId: 'run_race_001',
      timezone: 'Asia/Shanghai',
      scheduledLocalWallClock: '2026-12-28T08:30:00',
      priorStatus: 'confirmed_missed' as const,
      decision: 'reauthorize_run_once' as const,
      reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
      nowIso: NOW,
    };

    // Mac and iPhone fire simultaneously!
    const [macResult, iphoneResult] = await Promise.all([
      engine.recoverMissedRun(
        {
          ...basePayload,
          triggerDeviceId: 'dev_mac_01',
          triggerDeviceKind: 'desktop_tauri',
        },
        { executeRecoveryRun },
      ),
      engine.recoverMissedRun(
        {
          ...basePayload,
          triggerDeviceId: 'dev_iphone_01',
          triggerDeviceKind: 'mobile_ios',
        },
        { executeRecoveryRun },
      ),
    ]);

    expect(executorInvocationCount).toBe(1);
    expect(executeRecoveryRun).toHaveBeenCalledTimes(1);

    const winners = [macResult, iphoneResult].filter((r) => r.executedByThisCall);
    const losers = [macResult, iphoneResult].filter((r) => !r.executedByThisCall);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    expect(winners[0]!.dispatchedNewRun).toBe(true);
    expect(winners[0]!.inferenceCallsMade).toBe(1);
    expect(winners[0]!.checkpoint.executionCount).toBe(1);
    expect(winners[0]!.checkpoint.singleRunOnly).toBe(true);

    expect(losers[0]!.deduplicated).toBe(true);
    expect(losers[0]!.dispatchedNewRun).toBe(false);
    expect(losers[0]!.inferenceCallsMade).toBe(0);
    expect(losers[0]!.winnerDeviceId).toBe(winners[0]!.winnerDeviceId);
    expect(losers[0]!.checkpoint.executionCount).toBe(1);
    expect(losers[0]!.artifact?.artifactId).toBe('art_race_winner_01');
  });

  it('Unknown prior status: ONLY queries original run ID (ZERO new dispatch), and handles already-generated discovery with ZERO inference', async () => {
    const executeSpy = vi.fn();
    const queryPendingSpy = vi.fn(async () => ({
      originalRunId: 'run_unknown_01',
      observedStatus: 'pending' as const,
      checkedAt: NOW,
    }));

    const pendingRes = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_unknown_01',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'unknown',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_iphone_01',
        triggerDeviceKind: 'mobile_ios',
        reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
        nowIso: NOW,
      },
      {
        executeRecoveryRun: executeSpy,
        queryOriginalRun: queryPendingSpy,
      },
    );

    expect(queryPendingSpy).toHaveBeenCalledTimes(1);
    expect(queryPendingSpy).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      jobId: 'job_morning_check',
      originalRunId: 'run_unknown_01',
    });
    expect(executeSpy).not.toHaveBeenCalled();
    expect(pendingRes.dispatchedNewRun).toBe(false);
    expect(pendingRes.inferenceCallsMade).toBe(0);
    expect(pendingRes.queriedOriginalRunId).toBe('run_unknown_01');
    expect(pendingRes.checkpoint.unknownStateCheckMode).toBe(
      'original_run_id_only',
    );
    expect(pendingRes.checkpoint.executionCount).toBe(0);
    expect(pendingRes.checkpoint.recoveryOutcome).toBe(
      'checked_original_id_pending',
    );

    // If querying original run ID discovers it already generated an artifact -> return original artifact with ZERO inference
    const queryFoundArtifactSpy = vi.fn(async () => ({
      originalRunId: 'run_unknown_02',
      observedStatus: 'already_generated' as const,
      artifact: {
        artifactId: 'art_orig_found_02',
        artifactDigestSha256: SHA_ART,
        generatedAt: '2026-12-28T00:31:00.000Z',
        summary: 'Original morning brief already completed',
      },
      checkedAt: NOW,
    }));

    const foundRes = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_unknown_02',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'unknown',
        decision: 'query_only',
        triggerDeviceId: 'dev_iphone_01',
        triggerDeviceKind: 'mobile_ios',
        nowIso: NOW,
      },
      {
        executeRecoveryRun: executeSpy,
        queryOriginalRun: queryFoundArtifactSpy,
      },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(foundRes.actionOutcome).toBe(
      'returned_original_artifact_zero_inference',
    );
    expect(foundRes.returnedOriginalArtifact).toBe(true);
    expect(foundRes.inferenceCallsMade).toBe(0);
    expect(foundRes.dispatchedNewRun).toBe(false);
    expect(foundRes.artifact?.artifactId).toBe('art_orig_found_02');
  });

  it('Already-generated prior status: returns original artifact with ZERO new inference calls and independently deduplicates notification redelivery', async () => {
    const executeSpy = vi.fn();
    const notifySpy = vi.fn(async () => {});

    const existingArtifact = {
      artifactId: 'art_existing_brief_99',
      artifactDigestSha256: SHA_ART,
      generatedAt: '2026-12-28T00:30:05.000Z',
      summary: 'Already generated deliverable',
    };

    const first = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_done_99',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'already_generated',
        decision: 'retrieve_existing',
        triggerDeviceId: 'dev_iphone_01',
        triggerDeviceKind: 'iphone_safari',
        existingArtifact,
        redeliverNotification: true,
        notificationDedupKey: 'notif_brief_99_v1',
        nowIso: NOW,
      },
      {
        executeRecoveryRun: executeSpy,
        deliverNotification: notifySpy,
      },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(first.actionOutcome).toBe(
      'returned_original_artifact_zero_inference',
    );
    expect(first.returnedOriginalArtifact).toBe(true);
    expect(first.inferenceCallsMade).toBe(0);
    expect(first.dispatchedNewRun).toBe(false);
    expect(first.artifact?.artifactId).toBe('art_existing_brief_99');
    expect(first.notificationRedelivered).toBe(true);
    expect(first.notificationDeduplicated).toBe(false);

    // Repeat notification redelivery with same dedup key -> notification deduplicated, still ZERO inference
    const second = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_done_99',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'already_generated',
        decision: 'retrieve_existing',
        triggerDeviceId: 'dev_mac_01',
        triggerDeviceKind: 'mac_web',
        existingArtifact,
        redeliverNotification: true,
        notificationDedupKey: 'notif_brief_99_v1',
        nowIso: NOW,
      },
      {
        executeRecoveryRun: executeSpy,
        deliverNotification: notifySpy,
      },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(second.inferenceCallsMade).toBe(0);
    expect(second.notificationRedelivered).toBe(false);
    expect(second.notificationDeduplicated).toBe(true);
  });

  it('respects D1a offline host continuity dependency and requires explicit reauthorization for confirmed missed runs', async () => {
    const offlineHost = evaluateHostContinuity({
      continuityId: 'hcont_off_dep',
      tenantId: TENANT_A,
      topology: 'laptop_sleep_wake',
      primaryHostId: 'local-workstation',
      primaryHostOnline: false,
      failoverHostId: null,
      serviceWindow: {
        timezone: 'Asia/Shanghai',
        opensAtLocal: '08:00',
        closesAtLocal: '22:00',
        mode: 'best_effort_laptop',
        isWithinWindow: false,
        lastHeartbeatAt: null,
        nextExpectedWakeAt: null,
      },
      deviceConnection: {
        macWindowState: 'asleep',
        daemonAlive: false,
        mobileRemoteConnected: true,
      },
      executors: [
        {
          executorId: 'exec_laptop',
          branchKind: 'byos_agy',
          hostId: 'local-workstation',
          status: 'sleeping',
          lastHeartbeatAt: null,
        },
      ],
      checkedAt: NOW,
    });

    const executeSpy = vi.fn();
    const blocked = await engine.recoverMissedRun(
      {
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_offline_dep_01',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_iphone_01',
        triggerDeviceKind: 'mobile_ios',
        reauthorization: { actorId: 'approver_a', authorizedAt: NOW },
        nowIso: NOW,
      },
      {
        executeRecoveryRun: executeSpy,
        hostContinuity: offlineHost,
      },
    );

    expect(executeSpy).not.toHaveBeenCalled();
    expect(blocked.actionOutcome).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(blocked.errorCode).toBe(HOST_OFFLINE_UNAVAILABLE);
    expect(blocked.checkpoint.executionCount).toBe(0);

    // Missing reauthorization MUST throw REAUTHORIZATION_REQUIRED
    await expect(
      engine.recoverMissedRun({
        tenantId: TENANT_A,
        jobId: 'job_morning_check',
        originalRunId: 'run_no_reauth_01',
        timezone: 'Asia/Shanghai',
        scheduledLocalWallClock: '2026-12-28T08:30:00',
        priorStatus: 'confirmed_missed',
        decision: 'reauthorize_run_once',
        triggerDeviceId: 'dev_mac_01',
        triggerDeviceKind: 'desktop_tauri',
        nowIso: NOW,
      }),
    ).rejects.toThrowError(MissedRunRecoveryError);
  });
});
