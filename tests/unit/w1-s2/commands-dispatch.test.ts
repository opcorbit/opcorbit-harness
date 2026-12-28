import crypto from 'node:crypto';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/index';
import { createAppPool } from '@db/pools';
import * as schema from '@db/schema/index';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdempotencyConflictError,
  OperationIdConflictError,
  PreconditionVersionError,
  computeParamsHash,
  executeAtomicCommand,
} from '@/commands';
import {
  CONTROL_HEALTH_OK,
  ControlRevocationError,
  createControlEpochMemory,
  publishRevocationEpochAtomic,
  setControlHealthSync,
  writeHeartbeatSync,
} from '@/control-plane';
import {
  PhysicalStopRequiredError,
  SingleActiveLeaseScheduler,
  SingleActiveSlotBusyError,
  StaleLeaseFenceError,
} from '@/dispatch';
import { loadPgTestEnv } from './pg-env';

const hasLivePg = (() => {
  try {
    const env = loadPgTestEnv();
    return Boolean(env.DATABASE_URL_TEST);
  } catch {
    return false;
  }
})();

describe.skipIf(!hasLivePg)('Roles B1 & B2 — Atomic Commands & Single-Active Lease/Epoch Fencing (Live PG 18)', () => {
  const runSuffix = crypto.randomBytes(4).toString('hex');
  const tenantId = `tenant_b12_${runSuffix}`;
  const actorId = `actor_b12_${runSuffix}`;
  const graphId = `wg_b12_${runSuffix}`;
  const nodeAId = `wn_b12_a_${runSuffix}`;
  const nodeBId = `wn_b12_b_${runSuffix}`;
  let appPool: Pool;

  beforeAll(async () => {
    const pgEnv = loadPgTestEnv();
    appPool = createAppPool({ DATABASE_URL: pgEnv.DATABASE_URL_TEST });
    const db = drizzle(appPool, { schema });

    await db.insert(schema.tenants).values({
      id: tenantId,
      displayName: `B1/B2 Test Tenant ${runSuffix}`,
      defaultExecutionMode: 'byos_internal_self_use',
    });

    await db.insert(schema.users).values({
      id: actorId,
      tenantId,
      displayName: 'B1/B2 Owner',
      role: 'sme_owner',
      allowedProjectIds: ['proj_b12'],
      active: true,
    });

    await db.insert(schema.workGraphs).values({
      id: graphId,
      tenantId,
      projectId: 'proj_b12',
      workRev: 1,
      planRev: 1,
      graphRev: 1,
      maxActiveSlots: 1,
      allowRecursion: false,
      totalBudgetCapCents: 10_000,
      status: 'active',
    });

    await db.insert(schema.workNodes).values([
      {
        id: nodeAId,
        workGraphId: graphId,
        tenantId,
        nodeKey: 'branch_a',
        kind: 'branch_execution',
        title: 'Branch A Verification',
        dependsOnNodeKeys: [],
        requiredForClosure: true,
        budgetCapCents: 5_000,
        status: 'not_dispatched',
        nodeRev: 1,
      },
      {
        id: nodeBId,
        workGraphId: graphId,
        tenantId,
        nodeKey: 'branch_b',
        kind: 'branch_execution',
        title: 'Branch B Synthesis',
        dependsOnNodeKeys: ['branch_a'],
        requiredForClosure: true,
        budgetCapCents: 5_000,
        status: 'not_dispatched',
        nodeRev: 1,
      },
    ]);
  });

  afterAll(async () => {
    if (!appPool) return;
    // Clean up test rows in FK-safe order
    await appPool.query(`DELETE FROM run_leases WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await appPool.query(`DELETE FROM audit_events WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await appPool.query(
      `DELETE FROM command_idempotency WHERE tenant_id = $1`,
      [tenantId],
    );
    await appPool.query(`DELETE FROM work_nodes WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await appPool.query(`DELETE FROM work_graphs WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await appPool.query(`DELETE FROM users WHERE tenant_id = $1`, [tenantId]);
    await appPool.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
    await appPool.end();
  });

  describe('Role B1 — executeAtomicCommand', () => {
    it('executes atomically, replays idempotently at-most-once, rejects #12 param conflicts (409), stale If-Match (412), and C01 revocations', async () => {
      const controlMem = createControlEpochMemory(256, 1);
      setControlHealthSync(controlMem, CONTROL_HEALTH_OK);
      writeHeartbeatSync(controlMem, Date.now());

      const params1 = { action: 'advance_work_rev', delta: 1 };
      const paramsHash1 = computeParamsHash(params1);
      const idempotencyKey = `idem_${runSuffix}_001`;
      const operationId = `op_b1_${runSuffix}_001`;

      let mutationCount = 0;
      const pendingDispatchesRecorded: string[] = [];

      const runCmd = (
        overrides: Partial<{
          idempotencyKey: string;
          operationId: string;
          ifMatchVersion: number;
          paramsHash: string;
          partitionKey: string;
        }> = {},
      ) =>
        executeAtomicCommand({
          pool: appPool,
          envelope: {
            idempotencyKey: overrides.idempotencyKey ?? idempotencyKey,
            operationId: overrides.operationId ?? operationId,
            ifMatchVersion: overrides.ifMatchVersion ?? 1,
            paramsHash: overrides.paramsHash ?? paramsHash1,
            tenantId,
            projectId: 'proj_b12',
            actorId,
            intent: 'work_graph.advance',
            scope: `work_graph:${graphId}`,
            submittedAt: new Date().toISOString(),
          },
          resourceType: 'work_graph',
          resourceId: graphId,
          executionMode: 'byos_internal_self_use',
          policyEpoch: 2,
          controlEpoch: 1,
          controlMemory: controlMem,
          partitionKey: overrides.partitionKey ?? `${tenantId}:opp_b1`,
          loadCurrentVersion: async (tx) => {
            const rows = await tx
              .select({ workRev: schema.workGraphs.workRev })
              .from(schema.workGraphs)
              .where(eq(schema.workGraphs.id, graphId))
              .for('update');
            return rows[0]!.workRev;
          },
          mutate: async (tx) => {
            mutationCount++;
            const updated = await tx
              .update(schema.workGraphs)
              .set({ workRev: 2 })
              .where(eq(schema.workGraphs.id, graphId))
              .returning({ workRev: schema.workGraphs.workRev });
            return {
              responseStatus: 200,
              receipt: {
                workGraphId: graphId,
                newWorkRev: updated[0]!.workRev,
              },
              pendingDispatch: {
                dispatchId: `disp_${runSuffix}_001`,
                kind: 'schedule_node',
                targetResourceId: nodeAId,
                payload: { nodeId: nodeAId },
              },
            };
          },
          persistPendingDispatch: async (_tx, _client, dispatch) => {
            pendingDispatchesRecorded.push(dispatch.dispatchId);
          },
        });

      // 1. First execution commits mutation + command_idempotency + BYOS audit_events + pending dispatch
      const first = await runCmd();
      expect(first.idempotentReplay).toBe(false);
      expect(first.status).toBe(200);
      expect(first.receipt).toEqual({ workGraphId: graphId, newWorkRev: 2 });
      expect(first.auditEventId).toBeTruthy();
      expect(mutationCount).toBe(1);
      expect(pendingDispatchesRecorded).toEqual([`disp_${runSuffix}_001`]);

      // Verify BYOS verbatim audit notice persisted in audit_events
      const db = drizzle(appPool, { schema });
      const auditRows = await db
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.id, first.auditEventId!));
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.internalSelfUseNotice).toBe(INTERNAL_SELF_USE_NOTICE);
      expect(auditRows[0]?.retryInterceptionSupported).toBe(false);
      expect(auditRows[0]?.externalCustomerDeliveryBlocked).toBe(true);

      // 2. Idempotent replay: same key + same paramsHash returns stored receipt without re-mutating
      const replay = await runCmd({
        operationId: `op_b1_${runSuffix}_replay`,
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.operationId).toBe(operationId);
      expect(replay.receipt).toEqual({ workGraphId: graphId, newWorkRev: 2 });
      expect(mutationCount).toBe(1);

      // 3. Same key + DIFFERENT paramsHash -> 409 IdempotencyConflictError (#12)
      const paramsHash2 = computeParamsHash({
        action: 'advance_work_rev',
        delta: 99,
      });
      await expect(
        runCmd({
          operationId: `op_b1_${runSuffix}_conflict`,
          paramsHash: paramsHash2,
        }),
      ).rejects.toBeInstanceOf(IdempotencyConflictError);

      // 4. Duplicate operationId under a new idempotencyKey -> 409 OperationIdConflictError
      await expect(
        runCmd({
          idempotencyKey: `idem_${runSuffix}_newkey`,
          operationId,
          ifMatchVersion: 2,
          paramsHash: paramsHash2,
        }),
      ).rejects.toBeInstanceOf(OperationIdConflictError);

      // 5. Stale If-Match version (sending 1 when DB is at 2) -> 412 PreconditionVersionError
      await expect(
        runCmd({
          idempotencyKey: `idem_${runSuffix}_stale_ver`,
          operationId: `op_b1_${runSuffix}_stale_ver`,
          ifMatchVersion: 1,
          paramsHash: paramsHash2,
        }),
      ).rejects.toBeInstanceOf(PreconditionVersionError);

      // 6. Control-plane revocation blocks command BEFORE committing
      publishRevocationEpochAtomic(controlMem, `${tenantId}:opp_b1`, 2);
      await expect(
        runCmd({
          idempotencyKey: `idem_${runSuffix}_revoked`,
          operationId: `op_b1_${runSuffix}_revoked`,
          ifMatchVersion: 2,
          paramsHash: paramsHash2,
        }),
      ).rejects.toBeInstanceOf(ControlRevocationError);
      expect(mutationCount).toBe(1);

      // 7. Mid-transaction mutation error rolls back atomically (zero idempotency/audit rows written)
      const rollbackKey = `idem_${runSuffix}_rollback`;
      await expect(
        executeAtomicCommand({
          pool: appPool,
          envelope: {
            idempotencyKey: rollbackKey,
            operationId: `op_b1_${runSuffix}_rollback`,
            ifMatchVersion: 2,
            paramsHash: paramsHash2,
            tenantId,
            projectId: 'proj_b12',
            actorId,
            intent: 'work_graph.advance',
            scope: `work_graph:${graphId}`,
            submittedAt: new Date().toISOString(),
          },
          resourceType: 'work_graph',
          resourceId: graphId,
          executionMode: 'byok',
          policyEpoch: 2,
          controlEpoch: 1,
          loadCurrentVersion: async () => 2,
          mutate: async (tx) => {
            await tx
              .update(schema.workGraphs)
              .set({ workRev: 99 })
              .where(eq(schema.workGraphs.id, graphId));
            throw new Error('simulated_domain_failure');
          },
        }),
      ).rejects.toThrow('simulated_domain_failure');

      const afterRollbackGraph = await db
        .select({ workRev: schema.workGraphs.workRev })
        .from(schema.workGraphs)
        .where(eq(schema.workGraphs.id, graphId));
      expect(afterRollbackGraph[0]?.workRev).toBe(2);

      const afterRollbackIdem = await db
        .select()
        .from(schema.commandIdempotency)
        .where(eq(schema.commandIdempotency.idempotencyKey, rollbackKey));
      expect(afterRollbackIdem).toHaveLength(0);
    });
  });

  describe('Role B2 — SingleActiveLeaseScheduler (S1 slot, #07 fence/recoveryId, C02 physical-stop gate)', () => {
    it('enforces S1 single-active slot, physical-stop slot protection, orphan reconciliation, and #07 fence/recoveryId writeback rejection', async () => {
      const scheduler = new SingleActiveLeaseScheduler(appPool);
      const t0 = new Date('2026-12-27T12:00:00.000Z');
      const recovery1 = `rec_${runSuffix}_001`;
      const recovery2 = `rec_${runSuffix}_002`;

      // 1. Claim S1 slot for node A -> fence=1, attempt=1
      const lease1 = await scheduler.claimLease({
        tenantId,
        workGraphId: graphId,
        workNodeId: nodeAId,
        executionId: `exec_${runSuffix}_1`,
        recoveryId: recovery1,
        policyEpoch: 1,
        controlEpoch: 1,
        workerPid: 42001,
        ttlMs: 10_000,
        now: t0,
      });
      expect(lease1.fence).toBe(1);
      expect(lease1.attempt).toBe(1);

      // 2. Concurrent claim for node B while S1 slot active -> rejected (SingleActiveSlotBusyError)
      await expect(
        scheduler.claimLease({
          tenantId,
          workGraphId: graphId,
          workNodeId: nodeBId,
          executionId: `exec_${runSuffix}_2`,
          recoveryId: recovery1,
          policyEpoch: 1,
          controlEpoch: 1,
          workerPid: 42002,
          ttlMs: 10_000,
          now: new Date(t0.getTime() + 1_000),
        }),
      ).rejects.toBeInstanceOf(SingleActiveSlotBusyError);

      // 3. Valid heartbeat extends expiresAt
      const renewed = await scheduler.heartbeatLease({
        leaseId: lease1.leaseId,
        tenantId,
        fence: lease1.fence,
        recoveryId: recovery1,
        activeRecoveryId: recovery1,
        currentPolicyEpoch: 1,
        ttlMs: 15_000,
        now: new Date(t0.getTime() + 2_000),
      });
      expect(Date.parse(renewed.expiresAt)).toBe(t0.getTime() + 17_000);

      // 4. Valid fenced writeback succeeds
      const wbOk = await scheduler.executeFencedWriteback({
        leaseId: lease1.leaseId,
        tenantId,
        workNodeId: nodeAId,
        executionId: lease1.executionId,
        fence: lease1.fence,
        recoveryId: recovery1,
        activeRecoveryId: recovery1,
        policyEpoch: 1,
        currentPolicyEpoch: 1,
        controlEpoch: 1,
        now: new Date(t0.getTime() + 3_000),
        writeback: async (tx) => {
          const updated = await tx
            .update(schema.workNodes)
            .set({ nodeRev: 2 })
            .where(eq(schema.workNodes.id, nodeAId))
            .returning({ nodeRev: schema.workNodes.nodeRev });
          return updated[0]!.nodeRev;
        },
      });
      expect(wbOk).toBe(2);

      // 5. Pre-recovery epoch writeback REJECTED (#07) when activeRecoveryId advances to recovery2
      await expect(
        scheduler.executeFencedWriteback({
          leaseId: lease1.leaseId,
          tenantId,
          workNodeId: nodeAId,
          executionId: lease1.executionId,
          fence: lease1.fence,
          recoveryId: recovery1,
          activeRecoveryId: recovery2,
          policyEpoch: 1,
          currentPolicyEpoch: 1,
          controlEpoch: 1,
          now: new Date(t0.getTime() + 4_000),
          writeback: async () => 'should-never-commit',
        }),
      ).rejects.toMatchObject({
        name: 'StaleLeaseFenceError',
        reason: 'PRE_RECOVERY_EPOCH_REJECTED',
      });

      // 6. Physical-stop gate: releaseLease with physicalStopped=false REJECTS and fences slot!
      await expect(
        scheduler.releaseLease({
          leaseId: lease1.leaseId,
          tenantId,
          fence: lease1.fence,
          recoveryId: recovery1,
          physicalStopped: false,
          now: new Date(t0.getTime() + 5_000),
        }),
      ).rejects.toBeInstanceOf(PhysicalStopRequiredError);

      // Node must now be marked pending_remote_unknown and lease stays unreleased!
      const db = drizzle(appPool, { schema });
      const nodeRowAfterUnstopped = await db
        .select({ status: schema.workNodes.status })
        .from(schema.workNodes)
        .where(eq(schema.workNodes.id, nodeAId));
      expect(nodeRowAfterUnstopped[0]?.status).toBe('pending_remote_unknown');

      // 7. After lease expires, reconcileOrphans with unconfirmed stop STILL fences slot!
      const afterExpiry = new Date(t0.getTime() + 20_000);
      const reconFenced = await scheduler.reconcileOrphans({
        tenantId,
        now: afterExpiry,
        probePhysicalStop: async () => false,
      });
      expect(reconFenced.releasedOrphans).toHaveLength(0);
      expect(reconFenced.fencedPendingPhysicalStop).toHaveLength(1);
      expect(reconFenced.fencedPendingPhysicalStop[0]?.leaseId).toBe(
        lease1.leaseId,
      );

      // Claiming a new lease STILL blocked by physical-stop gate!
      await expect(
        scheduler.claimLease({
          tenantId,
          workGraphId: graphId,
          workNodeId: nodeAId,
          executionId: `exec_${runSuffix}_steal_attempt`,
          recoveryId: recovery2,
          policyEpoch: 1,
          controlEpoch: 1,
          workerPid: 42003,
          ttlMs: 10_000,
          now: afterExpiry,
        }),
      ).rejects.toBeInstanceOf(PhysicalStopRequiredError);

      // 8. Once responsible-person manual_closed OR physical stop is confirmed, slot releases cleanly!
      const manualRelease = await scheduler.releaseLease({
        leaseId: lease1.leaseId,
        tenantId,
        fence: lease1.fence,
        recoveryId: recovery1,
        physicalStopped: false,
        manualClosedProof: {
          actorId,
          actorRole: 'sme_owner',
          riskAcceptanceNote:
            'Provider unreachable after 30m; SME owner accepts bounded cost risk',
          unknownCostUpperBoundCents: 250,
          auditEventId: `aud_mc_${runSuffix}`,
          closedAt: afterExpiry.toISOString(),
        },
        now: afterExpiry,
      });
      expect(manualRelease.released).toBe(true);
      expect(manualRelease.viaManualClose).toBe(true);

      // 9. Claim new lease under recovery2 -> fence monotonically increments to 2
      const lease2 = await scheduler.claimLease({
        tenantId,
        workGraphId: graphId,
        workNodeId: nodeAId,
        executionId: `exec_${runSuffix}_3`,
        recoveryId: recovery2,
        policyEpoch: 1,
        controlEpoch: 1,
        workerPid: 42004,
        ttlMs: 10_000,
        now: new Date(afterExpiry.getTime() + 1_000),
      });
      expect(lease2.fence).toBe(2);
      expect(lease2.attempt).toBe(2);
      expect(lease2.recoveryId).toBe(recovery2);

      // 10. Stale fence writeback (presenting fence=1 against lease2 OR lease1) REJECTED (#07)
      await expect(
        scheduler.executeFencedWriteback({
          leaseId: lease2.leaseId,
          tenantId,
          workNodeId: nodeAId,
          executionId: lease2.executionId,
          fence: 1,
          recoveryId: recovery2,
          activeRecoveryId: recovery2,
          policyEpoch: 1,
          currentPolicyEpoch: 1,
          controlEpoch: 1,
          now: new Date(afterExpiry.getTime() + 2_000),
          writeback: async () => 'stale-fence-must-fail',
        }),
      ).rejects.toBeInstanceOf(StaleLeaseFenceError);

      // 11. Confirm physical stop -> release lease2 cleanly
      scheduler.confirmPhysicalStop(lease2.leaseId, {
        confirmedBy: 'sandbox_reaper',
        stoppedAt: new Date(afterExpiry.getTime() + 3_000).toISOString(),
        signalOrExitCode: 'EXIT_0',
      });
      const cleanRelease = await scheduler.releaseLease({
        leaseId: lease2.leaseId,
        tenantId,
        fence: lease2.fence,
        recoveryId: recovery2,
        physicalStopped: true,
        finalNodeStatus: 'completed',
        now: new Date(afterExpiry.getTime() + 3_000),
      });
      expect(cleanRelease.released).toBe(true);
      expect(cleanRelease.viaManualClose).toBe(false);
    });
  });
});
