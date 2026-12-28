import { beforeEach, describe, expect, it } from 'vitest';
import {
  MigrationDrillError,
  MigrationDrillService,
  resetMigrationDrillService,
} from '@/orchestration/migration-drill';

const TENANT = 'tenant_synth_001';
const PROJ_A = 'proj_synth_pilot_a';
const NOW = '2026-12-28T09:00:00.000Z';

describe('W3-S1 Takeover, Readiness Assessment & Controlled Migration Rollback Drill (US-113, US-115, US-164)', () => {
  let service: MigrationDrillService;

  beforeEach(() => {
    service = resetMigrationDrillService();
  });

  it('US-113: takes over ONE already-stopped Orca task, blocks running/in-flight or duplicate registration, tags relayed vs verified conclusions & scopes new-side auth', () => {
    // 1. Running external tool -> MUST block (409)
    expect(() =>
      service.takeoverPausedTask({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceTool: 'orca',
        sourceTaskKey: 'orca_task_running_01',
        taskTitle: '仍在运行的旧任务',
        externalToolState: 'running',
        inFlightWorkCount: 1,
        fromActorId: 'operator_c',
        toActorId: 'approver_a',
        oldToolHandoffPoint: 'orca://session/s1#turn-4',
        conclusions: [],
        newSideAuthorizationGranted: true,
        authorizedScopeTask: '仅回答第二问',
      }),
    ).toThrowError(/EXTERNAL_TOOL_STILL_RUNNING|external tool state/i);

    // 2. Missing new-side separate authorization -> MUST block (403)
    expect(() =>
      service.takeoverPausedTask({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceTool: 'orca',
        sourceTaskKey: 'orca_task_stopped_01',
        taskTitle: '已停下的任务但无新端授权',
        externalToolState: 'stopped',
        inFlightWorkCount: 0,
        fromActorId: 'operator_c',
        toActorId: 'approver_a',
        oldToolHandoffPoint: 'orca://session/s1#turn-4',
        conclusions: [],
        newSideAuthorizationGranted: false,
        authorizedScopeTask: '仅回答第二问',
      }),
    ).toThrowError(/separate authorization/);

    // 3. Valid stopped task takeover -> single linked matter, epistemic tagging, traceable handoff point
    const { takeover } = service.takeoverPausedTask({
      takeoverId: 'tko_113_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      sourceTool: 'orca',
      sourceTaskKey: 'orca_task_stopped_01',
      taskTitle: '接手 Orca 已停下的报价复核任务',
      externalToolState: 'paused_confirmed_stopped',
      inFlightWorkCount: 0,
      fromActorId: 'operator_c',
      toActorId: 'approver_a',
      oldToolHandoffPoint: 'orca://session/s1#turn-4',
      conclusions: [
        {
          conclusionId: 'c1',
          text: '口头转述客户接受两期付款',
          epistemicStatus: 'relayed_unverified',
          evidenceRef: null,
        },
        {
          conclusionId: 'c2',
          text: '已核实首版报价表总额为 12.8 万元',
          epistemicStatus: 'verified_with_evidence',
          evidenceRef: 'art_quote_v1',
        },
      ],
      newSideAuthorizationGranted: true,
      authorizedScopeTask: '仅在新端独立完成第二问（核对税率条款）',
      now: NOW,
    });

    expect(takeover.linkedMatterCount).toBe(1);
    expect(takeover.relayedConclusionCount).toBe(1);
    expect(takeover.verifiedConclusionCount).toBe(1);
    expect(takeover.onlyExecuteScopedTask).toBe(true);
    expect(takeover.oldToolHandoffPoint).toBe('orca://session/s1#turn-4');
    expect(takeover.handoffRecord.rollbackSupported).toBe(true);

    // 4. Duplicate registration for same (orca, orca_task_stopped_01) -> MUST block with pointer to existing record
    try {
      service.takeoverPausedTask({
        tenantId: TENANT,
        projectId: PROJ_A,
        sourceTool: 'orca',
        sourceTaskKey: 'orca_task_stopped_01',
        taskTitle: '重复登记同一任务',
        externalToolState: 'stopped',
        inFlightWorkCount: 0,
        fromActorId: 'operator_c',
        toActorId: 'approver_a',
        oldToolHandoffPoint: 'orca://session/s1#turn-4',
        conclusions: [],
        newSideAuthorizationGranted: true,
        authorizedScopeTask: '仅回答第二问',
      });
      expect.unreachable('Expected duplicate takeover error');
    } catch (err) {
      expect(err).toBeInstanceOf(MigrationDrillError);
      expect((err as MigrationDrillError).code).toBe(
        'DUPLICATE_TAKEOVER_REGISTRATION',
      );
      expect((err as MigrationDrillError).details?.existingTakeoverId).toBe(
        'tko_113_01',
      );
    }

    // 5. Completion vs return-to-origin kept cleanly separate
    const returned = service.resolveTakeoverDisposition({
      takeoverId: 'tko_113_01',
      tenantId: TENANT,
      disposition: 'returned_to_original_tool',
      now: '2026-12-28T10:00:00.000Z',
    });
    expect(returned.takeover.disposition).toBe('returned_to_original_tool');
  });

  it('US-115: assesses per-category readiness (3/5 independent completion), traces return steps/blockers/minutes & only recommends migrating signed-off categories', () => {
    const { assessment } = service.assessCategoryMigrationReadiness({
      assessmentId: 'mra_115_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      actorId: 'approver_a',
      samples: [
        // Category 1: daily_brief_review -> 2/2 independently completed & signed off -> ELIGIBLE
        {
          sampleId: 's1',
          workCategory: 'daily_brief_review',
          title: '周一晨报复核',
          outcome: 'independently_completed',
          independentlySignedOff: true,
          returnStep: null,
          blockingReason: null,
          manualMinutesSpent: 8,
          inFlightOnOrigin: false,
        },
        {
          sampleId: 's2',
          workCategory: 'daily_brief_review',
          title: '周二晨报复核',
          outcome: 'independently_completed',
          independentlySignedOff: true,
          returnStep: null,
          blockingReason: null,
          manualMinutesSpent: 7,
          inFlightOnOrigin: false,
        },
        // Category 2: customer_quote_package -> 1 independent + 1 returned + 1 blocked -> RETAIN IN ORIGINAL TOOL
        {
          sampleId: 's3',
          workCategory: 'customer_quote_package',
          title: '客户甲报价单',
          outcome: 'independently_completed',
          independentlySignedOff: true,
          returnStep: null,
          blockingReason: null,
          manualMinutesSpent: 15,
          inFlightOnOrigin: false,
        },
        {
          sampleId: 's4',
          workCategory: 'customer_quote_package',
          title: '客户乙报价单',
          outcome: 'returned_to_origin',
          independentlySignedOff: false,
          returnStep: 'ERP 历史阶梯价查询需回流原工具',
          blockingReason: null,
          manualMinutesSpent: 25,
          inFlightOnOrigin: false,
        },
        {
          sampleId: 's5',
          workCategory: 'customer_quote_package',
          title: '客户丙报价单',
          outcome: 'blocked',
          independentlySignedOff: false,
          returnStep: null,
          blockingReason: '缺少法务模板签批授权',
          manualMinutesSpent: 12,
          inFlightOnOrigin: true,
        },
      ],
      now: NOW,
    });

    expect(assessment.totalSamples).toBe(5);
    expect(assessment.independentlyCompletedCount).toBe(3);
    expect(assessment.independentRatioLabel).toBe('3/5');
    expect(assessment.eligibleCategories).toEqual(['daily_brief_review']);
    expect(assessment.retainedOriginalToolCategories).toEqual([
      'customer_quote_package',
    ]);

    const quoteCat = assessment.categories.find(
      (c) => c.workCategory === 'customer_quote_package',
    )!;
    expect(quoteCat.returnedToOriginCount).toBe(1);
    expect(quoteCat.blockedCount).toBe(1);
    expect(quoteCat.totalManualMinutesSpent).toBe(52);
    expect(quoteCat.recommendation).toBe('retain_in_original_tool');
  });

  it('US-164: blocks takeover while old client running, requires stop-dispatch proof + separate approval, audits reverse rollback, and proves event E processed strictly ONCE across forward/reverse handover + crash restart replay', () => {
    // Rejects non-synthetic drill (422)
    expect(() =>
      service.createCategoryMigrationDrill({
        tenantId: TENANT,
        projectId: PROJ_A,
        workCategory: 'daily_brief_review',
        sourceTool: 'orca_legacy',
        actorId: 'approver_a',
        syntheticOnly: false,
        oldClientStillRunning: true,
        inFlightCleared: false,
      }),
    ).toThrowError(/syntheticOnly=true/);

    // 1. Initialize synthetic drill while old client is STILL running -> read-only sample mode
    const { drill: initDrill } = service.createCategoryMigrationDrill({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      projectId: PROJ_A,
      workCategory: 'daily_brief_review',
      sourceTool: 'orca_legacy',
      actorId: 'approver_a',
      syntheticOnly: true,
      oldClientStillRunning: true,
      inFlightCleared: false,
      initialStopWatermarkSeq: 100,
      initialPendingTodos: [
        { todoId: 'td_e', businessKey: 'E', title: '处理合成事件 E' },
        { todoId: 'td_f', businessKey: 'F', title: '待办事件 F（不可丢失）' },
      ],
      now: NOW,
    });
    expect(initDrill.readOnlySampleMode).toBe(true);
    expect(initDrill.activeOwnerSide).toBe('original_tool');
    expect(initDrill.generationEpoch).toBe(1);

    // 2. Old side processes event E once under generation 1
    const oldProc = service.processCategoryEvent({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'operator_c',
      side: 'original_tool',
      businessKey: 'E',
      expectedGenerationEpoch: 1,
      workOutcome: 'independently_completed',
      now: '2026-12-28T09:05:00.000Z',
    });
    expect(oldProc.processedNow).toBe(true);
    expect(oldProc.totalExecutionCountForKey).toBe(1);

    // 3. Old client still running -> takeover MUST be blocked (409)!
    expect(() =>
      service.approveTakeover({
        drillId: 'mdr_164_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        fromActorId: 'operator_c',
        reason: '尝试在旧端仍在运行时接手',
      }),
    ).toThrowError(/old client is still running/i);

    // Also new_workbench cannot process new event F while in read-only sample mode!
    expect(() =>
      service.processCategoryEvent({
        drillId: 'mdr_164_01',
        tenantId: TENANT,
        actorId: 'approver_a',
        side: 'new_workbench',
        businessKey: 'F',
        expectedGenerationEpoch: 1,
      }),
    ).toThrowError(/cannot process new event/);

    // 4. Record synthetic stop-dispatch proof (old trigger stopped + in-flight cleared + watermark 105)
    const stopped = service.recordStopDispatchProof({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      oldTriggerStopped: true,
      inFlightCleared: true,
      stopWatermarkSeq: 105,
      now: '2026-12-28T09:10:00.000Z',
    });
    expect(stopped.drill.stopProof?.oldTriggerStopped).toBe(true);
    expect(stopped.drill.stopProof?.inFlightCleared).toBe(true);
    // Still read-only until separate takeover approval!
    expect(stopped.drill.readOnlySampleMode).toBe(true);
    expect(stopped.drill.generationEpoch).toBe(1);

    // 5. Separate takeover approval -> atomically bumps generationEpoch 1 -> 2 & switches owner to new_workbench
    const takenOver = service.approveTakeover({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      fromActorId: 'operator_c',
      reason: '旧触发已停且在途已核清，批准工作台接手该类型',
      now: '2026-12-28T09:15:00.000Z',
    });
    expect(takenOver.drill.generationEpoch).toBe(2);
    expect(takenOver.drill.activeOwnerSide).toBe('new_workbench');
    expect(takenOver.drill.readOnlySampleMode).toBe(false);

    // Replay event E on new_workbench -> MUST dedupe cleanly, executionCount remains strictly 1!
    const replayOnNew = service.processCategoryEvent({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      side: 'new_workbench',
      businessKey: 'E',
      expectedGenerationEpoch: 2,
      now: '2026-12-28T09:16:00.000Z',
    });
    expect(replayOnNew.processedNow).toBe(false);
    expect(replayOnNew.deduped).toBe(true);
    expect(replayOnNew.totalExecutionCountForKey).toBe(1);

    // 6. Reverse rollback back to original tool -> generationEpoch 2 -> 3, fully audited, pending todo F preserved!
    const rolledBack = service.rollbackCategoryToOriginalTool({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      returnToActorId: 'operator_c',
      reason: '按演练计划执行受控反向回退至原工具',
      now: '2026-12-28T09:20:00.000Z',
    });
    expect(rolledBack.drill.generationEpoch).toBe(3);
    expect(rolledBack.drill.activeOwnerSide).toBe('original_tool');
    expect(rolledBack.drill.readOnlySampleMode).toBe(true);
    expect(rolledBack.drill.rollbackCount).toBe(1);
    expect(rolledBack.drill.rollbackAuditLog).toHaveLength(1);
    expect(
      rolledBack.drill.rollbackAuditLog[0]?.handoffRecord?.rollbackSupported,
    ).toBe(true);
    expect(
      rolledBack.drill.pendingTodos.find((t) => t.todoId === 'td_f')?.ownerSide,
    ).toBe('original_tool');

    // 7. Simulate crash/restart & replay E -> E remains executionCount === 1, pending todo F zero loss!
    const restarted = service.simulateCrashRestartAndReplay({
      drillId: 'mdr_164_01',
      tenantId: TENANT,
      actorId: 'approver_a',
      replayBusinessKeys: ['E'],
      now: '2026-12-28T09:25:00.000Z',
    });
    expect(restarted.replayedKeys).toEqual([
      {
        businessKey: 'E',
        processedNow: false,
        deduped: true,
        totalExecutionCountForKey: 1,
      },
    ]);
    expect(restarted.pendingTodosPreservedCount).toBe(1);
    expect(restarted.droppedTodosCount).toBe(0);
    expect(restarted.drill.processedEventsByBusinessKey['E']?.executionCount).toBe(
      1,
    );
    expect(
      restarted.drill.processedEventsByBusinessKey['E']?.dedupedReplayCount,
    ).toBe(2);
  });
});
