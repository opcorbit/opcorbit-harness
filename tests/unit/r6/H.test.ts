import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approveChecklistSubGraphBatch,
  executeApprovedChecklistBatch,
  insertUrgentIntoChecklistPlan,
  partitionChecklistIntoSubGraphs,
  type S2ChecklistItemInput,
  type S2ChecklistPartitionPlan,
  type S2ChecklistSubGraphBatch,
} from '@/dispatch/dual-slot-s2';

const actor = 'synthetic_approver';
const otherActor = 'synthetic_second_approver';

function readOnlyItem(itemId: string): S2ChecklistItemInput {
  return { itemId, title: itemId, readOnly: true, executionMode: 'byok' };
}

function fixture(width: number, batchCount: number) {
  const items = Array.from({ length: width * batchCount }, (_, i) =>
    readOnlyItem(`synthetic_item_${i + 1}`),
  );
  const plan = partitionChecklistIntoSubGraphs({
    planId: 'synthetic_r6h_plan',
    tenantId: 'synthetic_tenant',
    projectId: 'synthetic_project',
    workGraphId: 'synthetic_graph',
    maxNodesPerSubGraph: width,
    items,
  });
  return { plan, itemIds: items.map(({ itemId }) => itemId) };
}

function batchAt(plan: S2ChecklistPartitionPlan, index: number): S2ChecklistSubGraphBatch {
  const batch = plan.batches[index];
  if (!batch) throw new Error(`Missing fixture batch at index ${index}`);
  return batch;
}

function approve(plan: S2ChecklistPartitionPlan, batchId: string, approverActorId = actor) {
  return approveChecklistSubGraphBatch(plan, {
    batchId,
    approverActorId,
    approvalNote: 'Synthetic explicit approval',
  });
}

async function execute(
  plan: S2ChecklistPartitionPlan,
  batchId: string,
  assertNotRevoked?: () => void,
) {
  const result = executeApprovedChecklistBatch({
    plan,
    batchId,
    taskDurationMs: 3,
    revocation: { assertNotRevoked },
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  const settled = await result;
  if ('error' in settled) throw settled.error;
  return settled.value;
}

async function finish(plan: S2ChecklistPartitionPlan, batchId: string, expectedIds: string[]) {
  const before = plan.batches.find((batch) => batch.batchId === batchId);
  const { updatedPlan, runReport } = await execute(plan, batchId);
  expect(runReport.executionOrderNodeIds).toEqual(expectedIds);
  expect(runReport.slotExecutions).toHaveLength(expectedIds.length);
  expect(runReport.slotExecutions.every(({ status }) => status === 'completed')).toBe(true);
  expect(updatedPlan.version).toBe(plan.version + 1);
  expect(before).toMatchObject({ executed: false, executedRunId: null, executedAt: null });
  const completed = updatedPlan.batches.find((batch) => batch.batchId === batchId);
  expect(completed).toEqual({
    ...before,
    executed: true,
    executedRunId: runReport.runId,
    executedAt: updatedPlan.updatedAt,
  });
  expect(updatedPlan.batches.filter((batch) => batch.batchId !== batchId)).toEqual(
    plan.batches.filter((batch) => batch.batchId !== batchId),
  );
  return updatedPlan;
}

function terminalConflict(batch: S2ChecklistSubGraphBatch) {
  return {
    code: 'S2_BATCH_ALREADY_EXECUTED',
    status: 409,
    details: { batchId: batch.batchId, batchIndex: batch.batchIndex },
  };
}

async function expectReplayBlocked(plan: S2ChecklistPartitionPlan, batch: S2ChecklistSubGraphBatch) {
  let schedulerChecks = 0;
  await expect(execute(plan, batch.batchId, () => { schedulerChecks += 1; }))
    .rejects.toMatchObject(terminalConflict(batch));
  expect(schedulerChecks).toBe(0);
}

function expectReapprovalBlocked(plan: S2ChecklistPartitionPlan, batch: S2ChecklistSubGraphBatch) {
  expect(() => approve(plan, batch.batchId, otherActor))
    .toThrow(expect.objectContaining(terminalConflict(batch)));
}

async function expectPending(plan: S2ChecklistPartitionPlan, batchId: string) {
  await expect(execute(plan, batchId)).rejects.toMatchObject({
    status: 409,
    code: 'S2_HUMAN_APPROVAL_REQUIRED',
  });
}

function checkUrgentRebuild(
  plan: S2ChecklistPartitionPlan,
  completed: S2ChecklistSubGraphBatch,
  expectedIds: string[],
) {
  const pending = plan.batches.filter((batch) => !batch.executed);
  expect(plan.batches.filter((batch) => batch.executed)).toEqual([completed]);
  expect(new Set(plan.batches.map((batch) => batch.batchId)).size).toBe(plan.batchCount);
  expect(new Set(plan.batches.map((batch) => batch.batchIndex)).size).toBe(plan.batchCount);
  expect(plan.batchCount).toBe(1 + Math.ceil(expectedIds.length / 8));
  expect(plan.totalItems).toBe(completed.nodeCount + expectedIds.length);
  for (const batch of pending) {
    expect(batch).toMatchObject({
      autoChain: false,
      approvalStatus: 'pending_human_approval',
      approvedByActorId: null,
      approvedAt: null,
      approvalNote: null,
      executedRunId: null,
      executedAt: null,
    });
    expect(batch.nodeCount).toBe(batch.items.length);
    expect(batch.nodeCount).toBeGreaterThan(0);
    expect(batch.nodeCount).toBeLessThanOrEqual(8);
  }
  expect(pending.flatMap((batch) => batch.items.map(({ itemId }) => itemId))).toEqual(expectedIds);
  const next = pending[0];
  if (!next) throw new Error('Urgent insertion did not produce a pending batch');
  expect(next.items[0]).toMatchObject({ itemId: expectedIds[0], priority: 'urgent' });
  return next;
}

describe('R6H checklist batch transitions', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('executes the approved batch and requires explicit approval for the next batch', async () => {
    const { plan, itemIds } = fixture(2, 2);
    const first = batchAt(plan, 0);
    const next = batchAt(plan, 1);
    await expectPending(plan, first.batchId);
    const updated = await finish(approve(plan, first.batchId), first.batchId, itemIds.slice(0, 2));
    expect(batchAt(updated, 1)).toEqual(next);
    await expectPending(updated, next.batchId);
    await finish(approve(updated, next.batchId), next.batchId, itemIds.slice(2));
  });

  it('executes newly approved urgent work after the original next-batch approval is reset', async () => {
    const { plan, itemIds } = fixture(8, 2);
    const first = batchAt(plan, 0);
    const next = batchAt(plan, 1);
    const bothApproved = approve(approve(plan, first.batchId), next.batchId);
    const updated = await finish(bothApproved, first.batchId, itemIds.slice(0, 8));
    const inserted = insertUrgentIntoChecklistPlan(updated, readOnlyItem('urgent_one'));
    const pendingIds = ['urgent_one', ...itemIds.slice(8)];
    const rebuilt = checkUrgentRebuild(inserted, batchAt(updated, 0), pendingIds);
    expect(rebuilt.batchId).toBe(next.batchId);
    expect(rebuilt.batchDigestSha256).not.toBe(next.batchDigestSha256);
    await expectPending(inserted, rebuilt.batchId);
    await finish(approve(inserted, rebuilt.batchId), rebuilt.batchId, pendingIds.slice(0, 8));
  });

  it('rejects execution replay from updatedPlan before starting the scheduler', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId } = batchAt(plan, 0);
    const updated = await finish(approve(plan, batchId), batchId, itemIds);
    await expectReplayBlocked(updated, batchAt(updated, 0));
  });

  it('rejects reapproval from updatedPlan with its original approval and run attached', async () => {
    const { plan, itemIds } = fixture(1, 1);
    const { batchId } = batchAt(plan, 0);
    const updated = await finish(approve(plan, batchId), batchId, itemIds);
    const completed = batchAt(updated, 0);
    expectReapprovalBlocked(updated, completed);
    expect(completed).toMatchObject({ executed: true, approvedByActorId: actor });
  });

  it('assigns urgent work a free batch ID after a later batch completes first', async () => {
    const { plan, itemIds } = fixture(2, 2);
    const { batchId } = batchAt(plan, 1);
    const updated = await finish(approve(plan, batchId), batchId, itemIds.slice(2));
    const inserted = insertUrgentIntoChecklistPlan(updated, readOnlyItem('urgent_one'));
    const completed = batchAt(updated, 1);
    const pendingIds = ['urgent_one', ...itemIds.slice(0, 2)];
    const next = checkUrgentRebuild(inserted, completed, pendingIds);
    await expectReplayBlocked(inserted, completed);
    await finish(approve(inserted, next.batchId), next.batchId, pendingIds);
  });

  it('verifies 1024 distinct deterministic batch state scenarios', async () => {
    const workflows = [
      'replay',
      'reapprove',
      'reload-terminal',
      'pending-sibling',
      'preapproved-sibling',
      'insert-urgent',
      'insert-after-approval',
      'insert-twice',
    ] as const;
    const seen = new Set<string>();

    for (const width of [1, 2, 3, 4, 5, 6, 7, 8]) {
      for (const batchCount of [4, 5, 6, 7]) {
        for (const completedIndex of [0, 1, 2, batchCount - 1]) {
          for (const workflow of workflows) {
            const key = JSON.stringify({ width, batchCount, completedIndex, workflow });
            expect(seen.has(key), key).toBe(false);
            seen.add(key);

            const { plan, itemIds } = fixture(width, batchCount);
            const { batchId } = batchAt(plan, completedIndex);
            const siblingIndex = completedIndex === 0 ? 1 : 0;
            const sibling = batchAt(plan, siblingIndex);
            let ready = approve(plan, batchId);
            if (workflow === 'preapproved-sibling' || workflow === 'insert-after-approval') {
              ready = approve(ready, sibling.batchId);
            }
            const completedOffset = completedIndex * width;
            const completedIds = itemIds.slice(completedOffset, completedOffset + width);
            const updated = await finish(ready, batchId, completedIds);
            const completed = batchAt(updated, completedIndex);

            switch (workflow) {
              case 'replay':
                await expectReplayBlocked(updated, completed);
                break;
              case 'reapprove':
                expectReapprovalBlocked(updated, completed);
                break;
              case 'reload-terminal': {
                const reloaded: S2ChecklistPartitionPlan = JSON.parse(JSON.stringify(updated));
                await expectReplayBlocked(reloaded, completed);
                expectReapprovalBlocked(reloaded, completed);
                break;
              }
              case 'pending-sibling':
                await expectPending(updated, sibling.batchId);
                await finish(
                  approve(updated, sibling.batchId),
                  sibling.batchId,
                  itemIds.slice(siblingIndex * width, (siblingIndex + 1) * width),
                );
                break;
              case 'preapproved-sibling':
                expect(batchAt(updated, siblingIndex)).toEqual(batchAt(ready, siblingIndex));
                await finish(
                  updated,
                  sibling.batchId,
                  itemIds.slice(siblingIndex * width, (siblingIndex + 1) * width),
                );
                break;
              default: {
                const pendingIds = [
                  'urgent_one',
                  ...itemIds.slice(0, completedOffset),
                  ...itemIds.slice(completedOffset + width),
                ];
                let inserted = insertUrgentIntoChecklistPlan(updated, readOnlyItem('urgent_one'));
                let next = checkUrgentRebuild(inserted, completed, pendingIds);
                if (workflow === 'insert-twice') {
                  await expectPending(inserted, next.batchId);
                  inserted = insertUrgentIntoChecklistPlan(
                    approve(inserted, next.batchId),
                    readOnlyItem('urgent_two'),
                  );
                  pendingIds.unshift('urgent_two');
                  next = checkUrgentRebuild(inserted, completed, pendingIds);
                }
                await expectReplayBlocked(inserted, completed);
                expectReapprovalBlocked(inserted, completed);
                await expectPending(inserted, next.batchId);
                await finish(
                  approve(inserted, next.batchId, otherActor),
                  next.batchId,
                  pendingIds.slice(0, 8),
                );
              }
            }
          }
        }
      }
    }

    expect(seen.size).toBe(1024);
    console.log(`R6H_CASES=${seen.size}`);
  }, 30_000);
});

describe('R6H same approval object execution claims', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('schedules at most one execution when the same approved two-item batch is invoked twice', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId, batchIndex } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const firstCheck = vi.fn();
    const duplicateCheck = vi.fn();

    const attempts = Promise.allSettled([
      executeApprovedChecklistBatch({
        plan: approved, batchId, taskDurationMs: 1, revocation: { assertNotRevoked: firstCheck },
      }),
      executeApprovedChecklistBatch({
        plan: approved, batchId, taskDurationMs: 1, revocation: { assertNotRevoked: duplicateCheck },
      }),
    ]);
    await vi.runAllTimersAsync();
    const [first, duplicate] = await attempts;

    const executedRunIds = [first, duplicate].flatMap((result) =>
      result.status === 'fulfilled' ? [batchAt(result.value.updatedPlan, 0).executedRunId] : [],
    );
    expect(executedRunIds).toHaveLength(1);
    expect(first).toMatchObject({
      status: 'fulfilled',
      value: { runReport: { executionOrderNodeIds: itemIds } },
    });
    expect(duplicate).toMatchObject({
      status: 'rejected',
      reason: {
        status: 409,
        code: 'S2_BATCH_EXECUTION_IN_PROGRESS',
        details: { batchId, batchIndex },
      },
    });
    expect(firstCheck).toHaveBeenCalled();
    expect(duplicateCheck).not.toHaveBeenCalled();
  });

  it('rejects replay through the old approval object after the run settles', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    await finish(approved, batchId, itemIds);
    const oldBatch = batchAt(approved, 0);
    expect(oldBatch.executed).toBe(false);
    await expectReplayBlocked(approved, oldBatch);
    expectReapprovalBlocked(approved, oldBatch);
  });

  it('rejects a new approval of the same object while the batch is running', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId, batchIndex } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const running = executeApprovedChecklistBatch({ plan: approved, batchId, taskDurationMs: 1 });
    const reapproval = Promise.resolve().then(() => approve(approved, batchId, otherActor));
    const attempts = Promise.allSettled([running, reapproval]);
    await vi.runAllTimersAsync();
    const [execution, result] = await attempts;

    expect(execution).toMatchObject({
      status: 'fulfilled',
      value: { runReport: { executionOrderNodeIds: itemIds } },
    });
    expect(result).toMatchObject({
      status: 'rejected',
      reason: {
        status: 409,
        code: 'S2_BATCH_EXECUTION_IN_PROGRESS',
        details: { batchId, batchIndex },
      },
    });
  });

  it('shares a claim across plans retaining the batch reference and isolates independent same-ID plans', async () => {
    const { plan, itemIds } = fixture(2, 2);
    const { batchId } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const derived = approve(approved, batchAt(approved, 1).batchId);
    const independent = approve(fixture(2, 2).plan, batchId);
    expect(derived.planId).toBe(independent.planId);
    expect(batchAt(derived, 0)).toBe(batchAt(approved, 0));
    expect(batchAt(independent, 0)).not.toBe(batchAt(approved, 0));

    const attempts = Promise.allSettled([
      executeApprovedChecklistBatch({ plan: approved, batchId, taskDurationMs: 1 }),
      executeApprovedChecklistBatch({ plan: derived, batchId, taskDurationMs: 1 }),
      executeApprovedChecklistBatch({ plan: independent, batchId, taskDurationMs: 1 }),
    ]);
    await vi.runAllTimersAsync();
    const [first, shared, separate] = await attempts;
    expect(shared).toMatchObject({
      status: 'rejected',
      reason: { code: 'S2_BATCH_EXECUTION_IN_PROGRESS' },
    });
    expect(first.status).toBe('fulfilled');
    expect(separate.status).toBe('fulfilled');
    if (first.status === 'fulfilled' && separate.status === 'fulfilled') {
      expect(first.value.runReport.runId).not.toBe(separate.value.runReport.runId);
      expect(first.value.runReport.executionOrderNodeIds).toEqual(itemIds.slice(0, 2));
      expect(separate.value.runReport.executionOrderNodeIds).toEqual(itemIds.slice(0, 2));
    }
  });

  it('releases a claim when the scheduler throws and permits an explicit retry of the same object', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const failure = new Error('Synthetic quota read failure before scheduling');
    const check = vi.fn();

    await expect(executeApprovedChecklistBatch({
      plan: approved,
      batchId,
      taskDurationMs: 1,
      quotaPolicy: {
        quotaCapCents: 100,
        get alreadySpentCents(): number {
          throw failure;
        },
      },
      revocation: { assertNotRevoked: check },
    })).rejects.toBe(failure);
    expect(check).not.toHaveBeenCalled();
    await finish(approved, batchId, itemIds);
  });

  it('holds the claim until a launched slot settles after the scheduler throws', async () => {
    const { plan, itemIds } = fixture(2, 1);
    const { batchId } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const failure = new Error('Synthetic quota read failure after one slot starts');
    let quotaReads = 0;
    let originalRejected = false;
    let originalSlotSettled = false;

    const original = executeApprovedChecklistBatch({
      plan: approved,
      batchId,
      taskDurationMs: 25,
      quotaPolicy: {
        get quotaCapCents(): number {
          quotaReads += 1;
          if (quotaReads === 2) throw failure;
          return 100;
        },
      },
      revocation: {
        assertNotRevoked() {
          if (quotaReads === 2) originalSlotSettled = true;
        },
      },
    }).then(
      () => null,
      (error: unknown) => {
        originalRejected = true;
        return { error, originalSlotSettled };
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(quotaReads).toBe(2);
    expect(originalSlotSettled).toBe(false);
    const rejectedBeforeDrain = originalRejected;
    const duplicateCheck = vi.fn();
    const duplicate = Promise.allSettled([executeApprovedChecklistBatch({
      plan: approved,
      batchId,
      taskDurationMs: 1,
      revocation: { assertNotRevoked: duplicateCheck },
    })]);

    await vi.runAllTimersAsync();
    expect(rejectedBeforeDrain).toBe(false);
    expect(await original).toEqual({ error: failure, originalSlotSettled: true });
    expect(await duplicate).toMatchObject([{
      status: 'rejected',
      reason: { code: 'S2_BATCH_EXECUTION_IN_PROGRESS' },
    }]);
    expect(duplicateCheck).not.toHaveBeenCalled();
    await finish(approved, batchId, itemIds);
  });

  it('retains the claim for an aborted run returned as a settled report', async () => {
    const { plan } = fixture(2, 1);
    const { batchId } = batchAt(plan, 0);
    const approved = approve(plan, batchId);
    const { updatedPlan, runReport } = await execute(approved, batchId, () => {
      throw new Error('Synthetic revocation before task startup');
    });
    expect(runReport).toMatchObject({ status: 'aborted_revoked', slotExecutions: [] });
    expect(batchAt(updatedPlan, 0)).toMatchObject({ executed: true, executedRunId: runReport.runId });
    await expectReplayBlocked(approved, batchAt(approved, 0));
  });
});
