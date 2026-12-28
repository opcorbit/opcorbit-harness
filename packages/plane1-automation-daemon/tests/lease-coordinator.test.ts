import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CrossPlaneViolationError,
  CutoverApprovalRequiredError,
  InMemoryLeaseStore,
  PLANE1,
  PostgresInboundDedupStore,
  PostgresLeaseStore,
  SingleActiveLeaseCoordinator,
  VirtualClock,
  type CutoverApprovalReceipt,
  type PgLeaseExecutor,
  type PgTransactionClient,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_MIGRATION_PATH = path.resolve(
  __dirname,
  '../sql/001_plane1_automation_leases.sql',
);

function makeReceipt(jobId: string, overrides?: Partial<CutoverApprovalReceipt>): CutoverApprovalReceipt {
  return {
    receiptId: 'rcpt-test-0001',
    jobId,
    approvedBy: 'maintainer-ops',
    approvedAt: '2026-12-28T13:00:00.000Z',
    approvalToken: 'test-approval-ok',
    ...overrides,
  };
}

describe('R3-03 SingleActiveLeaseCoordinator & PG18 DDL', () => {
  it('silently suppresses OOH Plane 1 execution while owned by legacy_orca and blocks cutover without explicit cutoverApprovalReceipt', async () => {
    const clock = new VirtualClock('2026-12-28T13:00:00.000Z');
    const coordinator = new SingleActiveLeaseCoordinator({ clock });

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

    // Mismatched jobId in receipt -> MUST throw and stay legacy_orca
    await expect(
      coordinator.cutoverJobToPlane1({
        plane: PLANE1,
        jobId: 'job-morning-brief',
        cutoverApprovalReceipt: makeReceipt('different-job'),
        reason: 'wrong job receipt',
      }),
    ).rejects.toThrow(CutoverApprovalRequiredError);

    expect((await coordinator.getJob('job-morning-brief'))?.ownerPlane).toBe(
      'legacy_orca',
    );

    // Explicit human-approved cutover succeeds and advances fencing_token
    const leaseAfterCutover = await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-morning-brief',
      cutoverApprovalReceipt: makeReceipt('job-morning-brief'),
      reason: 'wave3 verified single-job cutover',
    });
    expect(leaseAfterCutover.ownerPlane).toBe('ooh_plane1');
    expect(leaseAfterCutover.fencingToken).toBe(1);

    const cutoverAudits = await coordinator.listCutoverAudit('job-morning-brief');
    expect(cutoverAudits.map((a) => a.action)).toEqual([
      'job_registered',
      'cutover_denied_missing_receipt',
      'cutover_denied_missing_receipt',
      'cutover_to_ooh_plane1',
    ]);
  });

  it('20-way concurrent race on the SAME idempotency_key & lease allows strictly 1 execution and blocks 19', async () => {
    const coordinator = new SingleActiveLeaseCoordinator();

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
      cutoverApprovalReceipt: makeReceipt('job-concurrent-slot'),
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
    const coordinator = new SingleActiveLeaseCoordinator();

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-exclusive-lease',
      displayName: 'Exclusive Lease Race Job',
      scheduleKind: 'webhook',
    });

    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-exclusive-lease',
      cutoverApprovalReceipt: makeReceipt('job-exclusive-lease'),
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

  it('enforces monotonic fencing_token across lease expiry takeover and rollback fencing', async () => {
    const clock = new VirtualClock('2026-12-28T13:00:00.000Z');
    const coordinator = new SingleActiveLeaseCoordinator({ clock });

    await coordinator.registerJob({
      plane: PLANE1,
      jobId: 'job-fencing',
      displayName: 'Fencing Token Job',
      scheduleKind: 'webhook',
    });
    await coordinator.cutoverJobToPlane1({
      plane: PLANE1,
      jobId: 'job-fencing',
      cutoverApprovalReceipt: makeReceipt('job-fencing'),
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
      handler: async (ctx) => {
        zombieFencingToken = ctx.fencingToken;
        zombieAcquired();
        await zombieGate;
        zombieTokenStillValidAfterTakeover = await ctx.isFencingTokenCurrent();
      },
    });

    await zombieReady;
    expect(zombieFencingToken).toBe(2);

    // Advance virtual clock beyond 5s lease TTL so worker-healthy can safely take over
    clock.advanceBy(6_000);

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
        // Stale worker cannot renew once fencing token advanced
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
    await zombieRunPromise;
    expect(zombieTokenStillValidAfterTakeover).toBe(false);

    // Rollback to legacy_orca advances fencing_token again and re-enables silent suppression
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
    const coordinator = new SingleActiveLeaseCoordinator({ store });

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
        cutoverApprovalReceipt: makeReceipt('job-plane-boundary'),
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

    // Verify independent schema & all required tables, indexes, constraints, triggers
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS plane1;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_jobs');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_leases');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.automation_runs');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.inbound_dedup');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS plane1.cutover_audit_log');
    expect(sql).toContain('plane1_automation_runs_single_exec_uidx');
    expect(sql).toContain("WHERE status IN ('running', 'succeeded')");
    expect(sql).toContain('plane1_jobs_cutover_receipt_required_chk');
    expect(sql).toContain('enforce_automation_lease_invariants');
    expect(sql).toContain('enforce_cutover_audit_append_only');

    // Verify PostgresLeaseStore and PostgresInboundDedupStore issue parameterized plane1 queries
    const executedSql: string[] = [];
    const mockTx: PgTransactionClient = {
      async query(queryText) {
        executedSql.push(queryText);
        if (queryText.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                owner_plane: 'ooh_plane1',
                holder_id: null,
                fencing_token: 1,
                lease_expires_at: null,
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
      holderId: 'pg-worker-1',
      triggerSource: 'cron',
      leaseTtlMs: 30_000,
      nowMs: Date.parse('2026-12-28T01:00:00.000Z'),
      scheduledSlotIso: '2026-12-28T01:00:00.000Z',
      metadata: {},
    });
    expect(acquireRes).toMatchObject({ acquired: true, fencingToken: 2 });
    expect(executedSql.some((q) => q.includes('FROM plane1.automation_leases'))).toBe(true);
    expect(executedSql.some((q) => q.includes('FOR UPDATE'))).toBe(true);
    expect(executedSql.some((q) => q.includes('INSERT INTO plane1.automation_runs'))).toBe(true);

    const dedupQueries: string[] = [];
    const pgDedup = new PostgresInboundDedupStore({
      async query(queryText) {
        dedupQueries.push(queryText);
        return { rows: [{ delivery_id: 'deliv-1' } as never] };
      },
    });
    const claim = await pgDedup.tryClaim({
      source: 'github',
      deliveryId: 'deliv-1',
      plane: PLANE1,
      eventKind: 'github.pr_merged',
      requestTimestampMs: Date.parse('2026-12-28T01:00:00.000Z'),
      bodySha256: 'a'.repeat(64),
      receivedAtMs: Date.parse('2026-12-28T01:00:01.000Z'),
      expiresAtMs: Date.parse('2026-12-29T01:00:01.000Z'),
    });
    expect(claim.claimed).toBe(true);
    expect(dedupQueries[0]).toContain('INSERT INTO plane1.inbound_dedup');
    expect(dedupQueries[0]).toContain('ON CONFLICT (source, delivery_id) DO NOTHING');
  });
});
