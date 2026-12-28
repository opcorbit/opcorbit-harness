/**
 * Self-contained synthetic desktop fixtures mirrored from fixtures/v1/opportunities.json
 * and contracts/identity.ts (syntheticOnly=true, containsRealPii=false).
 */

export const INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

export type ExecutionMode = 'byos_internal_self_use' | 'byok' | 'n1x_vllm';

export type WorkspaceSection =
  | 'today'
  | 'opportunity'
  | 'assignment'
  | 'workboard'
  | 'inbox'
  | 'f04'
  | 'f05';

export interface TodayTaskItem {
  id: string;
  usRef: string;
  title: string;
  sourceBot: string;
  projectId: string;
  projectLabel: string;
  owner: string;
  category: 'missing_evidence' | 'pending_review' | 'approved_followup';
  statusLabel: string;
  nextStep: string;
  targetSection: WorkspaceSection;
  updatedAt: string;
}

export interface ScopedSearchRecord {
  id: string;
  title: string;
  kind: '任务' | 'Bot' | '交付稿';
  projectId: string;
  projectLabel: string;
  summary: string;
  targetSection: WorkspaceSection;
}

export interface OpportunityFixture {
  opportunityId: string;
  projectId: string;
  codeName: string;
  title: string;
  canaryMarker: string;
  evidenceVersion: number;
  policyEpoch: number;
  buyerVerified: boolean;
  sourceReadOnly: true;
  facts: Array<{
    factId: string;
    sourceTitle: string;
    observedDate: string;
    expired: boolean;
    category: string;
    statement: string;
    evidenceId: string;
  }>;
  conflicts: Array<{
    conflictId: string;
    topic: string;
    claimA: string;
    claimB: string;
    evidenceIds: string[];
  }>;
  missingEvidence: Array<{
    itemKey: string;
    description: string;
    blocksStage04Release: boolean;
  }>;
  nextSteps: string[];
  visibleRelease: {
    releaseId: string;
    serviceName: string;
    requiredInputs: string[];
    deliverableScope: string;
    approverId: string;
    evidenceVersion: number;
    policyEpoch: number;
    status: string;
  };
}

export interface WorkboardRunItem {
  runId: string;
  title: string;
  slot: 'S1-Active' | 'Queued';
  agent: string;
  opportunityId: string;
  executionMode: ExecutionMode;
  policyEpoch: number;
  status: 'running' | 'queued' | 'revoked';
  startedAt: string;
}

export interface InboxProjectionItem {
  id: string;
  severity: 'warn' | 'info' | 'good';
  title: string;
  source: string;
  opportunityId: string;
  detail: string;
  timestamp: string;
  actionLabel: string;
  targetSection: WorkspaceSection;
}

export const SYNTHETIC_TENANT = {
  tenantId: 'tenant_synth_001',
  displayName: '合成测试商贸有限公司',
  activeProjectId: 'proj_synth_pilot_a',
  activeProjectLabel: '项目甲 · 商机试点',
  actorId: 'approver_a',
  actorLabel: '合成负责人甲 (opportunity_approver)',
  authorizedProjectIds: ['proj_synth_pilot_a'],
} as const;

export const TODAY_TASKS: TodayTaskItem[] = [
  {
    id: 'todo_alpha_missing_01',
    usRef: 'US-002 / US-070',
    title: '合成商机 A：补齐买单人签认与 58,000 元报价冲突依据',
    sourceBot: '03 商机查证 Bot',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    owner: '合成负责人甲',
    category: 'missing_evidence',
    statusLabel: '待补证（阻塞 03→04）',
    nextStep: '打开 03 商机查证核对 V1/V2 报价差异，禁止在签认前签发外部承诺',
    targetSection: 'opportunity',
    updatedAt: '今天 09:15',
  },
  {
    id: 'todo_alpha_review_02',
    usRef: 'US-002 / F04',
    title: '合成商机 A 品牌单页 v2：内部复核、沙箱保存与 SHA-256 重开核验',
    sourceBot: '04 交付复核 Bot',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    owner: '合成复核人乙',
    category: 'pending_review',
    statusLabel: '待复核（仅限内部）',
    nextStep: '进入 F04 面板完成中文批注、受控写盘、关闭重置并重开逐字节核验',
    targetSection: 'f04',
    updatedAt: '今天 09:40',
  },
  {
    id: 'todo_alpha_approved_03',
    usRef: 'US-002',
    title: '合成电商运营核对服务 · 03→04 三字段内部许可 (rel_alpha_visible_001)',
    sourceBot: '主控平面签发器',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    owner: '合成负责人甲',
    category: 'approved_followup',
    statusLabel: '已核准 · 准备跟进',
    nextStep: '已绑定证据版本 v1 / 策略纪元 epoch 2，可供 04 阶段只读引用',
    targetSection: 'opportunity',
    updatedAt: '今天 08:00',
  },
];

/**
 * Includes both authorized (proj_synth_pilot_a) and unauthorized (proj_synth_pilot_b) records
 * to enforce and verify US-003 strict project-scope filtering.
 */
export const SCOPED_SEARCH_CORPUS: ScopedSearchRecord[] = [
  {
    id: 'sr_alpha_1',
    title: '合成商机 A · 电商运营试点（报价冲突核查）',
    kind: '任务',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    summary: '报价 V1 188,000 元与 V2 246,000 元冲突，待买单人签认。',
    targetSection: 'opportunity',
  },
  {
    id: 'sr_alpha_2',
    title: '03 商机查证 Bot · 证据只读核验器',
    kind: 'Bot',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    summary: '仅输出已证实事实、冲突项、缺口项与下一步，禁止虚构承诺。',
    targetSection: 'assignment',
  },
  {
    id: 'sr_alpha_3',
    title: 'brand-onepager-opp-alpha-v2.md（核准单页草稿）',
    kind: '交付稿',
    projectId: 'proj_synth_pilot_a',
    projectLabel: '项目甲 · 商机试点',
    summary: '受 F04 沙箱与 SHA-256 逐字节摘要保护，仅限内部保存复核。',
    targetSection: 'f04',
  },
  {
    id: 'sr_beta_unauthorized',
    title: '合成商机 B · 独立硬件对照项目（未授权项目乙）',
    kind: '任务',
    projectId: 'proj_synth_pilot_b',
    projectLabel: '项目乙 · 隔离对照',
    summary: 'SYNTH_BETA_CANARY_407B（当前成员无权检索此项）',
    targetSection: 'opportunity',
  },
];

export const OPPORTUNITIES: Record<'opp_alpha_001' | 'opp_beta_002', OpportunityFixture> = {
  opp_alpha_001: {
    opportunityId: 'opp_alpha_001',
    projectId: 'proj_synth_pilot_a',
    codeName: 'SYNTH-ALPHA',
    title: '合成商机 A · 电商运营试点',
    canaryMarker: 'SYNTH_ALPHA_CANARY_901A',
    evidenceVersion: 1,
    policyEpoch: 1,
    buyerVerified: false,
    sourceReadOnly: true,
    facts: [
      {
        factId: 'fact_alpha_01',
        sourceTitle: '合成旧版会议纪要（已过期）',
        observedDate: '2025-11-15',
        expired: true,
        category: '历史记录 · 已过期',
        statement: '2025-11-15 曾讨论初步意向演示窗口，该日期已过期且未约定正式签约或回款时间。',
        evidenceId: 'ev_alpha_expired_schedule',
      },
      {
        factId: 'fact_alpha_02',
        sourceTitle: '合成报价草案 V1',
        observedDate: '2026-12-10',
        expired: false,
        category: '台账摘录（未签认）',
        statement: '初版合成方案年费草案报价 188,000 元，仅含基础内部核对模块，未经买单人签认。',
        evidenceId: 'ev_alpha_quote_1',
      },
      {
        factId: 'fact_alpha_03',
        sourceTitle: '合成测试样机登记表',
        observedDate: '2026-12-20',
        expired: false,
        category: '仅内部测试样机',
        statement: '仅内部实验室留存 1 台测试设备；无客户收货签收记录，无吞吐或并发达标实测证据。',
        evidenceId: 'ev_alpha_device_test',
      },
    ],
    conflicts: [
      {
        conflictId: 'conf_alpha_quote',
        topic: '年度报价金额不一致（差额 58,000 元）',
        claimA: '合成报价草案 V1 记载 188,000 元/年',
        claimB: '合成报价草案 V2 记载 246,000 元/年（含私有化部署评估）',
        evidenceIds: ['ev_alpha_quote_1', 'ev_alpha_quote_2'],
      },
    ],
    missingEvidence: [
      {
        itemKey: 'buyer_signoff',
        description: '缺少实际买单人角色确认与预算签字依据',
        blocksStage04Release: true,
      },
      {
        itemKey: 'customer_device_receipt_and_capacity',
        description: '缺少客户设备签收凭证及吞吐/并发实测报告（禁止虚构承诺）',
        blocksStage04Release: false,
      },
    ],
    nextSteps: [
      '向客户确认实际买单人角色并补齐书面预算签认，消除 03→04 放行阻塞',
      '核对 V1 (188,000 元) 与 V2 (246,000 元) 报价口径差异并留存单一权威版本',
      '维持源台账只读状态，严禁在单页草稿中写入未经验证的收货或并发承诺',
    ],
    visibleRelease: {
      releaseId: 'rel_alpha_visible_001',
      serviceName: '合成电商运营核对服务',
      requiredInputs: ['脱敏台账摘要', '核对清单模板'],
      deliverableScope: '内部品牌单页草稿（不含报价与客户隐私）',
      approverId: 'approver_a',
      evidenceVersion: 1,
      policyEpoch: 1,
      status: 'active',
    },
  },
  opp_beta_002: {
    opportunityId: 'opp_beta_002',
    projectId: 'proj_synth_pilot_b',
    codeName: 'SYNTH-BETA',
    title: '合成商机 B · 独立硬件对照项目',
    canaryMarker: 'SYNTH_BETA_CANARY_407B',
    evidenceVersion: 1,
    policyEpoch: 1,
    buyerVerified: true,
    sourceReadOnly: true,
    facts: [
      {
        factId: 'fact_beta_01',
        sourceTitle: '合成商机 B 测试样机记录',
        observedDate: '2026-12-22',
        expired: false,
        category: '仅内部测试样机 · 隔离对照',
        statement: '仅确认内部测试样机到位，客户尚未收货，未进行并发压测；与商机 A 完全隔离。',
        evidenceId: 'ev_beta_device_test',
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
      '保持商机 B 与商机 A 严格隔离：商机 A 换证或撤权时商机 B 状态与许可不受影响',
      '待现场压测完成后补充吞吐实测证据，再评估后续阶段流转',
    ],
    visibleRelease: {
      releaseId: 'rel_beta_active_001',
      serviceName: '合成商机 B 独立硬件试点说明',
      requiredInputs: ['商机 B 脱敏规格摘要'],
      deliverableScope: '商机 B 独立内部单页（商机 A 换证或撤权时必须不受影响）',
      approverId: 'single_sme_owner',
      evidenceVersion: 1,
      policyEpoch: 1,
      status: 'active',
    },
  },
};

export const INITIAL_WORKBOARD_RUNS: WorkboardRunItem[] = [
  {
    runId: 'run_s1_alpha_0091',
    title: '03 商机查证证据核对与 04 内部单页渲染',
    slot: 'S1-Active',
    agent: '03/04 协作代理 · agy 本地通道',
    opportunityId: 'opp_alpha_001',
    executionMode: 'byos_internal_self_use',
    policyEpoch: 2,
    status: 'running',
    startedAt: '2026-12-27 09:38:12',
  },
  {
    runId: 'run_q_alpha_0092',
    title: '04 品牌单页 SHA-256 不可变入库与复核清单',
    slot: 'Queued',
    agent: '04 交付复核 Bot',
    opportunityId: 'opp_alpha_001',
    executionMode: 'byos_internal_self_use',
    policyEpoch: 2,
    status: 'queued',
    startedAt: '等待 S1 槽位释放',
  },
];

export const INITIAL_INBOX_ITEMS: InboxProjectionItem[] = [
  {
    id: 'inbox_01',
    severity: 'warn',
    title: '报价金额冲突待确认（opp_alpha_001）',
    source: '03 商机查证 Bot · 仅授权投影',
    opportunityId: 'opp_alpha_001',
    detail: '发现 V1 (188,000 元) 与 V2 (246,000 元) 冲突；已按 G05 省略非当前角色可见依赖计数。',
    timestamp: '09:16',
    actionLabel: '查看冲突证据',
    targetSection: 'opportunity',
  },
  {
    id: 'inbox_02',
    severity: 'info',
    title: '内部品牌单页 v2 已就绪，待桌面受控保存与重开核验',
    source: 'F04 不可变产物仓',
    opportunityId: 'opp_alpha_001',
    detail: 'releaseId rel_alpha_visible_001 (epoch 2) 已签发，仅允许内部沙箱保存并做逐字节摘要比对。',
    timestamp: '09:42',
    actionLabel: '进入 F04 核验',
    targetSection: 'f04',
  },
  {
    id: 'inbox_03',
    severity: 'good',
    title: 'F05 桌面最小权限配置自检通过',
    source: 'Tauri 2 安全基线',
    opportunityId: 'opp_alpha_001',
    detail: '仅放行 main 窗口与 3 个受控自定义命令，shell 与无限制文件系统权限已全部禁用。',
    timestamp: '09:45',
    actionLabel: '查看能力清单',
    targetSection: 'f05',
  },
];

export const F04_DEFAULT_FILENAME = 'brand-onepager-opp-alpha-v2.md';

export const F04_STALE_V1_DRAFT = `# 合成商机 A 品牌单页（旧稿 v1 · epoch 1 · 已作废）
- releaseId: rel_alpha_visible_001 (artifact_epoch: 1)
- 服务名称：合成电商运营核对服务
- 范围说明：初版草稿（未注明报价冲突与样机边界，已在 epoch 2 失效）`;

export function buildF04ApprovedV2Content(imeReviewNote: string): string {
  const cleanNote =
    imeReviewNote.trim() ||
    '【内部复核意见】核对合成商机A单页内容，确认无未核实报价与并发承诺，仅限内部保存。';
  return [
    '# 合成商机 A · 内部品牌单页（核准稿 v2 · epoch 2）',
    '- tenantId: tenant_synth_001 (合成测试商贸有限公司 · 仅合成测试数据)',
    '- opportunityId: opp_alpha_001 (SYNTH-ALPHA)',
    '- releaseId: rel_alpha_visible_001 · artifact_epoch: 2 · externalDistributionForbidden: true',
    '- 服务名称：合成电商运营核对服务',
    '- 所需输入：脱敏台账摘要、核对清单模板',
    '- 交付范围：内部品牌单页草稿（不含未签认报价、客户隐私及未实测并发承诺）',
    `- 中文复核批注：${cleanNote}`,
  ].join('\n');
}
