import { describe, expect, it } from 'vitest';
import { S2DualSlotRunSchema } from '@contracts/extended-w3';
import {
  CONTROL_HEALTH_OK,
  createControlEpochMemory,
  publishRevocationEpochAtomic,
  setControlHealthSync,
  writeHeartbeatSync,
} from '@/control-plane/epoch-memory';
import {
  DualSlotS2Scheduler,
  S2AutoChainForbiddenError,
  S2EligibilityError,
  S2HumanApprovalRequiredError,
  S2StaleFenceError,
  S2SubGraphLimitError,
  approveChecklistSubGraphBatch,
  computeOverlapPairs,
  createReadOnlyChecklistItems,
  executeApprovedChecklistBatch,
  executeThreePairParallelProof,
  insertUrgentIntoChecklistPlan,
  partitionChecklistIntoSubGraphs,
  verifyThreePairOverlap,
} from '@/dispatch/dual-slot-s2';

const TENANT_ID = 'tenant_synth_001';
const PROJECT_ID = 'proj_synth_pilot_a';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Wave 3 Slot 7 · S2 Read-Only BYOK Dual-Slot Scheduler (US-078, US-094, US-095)', () => {
  it('US-078 & US-094: proves genuine 3-pair real wall-clock temporal overlap (overlapMs > 0 for all 3 pairs) with max 2 slots', async () => {
    const report = await executeThreePairParallelProof({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_three_pair_proof',
      taskDurationMs: 40,
      policyEpoch: 3,
      controlEpoch: 2,
    });

    expect(report.executionMode).toBe('byok');
    expect(report.readOnly).toBe(true);
    expect(report.configuredMaxSlots).toBe(2);
    expect(report.effectiveMaxConcurrency).toBe(2);
    expect(report.peakObservedConcurrency).toBe(2);
    expect(report.downgradedToS1).toBe(false);
    expect(report.status).toBe('completed_parallel');
    expect(report.slotExecutions).toHaveLength(6);

    // Genuine 3-pair wall-clock overlap proof
    expect(report.overlapPairs.length).toBeGreaterThanOrEqual(3);
    expect(report.threePairOverlapVerified).toBe(true);
    expect(verifyThreePairOverlap(report.overlapPairs)).toBe(true);

    for (const pair of report.overlapPairs.slice(0, 3)) {
      expect(pair.overlapMs).toBeGreaterThan(0);
      expect(pair.overlapIsoMs).toBeGreaterThan(0);
      expect(pair.slot1NodeId).not.toBe(pair.slot2NodeId);
      expect(pair.slot1Fence).not.toBe(pair.slot2Fence);
      expect(pair.overlapWindowEndPerfMs).toBeGreaterThan(pair.overlapWindowStartPerfMs);
    }

    // Frozen contract schema validation
    const parsedContract = S2DualSlotRunSchema.parse(report.contractRun);
    expect(parsedContract.status).toBe('completed_parallel');
    expect(parsedContract.overlapWindowMs).toBeGreaterThan(0);
    expect(parsedContract.maxConcurrentSlots).toBe(2);
    expect(parsedContract.readOnly).toBe(true);
    expect(parsedContract.executionMode).toBe('byok');
  });

  it('US-078: strictly rejects side-effecting write tasks, non-BYOK modes, and >8-node sub-graphs', async () => {
    const scheduler = new DualSlotS2Scheduler();

    // 1. readOnly: false rejected
    await expect(
      scheduler.executeSubGraph({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_write_reject',
        tasks: [
          {
            nodeId: 'node_write_01',
            title: '写入外部数据库记录',
            readOnly: false,
            executionMode: 'byok',
          },
        ],
      }),
    ).rejects.toThrow(S2EligibilityError);

    // 2. Spoofed readOnly: true with sideEffectKind !== 'none' rejected
    await expect(
      scheduler.executeSubGraph({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_side_effect_reject',
        tasks: [
          {
            nodeId: 'node_side_effect_01',
            title: '假装只读但发送外部消息',
            readOnly: true,
            executionMode: 'byok',
            sideEffectKind: 'message_send',
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'S2_WRITE_TASK_REJECTED',
    });

    // 3. BYOS internal self-use rejected from S2 dual-slot
    await expect(
      scheduler.executeSubGraph({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_byos_reject',
        tasks: [
          {
            nodeId: 'node_byos_01',
            title: '本地订阅客户端任务',
            readOnly: true,
            executionMode: 'byos_internal_self_use',
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'S2_NON_BYOK_MODE_REJECTED',
    });

    // 4. N1X vLLM rejected from S2 dual-slot
    await expect(
      scheduler.executeSubGraph({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_vllm_reject',
        tasks: [
          {
            nodeId: 'node_vllm_01',
            title: '私有 vLLM 通道任务',
            readOnly: true,
            executionMode: 'n1x_vllm',
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'S2_NON_BYOK_MODE_REJECTED',
    });

    // 5. Sub-graph > 8 nodes rejected
    const nineNodes = Array.from({ length: 9 }, (_, i) => ({
      nodeId: `node_ro_${i + 1}`,
      title: `只读核验 ${i + 1}`,
      readOnly: true,
      executionMode: 'byok' as const,
      sideEffectKind: 'none' as const,
    }));

    await expect(
      scheduler.executeSubGraph({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_over_8_reject',
        tasks: nineNodes,
      }),
    ).rejects.toThrow(S2SubGraphLimitError);
  });

  it('US-094: supports live urgent read-only BYOK insertion ahead of queued tasks while preserving active slot fences and rejecting write urgent tasks', async () => {
    const scheduler = new DualSlotS2Scheduler();
    let urgentInserted = false;

    // Reject write urgent task directly
    expect(() =>
      scheduler.insertUrgentTask({
        nodeId: 'urgent_write_bad',
        title: '非法紧急写任务',
        readOnly: false,
        executionMode: 'byok',
      }),
    ).toThrow(S2EligibilityError);

    const report = await scheduler.executeSubGraph({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_urgent_insert',
      tasks: [
        {
          nodeId: 'normal_1',
          title: '常规核验 1',
          readOnly: true,
          executionMode: 'byok',
          execute: async (ctx) => {
            await sleep(15);
            if (!urgentInserted) {
              urgentInserted = true;
              scheduler.insertUrgentTask({
                nodeId: 'urgent_priority_01',
                title: '紧急插队只读核验',
                readOnly: true,
                executionMode: 'byok',
                workDurationMs: 25,
              });
            }
            ctx.assertFenceValid();
            await sleep(25);
          },
        },
        {
          nodeId: 'normal_2',
          title: '常规核验 2',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 45,
        },
        {
          nodeId: 'normal_3',
          title: '常规核验 3',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 25,
        },
        {
          nodeId: 'normal_4',
          title: '常规核验 4',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 25,
        },
      ],
    });

    expect(report.peakObservedConcurrency).toBe(2);
    expect(report.urgentInsertedNodeIds).toContain('urgent_priority_01');
    // urgent_priority_01 MUST start before normal_3 and normal_4
    const urgentIdx = report.executionOrderNodeIds.indexOf('urgent_priority_01');
    const normal3Idx = report.executionOrderNodeIds.indexOf('normal_3');
    const normal4Idx = report.executionOrderNodeIds.indexOf('normal_4');
    expect(urgentIdx).toBeGreaterThanOrEqual(2);
    expect(urgentIdx).toBeLessThan(normal3Idx);
    expect(urgentIdx).toBeLessThan(normal4Idx);

    // Every slot fence must be strictly unique & monotonically assigned
    const fences = report.slotExecutions.map((r) => r.slotFence);
    expect(new Set(fences).size).toBe(fences.length);
  });

  it('US-094: automatically downgrades safely to S1 on control-plane revocation and rejects stale slot fence writeback', async () => {
    const controlMemory = createControlEpochMemory(64, 1);
    setControlHealthSync(controlMemory, CONTROL_HEALTH_OK);
    writeHeartbeatSync(controlMemory, Date.now());

    const scheduler = new DualSlotS2Scheduler();
    let capturedLeaseId = '';
    let capturedFence = 0;

    const report = await scheduler.executeSubGraph({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_revocation_downgrade',
      controlEpoch: 1,
      revocation: {
        controlMemory,
        partitionKey: `${TENANT_ID}:*`,
        expectedControlEpoch: 1,
        maxHeartbeatAgeMs: 5_000,
      },
      tasks: [
        {
          nodeId: 'rev_slot_1',
          title: '撤权前槽位 1',
          readOnly: true,
          executionMode: 'byok',
          execute: async (ctx) => {
            capturedLeaseId = ctx.leaseId;
            capturedFence = ctx.slotFence;
            await sleep(20);
            // Publish out-of-loop SharedArrayBuffer revocation mid-flight
            publishRevocationEpochAtomic(controlMemory, `${TENANT_ID}:*`, 2);
            await sleep(20);
          },
        },
        {
          nodeId: 'rev_slot_2',
          title: '撤权前槽位 2',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 45,
        },
        {
          nodeId: 'rev_queued_3',
          title: '撤权后不得启动的排队任务',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 20,
        },
      ],
    });

    expect(report.downgradedToS1).toBe(true);
    expect(report.effectiveMaxConcurrency).toBe(1);
    expect(report.status).toBe('aborted_revoked');
    expect(report.downgradeEvents[0]?.trigger).toBe('revocation');
    // Queued 3rd task must never have started after revocation
    expect(report.executionOrderNodeIds).not.toContain('rev_queued_3');

    // Late writeback from invalidated slot fence MUST throw S2StaleFenceError
    expect(() =>
      scheduler.assertValidSlotFence(capturedLeaseId, capturedFence),
    ).toThrow(S2StaleFenceError);

    expect(S2DualSlotRunSchema.parse(report.contractRun).status).toBe(
      'aborted_revoked',
    );
  });

  it('US-094: automatically downgrades safely to S1 on quota breach and finishes remaining tasks strictly serially', async () => {
    const scheduler = new DualSlotS2Scheduler();
    const report = await scheduler.executeSubGraph({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_quota_downgrade',
      quotaPolicy: {
        quotaCapCents: 12,
        alreadySpentCents: 0,
      },
      tasks: [
        {
          nodeId: 'quota_n1',
          title: '配额内任务 1',
          readOnly: true,
          executionMode: 'byok',
          estimatedCostCents: 6,
          workDurationMs: 25,
        },
        {
          nodeId: 'quota_n2',
          title: '配额内任务 2',
          readOnly: true,
          executionMode: 'byok',
          estimatedCostCents: 6,
          workDurationMs: 30,
        },
        {
          nodeId: 'quota_n3',
          title: '触发配额越界后串行任务 3',
          readOnly: true,
          executionMode: 'byok',
          estimatedCostCents: 4,
          workDurationMs: 25,
        },
        {
          nodeId: 'quota_n4',
          title: '降级后串行任务 4',
          readOnly: true,
          executionMode: 'byok',
          estimatedCostCents: 4,
          workDurationMs: 25,
        },
      ],
    });

    expect(report.downgradedToS1).toBe(true);
    expect(report.effectiveMaxConcurrency).toBe(1);
    expect(report.status).toBe('downgraded_s1_completed');
    expect(report.downgradeEvents[0]?.trigger).toBe('quota_breach');
    expect(report.postDowngradeMaxConcurrency).toBeLessThanOrEqual(1);

    // Post-downgrade tasks must have ZERO temporal overlap with each other
    const postDowngradeRecords = report.slotExecutions.filter(
      (r) => r.executedUnderMode === 'S1_downgraded',
    );
    expect(postDowngradeRecords.length).toBeGreaterThanOrEqual(2);
    expect(computeOverlapPairs(postDowngradeRecords)).toHaveLength(0);

    const contract = S2DualSlotRunSchema.parse(report.contractRun);
    expect(contract.downgradedToS1).toBe(true);
    expect(contract.downgradeReason).toBeTruthy();
    expect(contract.status).toBe('downgraded_s1_completed');
  });

  it('US-094: automatically downgrades safely to S1 on slot fault while preserving monotonic slot fencing', async () => {
    const scheduler = new DualSlotS2Scheduler();
    const report = await scheduler.executeSubGraph({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_fault_downgrade',
      tasks: [
        {
          nodeId: 'fault_n1',
          title: '注入故障槽位任务 1',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 20,
          injectFault: true,
        },
        {
          nodeId: 'fault_n2',
          title: '同组正常槽位任务 2',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 35,
        },
        {
          nodeId: 'fault_n3',
          title: '故障后降级 S1 串行任务 3',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 20,
        },
        {
          nodeId: 'fault_n4',
          title: '故障后降级 S1 串行任务 4',
          readOnly: true,
          executionMode: 'byok',
          workDurationMs: 20,
        },
      ],
    });

    expect(report.downgradedToS1).toBe(true);
    expect(report.effectiveMaxConcurrency).toBe(1);
    expect(report.status).toBe('downgraded_s1_completed');
    expect(report.downgradeEvents[0]?.trigger).toBe('fault');
    expect(report.postDowngradeMaxConcurrency).toBeLessThanOrEqual(1);

    const failedRecord = report.slotExecutions.find((r) => r.nodeId === 'fault_n1');
    expect(failedRecord?.status).toBe('failed');

    const postDowngradeRecords = report.slotExecutions.filter(
      (r) => r.executedUnderMode === 'S1_downgraded',
    );
    expect(postDowngradeRecords.length).toBe(2);
    expect(computeOverlapPairs(postDowngradeRecords)).toHaveLength(0);
    // All remaining tasks ran strictly on slot 1 after downgrade
    expect(postDowngradeRecords.every((r) => r.slotIndex === 1)).toBe(true);
  });

  it('US-095: partitions 122-item read-only checklist into 16 sub-graphs (15 x 8 + 1 x 2), strictly forbids autoChain, and requires explicit per-batch human approval', async () => {
    const items = createReadOnlyChecklistItems(122);
    expect(items).toHaveLength(122);

    // Hard rejection if caller attempts autoChain: true
    expect(() =>
      partitionChecklistIntoSubGraphs({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workGraphId: 'wg_s2_122_autochain_bad',
        items,
        autoChain: true,
      }),
    ).toThrow(S2AutoChainForbiddenError);

    // Valid deterministic partitioning of 122 items
    const plan = partitionChecklistIntoSubGraphs({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workGraphId: 'wg_s2_122_checklist',
      items,
      autoChain: false,
    });

    expect(plan.totalItems).toBe(122);
    expect(plan.maxNodesPerSubGraph).toBe(8);
    expect(plan.batchCount).toBe(16);
    expect(plan.batches).toHaveLength(16);
    expect(plan.autoChain).toBe(false);
    expect(plan.requireExplicitHumanApprovalPerBatch).toBe(true);

    // Exact shape: 15 batches of 8 + 1 batch of 2 = 122
    const sizes = plan.batches.map((b) => b.nodeCount);
    expect(sizes.slice(0, 15).every((n) => n === 8)).toBe(true);
    expect(sizes[15]).toBe(2);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(122);
    expect(plan.batches.every((b) => b.nodeCount <= 8 && b.autoChain === false)).toBe(true);
    expect(
      plan.batches.every(
        (b) => b.approvalStatus === 'pending_human_approval' && b.executed === false,
      ),
    ).toBe(true);

    const batch1 = plan.batches[0]!;
    const batch2 = plan.batches[1]!;

    // Cannot execute unapproved batch
    await expect(
      executeApprovedChecklistBatch({
        plan,
        batchId: batch1.batchId,
      }),
    ).rejects.toThrow(S2HumanApprovalRequiredError);

    // Cannot approve with autoChain: true
    expect(() =>
      approveChecklistSubGraphBatch(plan, {
        batchId: batch1.batchId,
        approverActorId: 'approver_a',
        autoChain: true,
      }),
    ).toThrow(S2AutoChainForbiddenError);

    // Explicitly approve ONLY batch 1
    const approvedPlan = approveChecklistSubGraphBatch(plan, {
      batchId: batch1.batchId,
      approverActorId: 'approver_a',
      approvalNote: '人工逐批核准第 1 子图（8 项只读 BYOK）',
    });

    expect(approvedPlan.batches[0]?.approvalStatus).toBe('approved_for_single_batch');
    expect(approvedPlan.batches[1]?.approvalStatus).toBe('pending_human_approval');

    // Cannot execute with autoChain: true
    await expect(
      executeApprovedChecklistBatch({
        plan: approvedPlan,
        batchId: batch1.batchId,
        autoChain: true,
      }),
    ).rejects.toThrow(S2AutoChainForbiddenError);

    // Execute approved batch 1 (8 items -> 4 dual-slot pairs!)
    const { updatedPlan, runReport } = await executeApprovedChecklistBatch({
      plan: approvedPlan,
      batchId: batch1.batchId,
      taskDurationMs: 25,
    });

    expect(runReport.subGraphNodeCount).toBe(8);
    expect(runReport.peakObservedConcurrency).toBe(2);
    expect(runReport.overlapPairs.length).toBeGreaterThanOrEqual(3);
    expect(runReport.threePairOverlapVerified).toBe(true);
    expect(updatedPlan.batches[0]?.executed).toBe(true);
    expect(updatedPlan.batches[0]?.executedRunId).toBe(runReport.runId);

    // ZERO automatic chaining: batches 2..16 remain unapproved and unexecuted!
    for (const remaining of updatedPlan.batches.slice(1)) {
      expect(remaining.approvalStatus).toBe('pending_human_approval');
      expect(remaining.executed).toBe(false);
      expect(remaining.executedRunId).toBeNull();
    }

    // Cannot execute batch 2 without fresh explicit human approval
    await expect(
      executeApprovedChecklistBatch({
        plan: updatedPlan,
        batchId: batch2.batchId,
      }),
    ).rejects.toThrow(S2HumanApprovalRequiredError);

    // Urgent insertion into 122-item checklist preserves completed batch 1 and keeps all batches <= 8 nodes
    const withUrgent = insertUrgentIntoChecklistPlan(updatedPlan, {
      itemId: 'chk_urgent_001',
      title: '紧急插队只读合规核查',
      readOnly: true,
      executionMode: 'byok',
    });

    expect(withUrgent.totalItems).toBe(123);
    expect(withUrgent.batches[0]?.executed).toBe(true);
    expect(withUrgent.batches[0]?.nodeCount).toBe(8);
    expect(withUrgent.batches[1]?.items[0]?.itemId).toBe('chk_urgent_001');
    expect(withUrgent.batches[1]?.items[0]?.priority).toBe('urgent');
    expect(withUrgent.batches.every((b) => b.nodeCount <= 8 && b.autoChain === false)).toBe(
      true,
    );
  });
});
