import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CrossPlaneViolationError,
  CutoverApprovalRequiredError,
  FencingTokenLostError,
  InMemoryLeaseStore,
  PLANE1,
  PostgresInboundDedupStore,
  PostgresLeaseStore,
  SingleActiveLeaseCoordinator,
  VirtualClock,
  createSignedCutoverReceipt,
  signCutoverApprovalReceipt,
  type CutoverApprovalReceipt,
  type PgLeaseExecutor,
  type PgTransactionClient,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_MIGRATION_PATH = path.resolve(
  __dirname,
  '../sql/001_plane1_automation_leases.sql',
);

const TEST_CUTOVER_SIGNING_KEY = 'unit-test-cutover-signing-key-placeholder';

function issueReceipt(
  jobId: string,
  nowMs = Date.parse('2026-12-28T13:00:00.000Z'),
  overrides?: { approvedBy?: string; ttlMs?: number; receiptId?: string; nonce?: string },
): CutoverApprovalReceipt {
  return createSignedCutoverReceipt(TEST_CUTOVER_SIGNING_KEY, {
    jobId,
    approvedBy: overrides?.approvedBy ?? 'maintainer-ops',
    nowMs,
    ttlMs: overrides?.ttlMs ?? 15 * 60_000,
    ...(overrides?.receiptId ? { receiptId: overrides.receiptId } : {}),
    ...(overrides?.nonce ? { nonce: overrides.nonce } : {}),
  });
}

describe('R3-03 SingleActiveLeaseCoordinator & PG18 DDL', () => {
  it('silently suppresses OOH Plane 1 execution while owned by legacy_orca and enforces signed single-use cutoverApprovalReceipt', async () => {
    const nowMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(nowMs);
    const coordinator = new SingleActiveLeaseCoordinator({
      clock,
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-morning-brief',
      displayName: 'Daily Morning Brief',
      scheduleKind: 'cron',
      cronExpression: '30 8 * * *',
      timezone: 'Asia/Shanghai',
    });

    const jobBefore = await coordinator.getJob('job-morning-brief');
    expect(jobBefore?.ownerPlane).toBe('legacy_orca');

    // Attempt execution while still owned by legacy_orca -> 100% silent reject + accounting
    let executedCount = 0;
    const skipped = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-morning-brief',
      idempotencyKey: 'plane1:cron:job-morning-brief:2026-12-28T00:30:00.000Z',
      holderId: 'daemon-node-1',
      triggerSource: 'cron',
      handler: () => {
        executedCount += 1;
      },
    });
    expect(skipped).toMatchObject({
      executed: false,
      outcome: 'skipped_legacy_owner',
      ownerPlane: 'legacy_orca',
    });
    expect(executedCount).toBe(0);

    const runsAfterSkip = await coordinator.listRuns('job-morning-brief');
    expect(runsAfterSkip).toHaveLength(1);
    expect(runsAfterSkip[0]!.status).toBe('skipped_legacy_owner');

    // Unauthorized cutover without receipt -> MUST throw and stay legacy_orca
    await expect(
      coordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-morning-brief',
        reason: 'unauthorized auto-takeover attempt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    // Mismatched jobId in signed receipt -> MUST throw and stay legacy_orca
    await expect(
      coordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-morning-brief',
        cutoverApprovalReceipt: issueReceipt('different-job', nowMs),
        reason: 'wrong job receipt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    expect((await coordinator.getJob('job-morning-brief'))?.ownerPlane).toBe(
      'legacy_orca',
    );

    // Explicit human-approved HMAC-signed cutover succeeds and advances fencing_token
    const validReceipt = issueReceipt('job-morning-brief', nowMs);
    const leaseAfterCutover = await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-morning-brief',
      cutoverApprovalReceipt: validReceipt,
      reason: 'wave3 verified single-job cutover',
    });
    expect(leaseAfterCutover.ownerPlane).toBe('ooh_plane1');
    expect(leaseAfterCutover.fencingToken).toBe(1);

    const cutoverAudits = await coordinator.listCutoverAudit('job-morning-brief');
    expect(cutoverAudits.map((a) => a.action)).toEqual([
      'job_registered',
      'cutover_denied_missing_receipt',
      'cutover_denied_invalid_receipt',
      'cutover_to_ooh_plane1',
    ]);
    // Audit log records SHA-256 digest of the approved signed receipt
    expect(cutoverAudits[3]!.receiptDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('[P1-3] default HMAC-SHA256 verifier rejects forged placeholder receipts, tampered claims, expired receipts, and single-use replay', async () => {
    const nowMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(nowMs);

    // 1. Default coordinator WITHOUT explicit custom verifier (fail-closed CSPRNG key)
    const defaultCoord = new SingleActiveLeaseCoordinator({ clock });
    await defaultCoord.registerJob({
      plane: PLANE1,
      jobId: 'job-default-hardened',
      displayName: 'Default Hardened Receipt Job',
      scheduleKind: 'webhook',
    });

    // Arbitrary forged placeholder strings (e.g. aaaaaaaa / bbbbbbbb) MUST be rejected by default
    await expect(
      defaultCoord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-default-hardened',
        cutoverApprovalReceipt: {
          receiptId: 'aaaaaaaa',
          jobId: 'job-default-hardened',
          targetPlane: 'ooh_plane1',
          approvedBy: 'attacker',
          issuedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 600_000).toISOString(),
          nonce: 'bbbbbbbbbbbbbbbb',
          signature: 'c'.repeat(64),
        },
        reason: 'forged placeholder attempt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    // Legacy forged shape `{ receiptId: 'aaaaaaaa', approvalToken: 'bbbbbbbb' }` MUST be rejected
    await expect(
      defaultCoord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-default-hardened',
        cutoverApprovalReceipt: {
          receiptId: 'aaaaaaaa',
          jobId: 'job-default-hardened',
          approvedBy: 'attacker',
          approvedAt: new Date(nowMs).toISOString(),
          approvalToken: 'bbbbbbbb',
        } as unknown as CutoverApprovalReceipt,
        reason: 'legacy placeholder forge attempt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    expect((await defaultCoord.getJob('job-default-hardened'))?.ownerPlane).toBe(
      'legacy_orca',
    );
    const deniedAudits = await defaultCoord.listCutoverAudit('job-default-hardened');
    expect(
      deniedAudits.filter((a) => a.action === 'cutover_denied_invalid_receipt'),
    ).toHaveLength(2);
    expect(deniedAudits[1]!.receiptDigest).toMatch(/^[0-9a-f]{64}$/);

    // 2. Coordinator configured with shared HMAC signing key: test tamper, expiry, and single-use replay
    const coord = new SingleActiveLeaseCoordinator({
      clock,
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });
    await coord.registerJob({
      plane: PLANE1,
      jobId: 'job-signed-receipt',
      displayName: 'Signed Receipt Job',
      scheduleKind: 'webhook',
    });

    const validReceipt = issueReceipt('job-signed-receipt', nowMs, {
      ttlMs: 60_000,
    });

    // Tampered claim (different approvedBy) invalidates HMAC -> rejected
    await expect(
      coord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-signed-receipt',
        cutoverApprovalReceipt: {
          ...validReceipt,
          approvedBy: 'tampered-actor',
        },
        reason: 'tampered claim',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    // Signed with wrong secret -> rejected
    const wrongKeyReceipt = signCutoverApprovalReceipt(
      'wrong-signing-key-placeholder-value',
      {
        receiptId: 'rcpt-wrong-key-01',
        jobId: 'job-signed-receipt',
        targetPlane: 'ooh_plane1',
        approvedBy: 'maintainer-ops',
        issuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 60_000).toISOString(),
        nonce: 'nonce-wrong-key-0001',
      },
    );
    await expect(
      coord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-signed-receipt',
        cutoverApprovalReceipt: wrongKeyReceipt,
        reason: 'wrong signing key',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    // Expired signed receipt -> rejected
    const expiredReceipt = issueReceipt('job-signed-receipt', nowMs - 120_000, {
      ttlMs: 60_000,
    });
    await expect(
      coord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-signed-receipt',
        cutoverApprovalReceipt: expiredReceipt,
        reason: 'expired receipt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    // Valid receipt succeeds once
    const cutoverLease = await coord.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-signed-receipt',
      cutoverApprovalReceipt: validReceipt,
      reason: 'authorized single-use cutover',
    });
    expect(cutoverLease.ownerPlane).toBe('ooh_plane1');

    // Roll back to legacy_orca and attempt to REPLAY the already-consumed valid receipt -> MUST fail!
    await coord.rollbackJobToLegacy({
      plane: PLANE1,
      jobId: 'job-signed-receipt',
      actor: 'maintainer-ops',
      reason: 'drill rollback',
    });
    await expect(
      coord.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-signed-receipt',
        cutoverApprovalReceipt: validReceipt,
        reason: 'single-use receipt replay attempt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    const audits = await coord.listCutoverAudit('job-signed-receipt');
    expect(
      audits.some(
        (a) =>
          a.action === 'cutover_denied_replayed_receipt' &&
          a.receiptDigest !== null &&
          /^[0-9a-f]{64}$/.test(a.receiptDigest),
      ),
    ).toBe(true);
  });

  it('20-way concurrent race on the SAME idempotency_key & lease allows strictly 1 execution and blocks 19', async () => {
    const coordinator = new SingleActiveLeaseCoordinator({
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-concurrent-slot',
      displayName: 'Concurrent Slot Race Job',
      scheduleKind: 'cron',
      cronExpression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    });

    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-concurrent-slot',
      cutoverApprovalReceipt: issueReceipt('job-concurrent-slot', Date.now()),
      reason: 'cutover for concurrency stress test',
    });

    const sharedIdempotencyKey =
      'plane1:cron:job-concurrent-slot:2026-12-28T01:00:00.000Z';
    let handlerExecutions = 0;

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        coordinator.tryAcquireAndRun({
          plane: PLANE1,
          jobId: 'job-concurrent-slot',
          idempotencyKey: sharedIdempotencyKey,
          holderId: `worker-${String(i + 1).padStart(2, '0')}`,
          triggerSource: 'cron',
          leaseTtlMs: 30_000,
          handler: async (ctx) => {
            expect(await ctx.isFencingTokenCurrent()).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 15));
            handlerExecutions += 1;
            return { winner: ctx.holderId, fencingToken: ctx.fencingToken };
          },
        }),
      ),
    );

    const succeeded = results.filter(
      (r) => r.executed && r.outcome === 'succeeded',
    );
    const blocked = results.filter(
      (r) =>
        !r.executed &&
        (r.outcome === 'rejected_duplicate' ||
          r.outcome === 'rejected_lease_conflict'),
    );

    expect(succeeded).toHaveLength(1);
    expect(blocked).toHaveLength(19);
    expect(handlerExecutions).toBe(1);

    // Late replay AFTER winner released the lease MUST still be blocked by idempotency_key
    const lateReplay = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-concurrent-slot',
      idempotencyKey: sharedIdempotencyKey,
      holderId: 'worker-late-replay',
      triggerSource: 'cron',
      handler: () => {
        handlerExecutions += 1;
      },
    });
    expect(lateReplay).toMatchObject({
      executed: false,
      outcome: 'rejected_duplicate',
      existingStatus: 'succeeded',
    });
    expect(handlerExecutions).toBe(1);
  });

  it('20-way concurrent race with DISTINCT idempotency_keys on the SAME exclusive lease allows strictly 1 active holder and blocks 19 via lease conflict', async () => {
    const coordinator = new SingleActiveLeaseCoordinator({
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-exclusive-lease',
      displayName: 'Exclusive Lease Race Job',
      scheduleKind: 'webhook',
    });

    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-exclusive-lease',
      cutoverApprovalReceipt: issueReceipt('job-exclusive-lease', Date.now()),
      reason: 'cutover for exclusive lease contention test',
    });

    let activeCount = 0;
    let maxObservedConcurrency = 0;
    let totalExecuted = 0;

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        coordinator.tryAcquireAndRun({
          plane: PLANE1,
          jobId: 'job-exclusive-lease',
          idempotencyKey: `plane1:webhook:distinct-${i + 1}`,
          holderId: `runner-${i + 1}`,
          triggerSource: 'github_webhook',
          leaseTtlMs: 30_000,
          handler: async () => {
            activeCount += 1;
            maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
            await new Promise((resolve) => setTimeout(resolve, 20));
            totalExecuted += 1;
            activeCount -= 1;
          },
        }),
      ),
    );

    const succeeded = results.filter((r) => r.executed && r.outcome === 'succeeded');
    const leaseConflicts = results.filter(
      (r) => !r.executed && r.outcome === 'rejected_lease_conflict',
    );

    expect(succeeded).toHaveLength(1);
    expect(leaseConflicts).toHaveLength(19);
    expect(maxObservedConcurrency).toBe(1);
    expect(totalExecuted).toBe(1);
  });

  it('[P0-2] auto-renews lease heartbeat when handler exceeds TTL=1000ms (maxConcurrent===1), blocks parallel takeover while alive, and aborts side-effect commits when fencing token is lost', async () => {
    // Part A: Real-clock TTL=1000ms while handler runs 1450ms across TTL boundary
    const coordinator = new SingleActiveLeaseCoordinator({
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });
    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-long-handler',
      displayName: 'Long Running Handler Job',
      scheduleKind: 'webhook',
    });
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-long-handler',
      cutoverApprovalReceipt: issueReceipt('job-long-handler', Date.now()),
      reason: 'cutover for P0-2 auto-renew test',
    });

    let activeCount = 0;
    let maxConcurrent = 0;
    let committedEffects = 0;
    let observedRenewals = 0;

    const longRunPromise = coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:long-run-1',
      holderId: 'worker-primary',
      triggerSource: 'github_webhook',
      leaseTtlMs: 1_000,
      handler: async (ctx) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1_450));
          observedRenewals = ctx.getRenewalCount();
          await ctx.commitSideEffect(() => {
            committedEffects += 1;
          });
          return 'long-run-done';
        } finally {
          activeCount -= 1;
        }
      },
    });

    // Launch rival attempts BEFORE and AFTER the original 1000ms TTL window
    await new Promise((resolve) => setTimeout(resolve, 400));
    const rivalDuringFirstTtl = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:rival-1',
      holderId: 'worker-rival-1',
      triggerSource: 'github_webhook',
      leaseTtlMs: 1_000,
      handler: () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        activeCount -= 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 750)); // t ~ 1150ms > original 1000ms TTL!
    const rivalPastOriginalTtl = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:rival-2',
      holderId: 'worker-rival-2',
      triggerSource: 'github_webhook',
      leaseTtlMs: 1_000,
      handler: () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        activeCount -= 1;
      },
    });

    const longRunResult = await longRunPromise;
    expect(longRunResult).toMatchObject({
      executed: true,
      outcome: 'succeeded',
      result: 'long-run-done',
    });
    expect(observedRenewals).toBeGreaterThanOrEqual(2);
    expect(rivalDuringFirstTtl).toMatchObject({
      executed: false,
      outcome: 'rejected_lease_conflict',
    });
    expect(rivalPastOriginalTtl).toMatchObject({
      executed: false,
      outcome: 'rejected_lease_conflict',
    });
    expect(maxConcurrent).toBe(1);
    expect(committedEffects).toBe(1);

    // Part B: Even when autoRenew is disabled (stalled renewal), active local holder
    // liveness check refuses parallel takeover past TTL -> maxConcurrent === 1
    let stallActive = 0;
    let stallMaxConcurrent = 0;
    const stalledRunPromise = coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:stalled-renew-run',
      holderId: 'worker-stalled',
      triggerSource: 'github_webhook',
      leaseTtlMs: 120,
      autoRenew: false,
      handler: async () => {
        stallActive += 1;
        stallMaxConcurrent = Math.max(stallMaxConcurrent, stallActive);
        await new Promise((resolve) => setTimeout(resolve, 260));
        stallActive -= 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 170)); // Past 120ms TTL while holder is still alive!
    const blockedWhileAlive = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:rival-while-alive',
      holderId: 'worker-rival-3',
      triggerSource: 'github_webhook',
      leaseTtlMs: 500,
      handler: () => {
        stallActive += 1;
        stallMaxConcurrent = Math.max(stallMaxConcurrent, stallActive);
        stallActive -= 1;
      },
    });
    expect(blockedWhileAlive).toMatchObject({
      executed: false,
      outcome: 'rejected_lease_conflict',
      reason: 'previous_holder_still_alive',
    });
    expect(stallMaxConcurrent).toBe(1);
    const stalledOutcome = await stalledRunPromise;
    // Stalled worker whose lease expired cannot commit 'succeeded' either
    expect(stalledOutcome).toMatchObject({ executed: true, outcome: 'failed' });

    // Part C: Losing fencing token (e.g. rollback or takeover) aborts commitSideEffect
    let sideEffectExecuted = 0;
    let caughtError: unknown = null;
    const fencedResult = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-long-handler',
      idempotencyKey: 'plane1:webhook:fenced-commit-test',
      holderId: 'worker-fenced',
      triggerSource: 'alert_webhook',
      leaseTtlMs: 5_000,
      handler: async (ctx) => {
        // Operator rolls back job ownership mid-run, advancing fencing_token
        await coordinator.rollbackJobToLegacy({
          plane: PLANE1,
          jobId: 'job-long-handler',
          actor: 'maintainer-ops',
          reason: 'mid-run fencing drill',
        });
        try {
          await ctx.commitSideEffect(() => {
            sideEffectExecuted += 1;
          });
        } catch (err) {
          caughtError = err;
          throw err;
        }
      },
    });
    expect(caughtError).toBeInstanceOf(FencingTokenLostError);
    expect(sideEffectExecuted).toBe(0);
    expect(fencedResult).toMatchObject({ executed: true, outcome: 'failed' });
  });

  it('[P1-1] transitions crashed/expired running holder to failed_expired and recovers the same idempotency_key under an incremented fencingToken', async () => {
    const startMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(startMs);
    const store = new InMemoryLeaseStore();
    let deadHolderMarkedAlive = true;

    const coordinator = new SingleActiveLeaseCoordinator({
      store,
      clock,
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
      isHolderAlive: ({ holderId }) =>
        holderId === 'worker-crashed' ? deadHolderMarkedAlive : false,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      displayName: 'Crash Recovery Job',
      scheduleKind: 'cron',
      cronExpression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    });
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      cutoverApprovalReceipt: issueReceipt('job-crash-recovery', startMs),
      reason: 'cutover for crash recovery test',
    });

    const slotKey = 'plane1:cron:job-crash-recovery:2026-12-28T01:00:00.000Z';

    // Simulate worker-crashed acquiring the lease and crashing mid-run (never releases)
    const crashedAcquire = await store.atomicTryAcquire({
      jobId: 'job-crash-recovery',
      idempotencyKey: slotKey,
      holderId: 'worker-crashed',
      triggerSource: 'cron',
      leaseTtlMs: 5_000,
      nowMs: startMs,
      scheduledSlotIso: '2026-12-28T01:00:00.000Z',
      metadata: {},
    });
    expect(crashedAcquire).toMatchObject({ acquired: true, fencingToken: 2 });
    const crashedRunId = crashedAcquire.acquired ? crashedAcquire.runId : '';

    // Before TTL expires (+2s): retry on same key is rejected_duplicate
    clock.advanceBy(2_000);
    let recoveryRuns = 0;
    const beforeExpiry = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      idempotencyKey: slotKey,
      holderId: 'worker-recovery',
      triggerSource: 'cron',
      leaseTtlMs: 10_000,
      handler: () => {
        recoveryRuns += 1;
      },
    });
    expect(beforeExpiry).toMatchObject({
      executed: false,
      outcome: 'rejected_duplicate',
      existingRunId: crashedRunId,
      existingStatus: 'running',
    });
    expect(recoveryRuns).toBe(0);

    // Past TTL (+6s total), while liveness still says alive: refused to prevent dual-active
    clock.advanceBy(4_000);
    const expiredButAlive = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      idempotencyKey: slotKey,
      holderId: 'worker-recovery',
      triggerSource: 'cron',
      leaseTtlMs: 10_000,
      handler: () => {
        recoveryRuns += 1;
      },
    });
    expect(expiredButAlive).toMatchObject({
      executed: false,
      outcome: 'rejected_lease_conflict',
      reason: 'previous_holder_still_alive',
    });

    // Once crashed holder is confirmed dead/inactive -> atomic failed_expired + controlled recovery!
    deadHolderMarkedAlive = false;
    const recovered = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      idempotencyKey: slotKey,
      holderId: 'worker-recovery',
      triggerSource: 'cron',
      leaseTtlMs: 10_000,
      handler: async (ctx) => {
        expect(ctx.fencingToken).toBe(3);
        expect(await ctx.isFencingTokenCurrent()).toBe(true);
        recoveryRuns += 1;
        return 'recovered-ok';
      },
    });

    expect(recovered).toMatchObject({
      executed: true,
      outcome: 'succeeded',
      fencingToken: 3,
      recoveredFromRunId: crashedRunId,
      result: 'recovered-ok',
    });
    expect(recoveryRuns).toBe(1);

    // Verify crashed run was marked failed_expired and new run succeeded
    const allRuns = await coordinator.listRuns('job-crash-recovery');
    const crashedRunRecord = allRuns.find((r) => r.runId === crashedRunId);
    expect(crashedRunRecord?.status).toBe('failed_expired');

    // Subsequent duplicate after recovery succeeded is permanently blocked
    const afterSuccess = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-crash-recovery',
      idempotencyKey: slotKey,
      holderId: 'worker-late',
      triggerSource: 'cron',
      handler: () => {
        recoveryRuns += 1;
      },
    });
    expect(afterSuccess).toMatchObject({
      executed: false,
      outcome: 'rejected_duplicate',
      existingStatus: 'succeeded',
    });
    expect(recoveryRuns).toBe(1);
  });

  it('enforces monotonic fencing_token across lease expiry takeover (confirmed dead holder) and rollback fencing', async () => {
    const startMs = Date.parse('2026-12-28T13:00:00.000Z');
    const clock = new VirtualClock(startMs);
    let zombieAlive = true;

    const coordinator = new SingleActiveLeaseCoordinator({
      clock,
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
      isHolderAlive: ({ holderId }) =>
        holderId === 'worker-zombie' ? zombieAlive : false,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-fencing',
      displayName: 'Fencing Token Job',
      scheduleKind: 'webhook',
    });
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-fencing',
      cutoverApprovalReceipt: issueReceipt('job-fencing', startMs),
      reason: 'initial cutover',
    });

    let releaseZombie!: () => void;
    let zombieAcquired!: () => void;
    const zombieGate = new Promise<void>((resolve) => {
      releaseZombie = resolve;
    });
    const zombieReady = new Promise<void>((resolve) => {
      zombieAcquired = resolve;
    });

    let zombieTokenStillValidAfterTakeover = true;
    let zombieFencingToken = 0;

    const zombieRunPromise = coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-fencing',
      idempotencyKey: 'plane1:webhook:run-1',
      holderId: 'worker-zombie',
      triggerSource: 'alert_webhook',
      leaseTtlMs: 5_000,
      autoRenew: false,
      handler: async (ctx) => {
        zombieFencingToken = ctx.fencingToken;
        zombieAcquired();
        await zombieGate;
        zombieTokenStillValidAfterTakeover = await ctx.isFencingTokenCurrent();
      },
    });

    await zombieReady;
    expect(zombieFencingToken).toBe(2);

    // Advance virtual clock beyond 5s TTL and mark zombie holder dead/partitioned
    clock.advanceBy(6_000);
    zombieAlive = false;

    let healthyFencingToken = 0;
    const healthyResult = await coordinator.tryAcquireAndRun({
      plane: PLANE1,
      jobId: 'job-fencing',
      idempotencyKey: 'plane1:webhook:run-2',
      holderId: 'worker-healthy',
      triggerSource: 'alert_webhook',
      leaseTtlMs: 10_000,
      handler: async (ctx) => {
        healthyFencingToken = ctx.fencingToken;
        const staleRenew = await coordinator.renewLease({
          plane: PLANE1,
          jobId: 'job-fencing',
          holderId: 'worker-zombie',
          fencingToken: zombieFencingToken,
        });
        expect(staleRenew.renewed).toBe(false);
        return 'ok';
      },
    });

    expect(healthyResult).toMatchObject({ executed: true, outcome: 'succeeded' });
    expect(healthyFencingToken).toBe(3);

    releaseZombie();
    const zombieOutcome = await zombieRunPromise;
    expect(zombieTokenStillValidAfterTakeover).toBe(false);
    expect(zombieOutcome).toMatchObject({ executed: true, outcome: 'failed' });

    const rolledBack = await coordinator.rollbackJobToLegacy({
      plane: PLANE1,
      jobId: 'job-fencing',
      actor: 'maintainer-ops',
      reason: 'emergency rollback drill',
    });
    expect(rolledBack.ownerPlane).toBe('legacy_orca');
    expect(rolledBack.fencingToken).toBe(4);
  });

  it('rejects cross-plane ACK and execution attempts from Plane 2 commercial queues', async () => {
    const store = new InMemoryLeaseStore();
    const coordinator = new SingleActiveLeaseCoordinator({
      store,
      cutoverReceiptSigningSecret: TEST_CUTOVER_SIGNING_KEY,
    });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-plane-boundary',
      displayName: 'Plane Boundary Guard Job',
      scheduleKind: 'webhook',
    });

    const ackResult = await coordinator.acknowledgeEvent({
      plane: 'plane2',
      jobId: 'job-plane-boundary',
      eventId: 'commercial-evt-999',
      actor: 'plane2-dispatcher',
    });
    expect(ackResult).toMatchObject({
      acknowledged: false,
      outcome: 'rejected_cross_plane',
      receivedPlane: 'plane2',
    });

    let executed = false;
    const runResult = await coordinator.tryAcquireAndRun({
      plane: 'plane2',
      jobId: 'job-plane-boundary',
      idempotencyKey: 'plane2:commercial:999',
      holderId: 'plane2-worker',
      triggerSource: 'alert_webhook',
      handler: () => {
        executed = true;
      },
    });
    expect(runResult).toMatchObject({
      executed: false,
      outcome: 'rejected_cross_plane',
      receivedPlane: 'plane2',
    });
    expect(executed).toBe(false);

    await expect(
      coordinator.cutoverJobToPlane1({
        plane: 'plane2',
        jobId: 'job-plane-boundary',
        cutoverApprovalReceipt: issueReceipt('job-plane-boundary', Date.now()),
        reason: 'cross-plane cutover must fail',
      }),
    ).rejects.toThrow(CrossPlaneViolationError);

    const audits = await coordinator.listCutoverAudit('job-plane-boundary');
    const crossPlaneAudits = audits.filter(
      (a) => a.action === 'cross_plane_ack_rejected',
    );
    expect(crossPlaneAudits).toHaveLength(3);
  });

  it('ships complete idempotent PG18 plane1 DDL and aligned PostgresLeaseStore / PostgresInboundDedupStore SQL queries', async () => {
    const sql = fs.readFileSync(SQL_MIGRATION_PATH, 'utf8');

    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS plane1;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_jobs');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_leases');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_runs');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.inbound_dedup');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.cutover_consumed_receipts');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.cutover_audit_log');
    expect(sql).toContain("'failed_expired'");
    expect(sql).toContain('active_run_id TEXT');
    expect(sql).toContain('last_heartbeat_at TIMESTAMPTZ');
    expect(sql).toContain('receipt_digest TEXT');
    expect(sql).toContain('plane1_automation_runs_single_exec_uidx');
    expect(sql).toContain("WHERE status IN ('running', 'succeeded')");
    expect(sql).toContain('plane1_jobs_cutover_receipt_required_chk');
    expect(sql).toContain('enforce_automation_lease_invariants');
    expect(sql).toContain('enforce_cutover_audit_append_only');

    // Verify PostgresLeaseStore expired-holder reaping & atomic acquire SQL
    const executedSql: string[] = [];
    const mockTx: PgTransactionClient = {
      async query(queryText) {
        executedSql.push(queryText);
        if (queryText.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                owner_plane: 'ooh_plane1',
                holder_id: 'crashed-pg-worker',
                active_run_id: 'old-crashed-run-1',
                fencing_token: 2,
                lease_expires_at: new Date(
                  Date.parse('2026-12-28T01:00:00.000Z') - 10 * 60_000,
                ).toISOString(),
              } as never,
            ],
          };
        }
        if (queryText.includes("SET status = 'failed_expired'")) {
          return {
            rows: [
              {
                run_id: 'old-crashed-run-1',
                idempotency_key: 'plane1:cron:pg-job-1:2026-12-28T01:00:00.000Z',
              } as never,
            ],
          };
        }
        return { rows: [] };
      },
    };
    const mockDb: PgLeaseExecutor = {
      query: mockTx.query,
      async withTransaction(fn) {
        return fn(mockTx);
      },
    };

    const pgLeaseStore = new PostgresLeaseStore(mockDb);
    const acquireRes = await pgLeaseStore.atomicTryAcquire({
      jobId: 'pg-job-1',
      idempotencyKey: 'plane1:cron:pg-job-1:2026-12-28T01:00:00.000Z',
      holderId: 'pg-worker-2',
      triggerSource: 'cron',
      leaseTtlMs: 30_000,
      nowMs: Date.parse('2026-12-28T01:00:00.000Z'),
      scheduledSlotIso: '2026-12-28T01:00:00.000Z',
      metadata: {},
      isHolderAlive: () => false,
    });
    expect(acquireRes).toMatchObject({
      acquired: true,
      fencingToken: 3,
      recoveredFromRunId: 'old-crashed-run-1',
    });
    expect(executedSql.some((q) => q.includes('FROM plane1.automation_leases'))).toBe(true);
    expect(executedSql.some((q) => q.includes('FOR UPDATE'))).toBe(true);
    expect(executedSql.some((q) => q.includes("SET status = 'failed_expired'"))).toBe(true);
    expect(executedSql.some((q) => q.includes('INSERT INTO plane1.automation_runs'))).toBe(true);

    const dedupQueries: string[] = [];
    const pgDedup = new PostgresInboundDedupStore({
      async query(queryText) {
        dedupQueries.push(queryText);
        return { rows: [{ delivery_id: 'signed:abc' } as never] };
      },
    });
    const claim = await pgDedup.tryClaim({
      source: 'github',
      deliveryId: 'signed:abc',
      plane: PLANE1,
      eventKind: 'github.pr_merged',
      requestTimestampMs: Date.parse('2026-12-28T01:00:00.000Z'),
      bodySha256: 'a'.repeat(64),
      receivedAtMs: Date.parse('2026-12-28T01:00:01.000Z'),
      expiresAtMs: Date.parse('2026-12-28T01:00:01.000Z') + 24 * 3600_000,
    });
    expect(claim.claimed).toBe(true);
    expect(dedupQueries[0]).toContain('INSERT INTO plane1.inbound_dedup');
    expect(dedupQueries[0]).toContain('ON CONFLICT (source, delivery_id) DO NOTHING');
  });
});
