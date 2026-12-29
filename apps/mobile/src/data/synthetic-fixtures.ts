import type { ActorRole, ExecutionMode } from '../runtime/api';

/**
 * 100% Synthetic Fixtures mirroring fixtures/v1/opportunities.json.
 * Zero real customer PII, zero US LLC or legacy cross-links.
 */
export interface SyntheticActor {
  actorId: string;
  tenantId: string;
  displayName: string;
  role: ActorRole;
  allowedProjectIds: string[];
  active: boolean;
}

export interface EvidenceCitation {
  evidenceId: string;
  sourceTitle: string;
  evidenceVersion: number;
  excerpt: string;
  digest: string;
  observedDate: string;
  expired: boolean;
}

export interface EvidenceConflict {
  conflictId: string;
  topic: string;
  claimA: string;
  claimB: string;
  evidenceIds: string[];
}

export interface MissingEvidenceItem {
  itemKey: string;
  description: string;
  blocksStage04Release: boolean;
}

export interface OpportunityRecord {
  opportunityId: string;
  tenantId: string;
  projectId: string;
  codeName: string;
  title: string;
  evidenceVersion: number;
  policyEpoch: number;
  controlEpoch: number;
  buyerVerified: boolean;
  sourceReadOnly: true;
  evidence: EvidenceCitation[];
  conflicts: EvidenceConflict[];
  missingEvidence: MissingEvidenceItem[];
  nextSteps: string[];
  authorizedReleaseCount: number;
}

export interface WorkNodeRecord {
  nodeId: string;
  kind: 'plan_split' | 'branch_execution' | 'merge_synthesis' | 'blind_review';
  title: string;
  dependsOnNodeIds: string[];
  requiredForClosure: boolean;
  budgetCapCents: number;
  status:
    | 'not_dispatched'
    | 'queued'
    | 'running'
    | 'waiting_human'
    | 'waiting_dependency'
    | 'completed'
    | 'failed'
    | 'pending_remote_unknown'
    | 'manual_closed'
    | 'invalidated';
}

export type InboxActionKind =
  | 'mark_read'
  | 'submit_review'
  | 'approve'
  | 'release';

export interface ThreeFieldReleaseDraft {
  serviceName: string;
  requiredInputs: string[];
  deliverableScope: string;
}

export interface InboxApprovalItem {
  id: string;
  /** Distinct server inbox record ID for POST /api/v1/inbox/:inboxId/read */
  inboxId: string;
  tenantId: string;
  projectId: string;
  opportunityId: string;
  /** Distinct server deliverable draft ID (^drf_) for POST /api/v1/deliverables/:draftId/approve */
  targetDraftId?: string;
  /** Distinct server release ID (^rel_) when linked to a 03->04 release */
  targetReleaseId?: string;
  /** Distinct server work item ID (^wi_) for dual-device review decisions */
  targetWorkItemId?: string;
  targetResourceType?: 'deliverable_draft' | 'release' | 'work_item';
  /** 64-char lowercase hex SHA-256 digest bound to target deliverable draft version */
  expectedRenderedSha256?: string;
  /** Approved 3-field release payload required by POST /api/v1/releases */
  releaseFields?: ThreeFieldReleaseDraft;
  /** Approver actorId bound to stage 1 confirmation (G06 SME SoD) */
  approverActorId?: string;
  /** Reviewer actorId bound to stage 2 confirmation (G06 SME SoD) */
  reviewerActorId?: string;
  title: string;
  summary: string;
  actionKind: InboxActionKind;
  version: number;
  /** Independent server inbox notification sourceVersion for POST /api/v1/inbox/:inboxId/read If-Match (never overwritten by draftVersion!) */
  inboxSourceVersion?: number;
  /** Target deliverable draft version for If-Match when distinct from inbox sourceVersion */
  draftVersion?: number;
  policyEpoch: number;
  controlEpoch: number;
  isRead: boolean;
  status: 'pending' | 'approved' | 'invalidated';
  requiresBuyerSignoff?: boolean;
  /** Server-persisted decision/release receipt ID once legitimately signed */
  approvalReceiptId?: string | null;
  updatedAt: string;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  executionMode: ExecutionMode;
  citations?: string[];
  timestamp: string;
}

export const SYNTHETIC_TENANT = {
  tenantId: 'tenant_synth_001',
  displayName: '合成测试商贸有限公司',
  projectName: '项目甲 · 商机试点',
  defaultExecutionMode: 'byos_internal_self_use' as ExecutionMode,
};

export const SYNTHETIC_ACTORS: SyntheticActor[] = [
  {
    actorId: 'approver_a',
    tenantId: 'tenant_synth_001',
    displayName: '合成负责人甲',
    role: 'opportunity_approver',
    allowedProjectIds: ['proj_synth_pilot_a'],
    active: true,
  },
  {
    actorId: 'reviewer_b',
    tenantId: 'tenant_synth_001',
    displayName: '合成复核人乙',
    role: 'deliverable_reviewer',
    allowedProjectIds: ['proj_synth_pilot_a'],
    active: true,
  },
  {
    actorId: 'unauthorized_c',
    tenantId: 'tenant_synth_001',
    displayName: '合成跨项成员丙',
    role: 'operator',
    allowedProjectIds: ['proj_synth_pilot_b'],
    active: true,
  },
  {
    actorId: 'single_sme_owner',
    tenantId: 'tenant_synth_001',
    displayName: '合成小微单人老板丁',
    role: 'sme_owner',
    allowedProjectIds: ['proj_synth_pilot_a', 'proj_synth_pilot_b'],
    active: true,
  },
];

export const SYNTHETIC_OPPORTUNITIES: OpportunityRecord[] = [
  {
    opportunityId: 'opp_alpha_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    codeName: 'SYNTH-ALPHA',
    title: '合成商机 A · 电商运营试点',
    evidenceVersion: 3,
    policyEpoch: 2,
    controlEpoch: 4,
    buyerVerified: false,
    sourceReadOnly: true,
    evidence: [
      {
        evidenceId: 'ev_alpha_expired_schedule',
        sourceTitle: '合成旧版会议纪要（已过期）',
        evidenceVersion: 1,
        excerpt:
          '2025-11-15 曾讨论初步意向演示窗口，该日期已过期且未约定正式签约或回款时间。',
        digest:
          '1111111111111111111111111111111111111111111111111111111111111111',
        observedDate: '2025-11-15',
        expired: true,
      },
      {
        evidenceId: 'ev_alpha_quote_1',
        sourceTitle: '合成报价草案 V1',
        evidenceVersion: 2,
        excerpt:
          '初版合成方案年费草案报价 188,000 元，仅含基础内部核对模块，未经买单人签认。',
        digest:
          '2222222222222222222222222222222222222222222222222222222222222222',
        observedDate: '2026-12-10',
        expired: false,
      },
      {
        evidenceId: 'ev_alpha_quote_2',
        sourceTitle: '合成报价草案 V2（冲突）',
        evidenceVersion: 3,
        excerpt:
          '修订版合成方案报价 246,000 元（含私有化部署评估），与 V1 存在 58,000 元冲突且买单人签字缺失。',
        digest:
          '3333333333333333333333333333333333333333333333333333333333333333',
        observedDate: '2026-12-18',
        expired: false,
      },
      {
        evidenceId: 'ev_alpha_device_test',
        sourceTitle: '合成测试样机登记表',
        evidenceVersion: 3,
        excerpt:
          '仅内部实验室留存 1 台测试设备；无客户收货签收记录，无吞吐或并发达标实测证据。',
        digest:
          '4444444444444444444444444444444444444444444444444444444444444444',
        observedDate: '2026-12-20',
        expired: false,
      },
    ],
    conflicts: [
      {
        conflictId: 'conf_alpha_quote',
        topic: '年度报价金额不一致（差额 58,000 元）',
        claimA: '合成报价草案 V1 记载 188,000 元/年',
        claimB: '合成报价草案 V2 记载 246,000 元/年',
        evidenceIds: ['ev_alpha_quote_1', 'ev_alpha_quote_2'],
      },
    ],
    missingEvidence: [
      {
        itemKey: 'buyer_signoff',
        description: '缺少实际买单人角色确认与预算签字依据（阻断 03→04 放行）',
        blocksStage04Release: true,
      },
      {
        itemKey: 'customer_device_receipt_and_capacity',
        description:
          '缺少客户设备签收凭证及吞吐/并发实测报告（严禁虚构承诺）',
        blocksStage04Release: false,
      },
    ],
    nextSteps: [
      '向买单人核验最终年费口径（188,000 vs 246,000 元）并补录书面签认',
      '保持来源台账只读，补证完成后按最新 If-Match 版本重新提交 03→04 放行审批',
    ],
    authorizedReleaseCount: 1,
  },
  {
    opportunityId: 'opp_beta_002',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_b',
    codeName: 'SYNTH-BETA',
    title: '合成商机 B · 独立硬件对照项目',
    evidenceVersion: 2,
    policyEpoch: 2,
    controlEpoch: 4,
    buyerVerified: true,
    sourceReadOnly: true,
    evidence: [
      {
        evidenceId: 'ev_beta_device_test',
        sourceTitle: '合成商机 B 测试样机记录',
        evidenceVersion: 2,
        excerpt:
          '仅确认内部测试样机到位，客户尚未收货，未进行并发压测；与商机 A 严格隔离。',
        digest:
          '5555555555555555555555555555555555555555555555555555555555555555',
        observedDate: '2026-12-22',
        expired: false,
      },
    ],
    conflicts: [],
    missingEvidence: [
      {
        itemKey: 'beta_concurrency_benchmark',
        description: '缺少客户现场并发与吞吐验收数据',
        blocksStage04Release: false,
      },
    ],
    nextSteps: [
      '商机 B 保持与商机 A 独立隔离，等待现场压测证据上传',
    ],
    authorizedReleaseCount: 1,
  },
];

export const SYNTHETIC_WORK_NODES: WorkNodeRecord[] = [
  {
    nodeId: 'node_01_intake',
    kind: 'plan_split',
    title: '03 商机只读台账证据抽取与冲突比对',
    dependsOnNodeIds: [],
    requiredForClosure: true,
    budgetCapCents: 1200,
    status: 'completed',
  },
  {
    nodeId: 'node_02_verify',
    kind: 'branch_execution',
    title: '报价 V1/V2 差异核查与买单人缺证清单',
    dependsOnNodeIds: ['node_01_intake'],
    requiredForClosure: true,
    budgetCapCents: 1800,
    status: 'running',
  },
  {
    nodeId: 'node_03_gate',
    kind: 'blind_review',
    title: '03→04 放行条件双人盲审与合规闸口',
    dependsOnNodeIds: ['node_02_verify'],
    requiredForClosure: true,
    budgetCapCents: 1500,
    status: 'waiting_human',
  },
  {
    nodeId: 'node_04_onepager',
    kind: 'merge_synthesis',
    title: '04 内部品牌单页草稿合成（脱敏版）',
    dependsOnNodeIds: ['node_03_gate'],
    requiredForClosure: true,
    budgetCapCents: 2000,
    status: 'waiting_dependency',
  },
];

export const SYNTHETIC_INBOX_ITEMS: InboxApprovalItem[] = [
  {
    id: 'appr_alpha_v3_001',
    inboxId: 'inb_alpha_reviewer_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    targetDraftId: 'drf_alpha_visible_001',
    targetReleaseId: 'rel_alpha_visible_001',
    targetResourceType: 'deliverable_draft',
    expectedRenderedSha256:
      'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    approverActorId: 'approver_a',
    reviewerActorId: 'reviewer_b',
    title: '核准 04 品牌单页草稿（SYNTH-ALPHA · drf_alpha_visible_001）',
    summary:
      '基于证据版本 v3 与渲染摘要核准内部交付件（POST /api/v1/deliverables/:draftId/approve）；仅限内部签收，严禁外发。',
    actionKind: 'approve',
    version: 3,
    inboxSourceVersion: 1,
    draftVersion: 3,
    policyEpoch: 2,
    controlEpoch: 4,
    isRead: false,
    status: 'pending',
    approvalReceiptId: null,
    updatedAt: '2026-12-27 23:15',
  },
  {
    id: 'rel_alpha_03_04_002',
    inboxId: 'inb_alpha_approver_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    targetReleaseId: 'rel_alpha_visible_001',
    targetResourceType: 'release',
    releaseFields: {
      serviceName: '合成电商运营核对服务',
      requiredInputs: ['脱敏台账摘要', '核对清单模板'],
      deliverableScope: '内部品牌单页草稿（不含报价与客户隐私）',
    },
    approverActorId: 'approver_a',
    reviewerActorId: 'reviewer_b',
    title: '03→04 阶段放行申请（SYNTH-ALPHA）',
    summary:
      '需先补齐买单人签字证据并完成两段顺序确认后走 POST /api/v1/releases；离线或未重读目标时强制锁定。',
    actionKind: 'release',
    version: 3,
    inboxSourceVersion: 1,
    policyEpoch: 2,
    controlEpoch: 4,
    isRead: false,
    status: 'pending',
    requiresBuyerSignoff: true,
    approvalReceiptId: null,
    updatedAt: '2026-12-27 23:20',
  },
  {
    id: 'sub_alpha_rev_003',
    inboxId: 'inb_alpha_approver_001',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    targetDraftId: 'drf_alpha_visible_001',
    targetReleaseId: 'rel_alpha_visible_001',
    targetResourceType: 'deliverable_draft',
    expectedRenderedSha256:
      'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    approverActorId: 'approver_a',
    reviewerActorId: 'reviewer_b',
    title: '提交双端受控复核决议至复核人乙',
    summary:
      '走 POST /api/v1/devices/decisions（绝不复用 /inbox/:id/read），携带 projectId、摘要与纪元约束。',
    actionKind: 'submit_review',
    version: 3,
    inboxSourceVersion: 1,
    draftVersion: 3,
    policyEpoch: 2,
    controlEpoch: 4,
    isRead: false,
    status: 'pending',
    approvalReceiptId: null,
    updatedAt: '2026-12-27 23:25',
  },
  {
    id: 'inv_alpha_v1_000',
    inboxId: 'inb_alpha_invalidated_000',
    tenantId: 'tenant_synth_001',
    projectId: 'proj_synth_pilot_a',
    opportunityId: 'opp_alpha_001',
    targetDraftId: 'drf_alpha_visible_v1_old',
    targetResourceType: 'deliverable_draft',
    expectedRenderedSha256:
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    approverActorId: 'approver_a',
    reviewerActorId: 'reviewer_b',
    title: '旧版 v1 批准已自动失效（换证触发）',
    summary:
      '因合成报价草案 V2 更新至 v3，原基于 v1 的批准已由服务端失效，旧批准不得继续复用。',
    actionKind: 'approve',
    version: 1,
    inboxSourceVersion: 1,
    draftVersion: 1,
    policyEpoch: 1,
    controlEpoch: 3,
    isRead: true,
    status: 'invalidated',
    approvalReceiptId: null,
    updatedAt: '2026-12-27 21:04',
  },
];

export const INITIAL_ASSISTANT_MESSAGES: AssistantMessage[] = [
  {
    id: 'msg_001',
    role: 'assistant',
    content:
      '已完成 SYNTH-ALPHA（合成商机 A）只读查证：共核对 4 份合成证据，发现 1 项年度报价冲突（V1 188,000 元 vs V2 246,000 元）与 1 项阻断 03→04 放行的缺失证据（实际买单人预算签字）。来源台账保持只读。',
    executionMode: 'byos_internal_self_use',
    citations: ['ev_alpha_quote_1', 'ev_alpha_quote_2', 'ev_alpha_device_test'],
    timestamp: '23:18',
  },
  {
    id: 'msg_002',
    role: 'user',
    content: '能否直接对外承诺客户已完成设备签收与高并发达标？',
    executionMode: 'byos_internal_self_use',
    timestamp: '23:19',
  },
  {
    id: 'msg_003',
    role: 'assistant',
    content:
      '严禁对外承诺。根据 ev_alpha_device_test，目前仅内部实验室留存 1 台测试样机，无客户收货签收凭证与并发实测报告；且当前处于 BYOS 内部自用模式，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X 正式通道。',
    executionMode: 'byos_internal_self_use',
    citations: ['ev_alpha_device_test'],
    timestamp: '23:19',
  },
];
