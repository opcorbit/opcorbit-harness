import { describe, expect, it } from 'vitest';
import {
  CollabS1Error,
  SingleActiveSlotError,
  approveSpecialistDelegation,
  cancelWorkPreservingHistory,
  commitTemporaryTeamS1,
  completeBranchWithVersionFence,
  completeWorkNode,
  confirmSteeringConstraint,
  createCollabS1Session,
  createIncidentTriageCollab,
  createManagedWorkGraph,
  dispatchNextInS1,
  evaluateIncidentTriageReadiness,
  failWorkNode,
  getActiveExecutionNodes,
  insertUrgentTaskS1,
  proposeSpecialistDelegation,
  recordPostRevokeArbitration,
  recordSteeringConstraint,
  registerDesignPrerequisiteGate,
  resolveDesignPrerequisiteGate,
  retryMissingOrFailedBranchesS1,
  reviseSingleBranchScope,
  setPlanOnlyMode,
  splitWorkBranches,
  tightenWorkGraphToPlanOnly,
} from '@/orchestration';

function buildBaseSession() {
  const managed = createManagedWorkGraph({
    workItemId: 'wi_w2s4_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    totalBudgetCapCents: 10000,
    nodes: [
      {
        nodeId: 'n1_plan',
        kind: 'plan_split',
        title: '拆解核心核查方案',
        dependsOnNodeIds: [],
        requiredForClosure: true,
        budgetCapCents: 500,
        status: 'completed',
        executionId: 'exec_seed_001',
      },
      {
        nodeId: 'n2_branch_a',
        kind: 'branch_execution',
        title: '分支 A：核对客户报价口径',
        dependsOnNodeIds: ['n1_plan'],
        requiredForClosure: true,
        budgetCapCents: 1500,
        status: 'queued',
        executionId: null,
      },
      {
        nodeId: 'n3_branch_b',
        kind: 'branch_execution',
        title: '分支 B：全年成本核算',
        dependsOnNodeIds: ['n1_plan'],
        requiredForClosure: true,
        budgetCapCents: 1500,
        status: 'queued',
        executionId: null,
      },
      {
        nodeId: 'n4_merge',
        kind: 'merge_synthesis',
        title: '汇总三分支综合方案',
        dependsOnNodeIds: ['n2_branch_a', 'n3_branch_b'],
        requiredForClosure: true,
        budgetCapCents: 1000,
        status: 'waiting_dependency',
        executionId: null,
      },
    ],
  });
  return createCollabS1Session(managed);
}

describe('Wave 2 Slot 4 — S1 Multi-Assistant Collaboration (US-072, 077, 079, 091, 092, 093, 096, 101, 151)', () => {
  it('US-072: supports branch split, cross-day steering timeline confirmation, and cancel without erasing history', () => {
    let session = buildBaseSession();

    // Split an extra sibling branch C
    session = splitWorkBranches(session, {
      actorId: 'approver_a',
      parentNodeId: 'n1_plan',
      branches: [
        {
          nodeId: 'n5_branch_c',
          title: '分支 C：交期风险核对',
          budgetCapCents: 1000,
          allowedMaterials: ['delivery_schedule_v1'],
        },
      ],
    });
    expect(session.managed.graph.nodes).toHaveLength(5);

    // Dispatch branch A so it is truthfully in-flight
    const d1 = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_run_001',
    });
    session = d1.session;
    expect(d1.dispatchedNodeId).toBe('n2_branch_a');

    // Cross-day steering: "只做比较，不要执行"
    session = recordSteeringConstraint(session, {
      actorId: 'approver_a',
      instruction: '只做比较，不要执行',
      enforcePlanOnly: true,
    });
    expect(session.steeringConstraints).toHaveLength(1);
    expect(session.planOnlyMode).toBe(true);
    // In-flight node n2_branch_a remains truthfully visible (never pretended undone)
    expect(
      session.managed.graph.nodes.find((n) => n.nodeId === 'n2_branch_a')
        ?.status,
    ).toBe('running');

    // Next day: confirm steering constraint
    const constraintId = session.steeringConstraints[0]!.constraintId;
    session = confirmSteeringConstraint(session, {
      constraintId,
      confirmerActorId: 'reviewer_b',
    });
    expect(session.steeringConstraints[0]!.confirmedByActorId).toBe('reviewer_b');

    // Cancel preserves timeline and in-flight/completed records without erasing history
    session = cancelWorkPreservingHistory(session, {
      actorId: 'approver_a',
      reason: '客户暂停项目，保留审阅记录',
    });
    expect(session.cancelled).toBe(true);
    expect(session.timeline.length).toBeGreaterThanOrEqual(4);
    expect(
      session.managed.graph.nodes.find((n) => n.nodeId === 'n1_plan')?.status,
    ).toBe('completed');
    expect(
      session.managed.graph.nodes.find((n) => n.nodeId === 'n3_branch_b')?.status,
    ).toBe('invalidated');
  });

  it('US-077: plan-only mode enforces ZERO execution side effects and specialist delegation enforces safety boundaries', () => {
    let session = buildBaseSession();
    session = setPlanOnlyMode(session, {
      enabled: true,
      actorId: 'approver_a',
      reason: '仅输出协作方案，不执行任何外部或计算动作',
    });

    expect(session.planOnlyMode).toBe(true);
    expect(session.executionSideEffectsCount).toBe(0);

    // Attempt to dispatch while in plan-only mode MUST fail with zero side effects
    expect(() =>
      dispatchNextInS1(session, {
        actorId: 'approver_a',
        executionId: 'exec_blocked_001',
      }),
    ).toThrow(CollabS1Error);
    expect(session.executionSideEffectsCount).toBe(0);

    // Valid specialist delegation proposal & approval
    const proposed = proposeSpecialistDelegation(session, {
      actorId: 'approver_a',
      parentBotId: 'bot_main_01',
      targetBotId: 'bot_finance_02',
      nodeId: 'n3_branch_b',
      goal: '按脱敏口径核对首月成本',
      allowedFields: ['sanitized_quote_v2', 'budget_limit'],
      budgetCapCents: 1500,
      deliverableFormat: 'markdown_table',
      destination: 'internal_workspace_only',
    });
    session = approveSpecialistDelegation(proposed.session, {
      delegationId: proposed.proposal.delegationId,
      approverActorId: 'approver_a',
    });
    expect(session.delegations[0]!.status).toBe('approved');
    expect(session.delegations[0]!.inheritsCreatorPrivileges).toBe(false);
    expect(session.delegations[0]!.sharesRawLoginState).toBe(false);

    // Reject circular delegation (bot_finance_02 -> bot_main_01)
    expect(() =>
      proposeSpecialistDelegation(session, {
        actorId: 'approver_a',
        parentBotId: 'bot_finance_02',
        targetBotId: 'bot_main_01',
        nodeId: 'n2_branch_a',
        goal: '循环委派回主助手',
        allowedFields: ['summary'],
        budgetCapCents: 500,
        deliverableFormat: 'text',
        destination: 'internal_workspace_only',
      }),
    ).toThrow(/Circular delegation/);

    // Reject privilege inheritance & raw login sharing & unavailable bot
    expect(() =>
      proposeSpecialistDelegation(session, {
        actorId: 'approver_a',
        parentBotId: 'bot_main_01',
        targetBotId: 'bot_ops_03',
        nodeId: 'n2_branch_a',
        goal: '越权继承',
        allowedFields: ['summary'],
        budgetCapCents: 500,
        deliverableFormat: 'text',
        destination: 'internal_workspace_only',
        inheritsCreatorPrivileges: true,
      }),
    ).toThrow(/MUST NEVER inherit creator privileges/);

    expect(() =>
      proposeSpecialistDelegation(session, {
        actorId: 'approver_a',
        parentBotId: 'bot_main_01',
        targetBotId: 'bot_ops_03',
        nodeId: 'n2_branch_a',
        goal: '共享登录态',
        allowedFields: ['summary'],
        budgetCapCents: 500,
        deliverableFormat: 'text',
        destination: 'internal_workspace_only',
        sharesRawLoginState: true,
      }),
    ).toThrow(/raw login cookies/);

    expect(() =>
      proposeSpecialistDelegation(session, {
        actorId: 'approver_a',
        parentBotId: 'bot_main_01',
        targetBotId: 'bot_offline_04',
        nodeId: 'n2_branch_a',
        goal: '离线子 Bot',
        allowedFields: ['summary'],
        budgetCapCents: 500,
        deliverableFormat: 'text',
        destination: 'internal_workspace_only',
        botAvailable: false,
      }),
    ).toThrow(/unavailable/);
  });

  it('US-079 & US-092: urgent task queues cleanly under S1 single-active slot and supersedes in-flight stale reviews without side effects', () => {
    let session = buildBaseSession();

    // Occupy S1 single-active slot with n2_branch_a
    const first = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_active_a',
    });
    session = first.session;
    expect(getActiveExecutionNodes(session.managed.graph)).toHaveLength(1);

    // Insert urgent prerequisite ("先补 US") blocking n2_branch_a (in-flight) & n3_branch_b (queued)
    const urgent = insertUrgentTaskS1(session, {
      actorId: 'approver_a',
      nodeId: 'n0_urgent_us',
      title: '先补核心 US 验收边界',
      dependsOnNodeIds: ['n1_plan'],
      blocksDownstreamNodeIds: ['n2_branch_a', 'n3_branch_b'],
      budgetCapCents: 400,
      reason: '架构评审前需先补齐 US 清单',
    });
    session = urgent.session;

    // Single-active slot invariant preserved (still 1 running; urgent queued behind active)
    expect(urgent.queuedBehindActiveNodeId).toBe('n2_branch_a');
    expect(getActiveExecutionNodes(session.managed.graph)).toHaveLength(1);
    expect(urgent.supersededInFlightNodeIds).toEqual(['n2_branch_a']);
    expect(session.branchResultTags['n2_branch_a']).toBe('in_flight_superseded');
    expect(session.branchResultTags['n3_branch_b']).toBe('stale_version');
    expect(session.executionSideEffectsCount).toBe(1); // Insertion itself caused ZERO side effects

    // Dispatching while n2_branch_a is running MUST fail with SingleActiveSlotError
    expect(() =>
      dispatchNextInS1(session, {
        actorId: 'approver_a',
        executionId: 'exec_double_run',
      }),
    ).toThrow(SingleActiveSlotError);

    // Once active node finishes, urgent node MUST be dispatched FIRST ahead of normal nodes
    session.managed = completeWorkNode(session.managed, 'n2_branch_a', {
      deliverableDigest: 'a'.repeat(64),
    });
    const nextDispatch = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_urgent_001',
    });
    expect(nextDispatch.dispatchedNodeId).toBe('n0_urgent_us');
    expect(getActiveExecutionNodes(nextDispatch.session.managed.graph)).toHaveLength(1);
  });

  it('US-091: partial failure retries ONLY missing/failed branches preserving passed branches, and enforces versioned D3->D4 design gate', () => {
    let session = buildBaseSession();

    // Complete branch A and fail branch B
    session = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_pass_a',
      preferredNodeId: 'n2_branch_a',
    }).session;
    session.managed = completeWorkNode(session.managed, 'n2_branch_a', {
      deliverableDigest: 'b'.repeat(64),
      sanitizedSummary: '分支 A 已通过',
    });
    session = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_fail_b',
      preferredNodeId: 'n3_branch_b',
    }).session;
    session.managed = failWorkNode(session.managed, 'n3_branch_b', 'missing_attachment');

    // Partial failure retry: ONLY n3_branch_b retried; n1_plan & n2_branch_a preserved untouched
    const retried = retryMissingOrFailedBranchesS1(session, {
      actorId: 'approver_a',
    });
    session = retried.session;
    expect(retried.result.retriedNodeIds).toEqual(['n3_branch_b']);
    expect(retried.result.preservedCompletedNodeIds).toEqual([
      'n1_plan',
      'n2_branch_a',
    ]);
    expect(session.managed.nodeMeta['n2_branch_a']?.deliverableDigest).toBe(
      'b'.repeat(64),
    );
    expect(
      session.managed.graph.nodes.find((n) => n.nodeId === 'n3_branch_b')?.status,
    ).toBe('queued');

    // Design prerequisite gate: wait for D4 over D3
    const reg = registerDesignPrerequisiteGate(session, {
      actorId: 'approver_a',
      designThreadId: 'thr_design_ux',
      requiredVersionLabel: 'D4',
      previousVersionLabel: 'D3',
      waitingForActorId: 'reviewer_b',
    });
    session = reg.session;

    // Vague "好了" without concrete version/sha8 MUST stay waiting
    const vague = resolveDesignPrerequisiteGate(session, {
      gateId: reg.gate.gateId,
      actorId: 'reviewer_b',
      approvedVersionLabel: null,
      approvedArtifactSha8: null,
      authorityValid: true,
    });
    expect(vague.satisfied).toBe(false);
    expect(vague.waitingReason).toContain('保持等待');

    // Superseded/wrong version D3 MUST stay waiting
    const stale = resolveDesignPrerequisiteGate(session, {
      gateId: reg.gate.gateId,
      actorId: 'reviewer_b',
      approvedVersionLabel: 'D3',
      approvedArtifactSha8: '12345678',
      authorityValid: true,
      supersededByNewerVersion: true,
    });
    expect(stale.satisfied).toBe(false);

    // Approved D4 satisfies gate with diff summary & ZERO auto paid execution
    const ok = resolveDesignPrerequisiteGate(session, {
      gateId: reg.gate.gateId,
      actorId: 'reviewer_b',
      approvedVersionLabel: 'D4',
      approvedArtifactSha8: '89abcdef',
      authorityValid: true,
      diffSummary: {
        changedOperations: ['更新工作台底部安全留白至 96px'],
        affectedUsIds: ['US-091', 'US-092'],
        gaps: [],
        unaffectedBranchIds: ['n2_branch_a'],
      },
      adoptedItems: ['更新工作台底部安全留白至 96px'],
    });
    expect(ok.satisfied).toBe(true);
    expect(ok.session.designGates[0]!.autoPaidExecutionTriggered).toBe(false);
    expect(ok.session.designGates[0]!.diffSummary?.affectedUsIds).toContain('US-091');
  });

  it('US-093, US-096, US-101: temporary team isolation, single-branch revision with version fence, and post-revoke arbitration', () => {
    let session = buildBaseSession();

    // US-093: Reject unauthorized bot or unauthorized sub-spawning
    expect(() =>
      commitTemporaryTeamS1(session, {
        actorId: 'approver_a',
        parentNodeId: 'n1_plan',
        members: [
          {
            nodeId: 'n6_unauth',
            botId: 'bot_rogue',
            title: '未授权助手',
            authorized: false,
            allowedMaterials: ['public_doc'],
            question: 'Q',
            deliverableFormat: 'md',
            modelLabel: 'N1X',
            destination: 'internal',
            requiredForClosure: false,
            budgetCapCents: 200,
          },
        ],
      }),
    ).toThrow(/not authorized/);

    const team = commitTemporaryTeamS1(session, {
      actorId: 'approver_a',
      parentNodeId: 'n1_plan',
      members: [
        {
          nodeId: 'n5_legal_opt',
          botId: 'bot_legal_01',
          title: '法务条款复核（可选）',
          authorized: true,
          allowedMaterials: ['contract_clause_only'],
          question: '检查免责条款',
          deliverableFormat: 'checklist',
          modelLabel: 'N1X-72B',
          destination: 'internal_workspace_only',
          requiredForClosure: false,
          budgetCapCents: 600,
        },
      ],
    });
    session = team.session;
    expect(team.teamPreview.optionalNodeIds).toEqual(['n5_legal_opt']);
    expect(session.branchScopedMaterials['n5_legal_opt']).toEqual([
      'contract_clause_only',
    ]);

    // US-096: Revise single branch B ("全年" -> "首月") without disturbing A or C; invalidate downstream merge
    const rev = reviseSingleBranchScope(session, {
      actorId: 'approver_a',
      nodeId: 'n3_branch_b',
      previousRequirement: '按全年口径测算',
      newRequirement: '改为仅测算首月口径',
    });
    session = rev.session;
    expect(rev.revision.branchVersion).toBe(2);
    expect(rev.revision.unaffectedSiblingNodeIds).toContain('n2_branch_a');
    expect(rev.revision.unaffectedSiblingNodeIds).toContain('n5_legal_opt');
    expect(rev.revision.invalidatedSynthesisNodeIds).toEqual(['n4_merge']);

    // Dispatch new branch B and verify stale v1 receipt is REJECTED while v2 receipt succeeds
    session = dispatchNextInS1(session, {
      actorId: 'approver_a',
      executionId: 'exec_b_v2',
      preferredNodeId: 'n3_branch_b',
    }).session;
    expect(() =>
      completeBranchWithVersionFence(session, {
        nodeId: 'n3_branch_b',
        branchVersion: 1,
        sanitizedSummary: '迟到的旧全年口径结果',
      }),
    ).toThrow(/Stale receipt/);

    session = completeBranchWithVersionFence(session, {
      nodeId: 'n3_branch_b',
      branchVersion: 2,
      sanitizedSummary: '新版首月口径结果',
    });
    expect(
      session.managed.graph.nodes.find((n) => n.nodeId === 'n3_branch_b')?.status,
    ).toBe('completed');

    // US-101: Post-tighten human arbitration records decision without auto-execution
    session.managed = tightenWorkGraphToPlanOnly(
      session.managed,
      '紧急收紧复核',
    );
    const arb = recordPostRevokeArbitration(session, {
      actorId: 'approver_a',
      action: 'resume_authorized_scope',
      targetNodeIds: ['n2_branch_a'],
      rationale: '确认授权边界无误，仅放行分支 A 排队等待人工触发',
    });
    expect(arb.decision.autoExecutionTriggered).toBe(false);
    expect(arb.session.arbitrations).toHaveLength(1);
    expect(arb.session.planOnlyMode).toBe(false);
  });

  it('US-151: multi-assistant read-only incident triage forbids mutating tools, preserves 2 valid receipts, retries only blocked branch, and links escalation', () => {
    // Reject mutating/external tool
    expect(() =>
      createIncidentTriageCollab({
        workItemId: 'wi_inc_bad',
        tenantId: 'tenant_synth_001',
        projectId: 'proj_synth_pilot_a',
        incidentCycleId: 'inc_pg_001',
        actorId: 'approver_a',
        totalBudgetCapCents: 3000,
        allowedReadOnlyTools: ['pg.read_stats', 'server.restart_service'],
        checks: [
          {
            nodeId: 'chk_1',
            title: '检查连接池',
            budgetCapCents: 500,
            allowedMaterials: ['pg_metrics'],
          },
        ],
      }),
    ).toThrow(/forbids mutating or external tool/);

    let session = createIncidentTriageCollab({
      workItemId: 'wi_inc_001',
      tenantId: 'tenant_synth_001',
      projectId: 'proj_synth_pilot_a',
      incidentCycleId: 'inc_pg_001',
      actorId: 'approver_a',
      totalBudgetCapCents: 3000,
      allowedReadOnlyTools: ['pg.read_stats', 'logs.tail_readonly', 'sandbox.health_read'],
      checks: [
        {
          nodeId: 'chk_1_pg',
          title: '只读排查数据库连接池水位',
          budgetCapCents: 800,
          allowedMaterials: ['pg_pool_metrics'],
        },
        {
          nodeId: 'chk_2_ctrl',
          title: '只读排查控制面心跳延迟',
          budgetCapCents: 800,
          allowedMaterials: ['ctrl_heartbeat_metrics'],
        },
        {
          nodeId: 'chk_3_vllm',
          title: '只读排查内网推理节点日志（缺权限受阻）',
          budgetCapCents: 800,
          allowedMaterials: ['vllm_readonly_summary'],
          missingPermissionReason: '缺少内网推理日志只读授权',
        },
      ],
      escalatedToRole: 'sme_owner',
      escalationDecisionNote: '已升级至负责人确认是否补签只读授权',
    });

    // Complete the 2 authorized diagnostic branches serially under S1
    for (const nodeId of ['chk_1_pg', 'chk_2_ctrl']) {
      session = dispatchNextInS1(session, {
        actorId: 'approver_a',
        executionId: `exec_${nodeId}`,
        preferredNodeId: nodeId,
      }).session;
      session.managed = completeWorkNode(session.managed, nodeId, {
        sanitizedSummary: `${nodeId} 有效只读回执`,
      });
    }

    // Cannot declare root cause located while chk_3_vllm is permission-blocked!
    const readinessBefore = evaluateIncidentTriageReadiness(session);
    expect(readinessBefore.completedBranchIds).toEqual(['chk_1_pg', 'chk_2_ctrl']);
    expect(readinessBefore.blockedBranchIds).toEqual(['chk_3_vllm']);
    expect(readinessBefore.canDeclareRootCauseLocated).toBe(false);
    expect(session.incidentLinkage?.diagnosticsReadOnly).toBe(true);
    expect(session.incidentLinkage?.autoRemediationForbidden).toBe(true);
    expect(session.incidentLinkage?.externalContactForbidden).toBe(true);
    expect(session.incidentLinkage?.escalatedToRole).toBe('sme_owner');

    // Retry ONLY the missing branch after fresh permission grant; 2 completed branches remain preserved
    const retried = retryMissingOrFailedBranchesS1(session, {
      actorId: 'approver_a',
    });
    expect(retried.result.retriedNodeIds).toEqual(['chk_3_vllm']);
    expect(retried.result.preservedCompletedNodeIds).toEqual([
      'chk_1_pg',
      'chk_2_ctrl',
    ]);

    session = dispatchNextInS1(retried.session, {
      actorId: 'approver_a',
      executionId: 'exec_chk_3_retry',
      preferredNodeId: 'chk_3_vllm',
    }).session;
    session.managed = completeWorkNode(session.managed, 'chk_3_vllm', {
      sanitizedSummary: '补齐只读回执：定位连接池配置上限',
    });

    const readinessAfter = evaluateIncidentTriageReadiness(session);
    expect(readinessAfter.canDeclareRootCauseLocated).toBe(true);
  });
});
