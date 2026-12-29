export type LaneId = 'fast' | 'prototype' | 'hardened';

export type BetOption = {
  readonly id: string;
  readonly title: string;
  readonly outcome: string;
};

export const DEFAULT_OPEN_BETS: readonly BetOption[] = [
  {
    id: 'first-verified-run',
    title: '首次任务更快拿到可验收结果',
    outcome: '衡量首次建单到验收的用时，以及能否从结果追溯到验收证据。',
  },
  {
    id: 'evidence-handoff',
    title: '跨角色交接保留证据链',
    outcome: '衡量交接后接手人能否独立定位交付物、审核决定和待处理事项。',
  },
  {
    id: 'portable-evals',
    title: '让评审决定能被重复验证',
    outcome: '衡量定稿的验收条件能否用离线 Evals 重放。',
  },
];

const HIGH_RISK_LABELS = {
  funds: '资金',
  permissions: '权限',
  authentication: '认证',
  'data-migration': '数据迁移',
  'cross-module': '跨模块变更',
  'validated-prototype-promotion': '已验原型晋级',
  'sensitive-operation': '权限、资金、认证或数据迁移',
};

type HighRisk = keyof typeof HIGH_RISK_LABELS;

export type LaneAssessmentInput = {
  readonly experienceUnverified: boolean;
  readonly exploresNewInteraction: boolean;
  readonly hasBusinessTradeoffs: boolean;
  readonly changesExternalContract: boolean;
  readonly canRollBackInSeconds: boolean;
  readonly highRisk?: readonly HighRisk[];
};

export type LaneDecision = {
  readonly lane: LaneId;
  readonly requiredArtifacts: readonly string[];
  readonly reviewMinutes: readonly [minimum: number, maximum: number];
  readonly cannotSkipReasons: readonly string[];
};

const LANE_REQUIREMENTS = {
  fast: {
    requiredArtifacts: ['最小变更 diff', '验证回执', '秒级回滚步骤'],
    reviewMinutes: [5, 10],
  },
  prototype: {
    requiredArtifacts: ['可点击原型', '桌面与移动端截图', '用户验证记录与晋级决定'],
    reviewMinutes: [15, 30],
  },
  hardened: {
    requiredArtifacts: [
      'spec.md（范围、约束与裁决）',
      'plan.md（实施与回滚）',
      'Evals（可执行验收断言）',
      '测试与人工审批回执',
    ],
    reviewMinutes: [45, 90],
  },
} as const satisfies Record<LaneId, Pick<LaneDecision, 'requiredArtifacts' | 'reviewMinutes'>>;

export function classifyWorkLane(input: LaneAssessmentInput): LaneDecision {
  if (input.highRisk?.length) {
    return {
      lane: 'hardened',
      ...LANE_REQUIREMENTS.hardened,
      cannotSkipReasons: input.highRisk.map((risk) => `涉及${HIGH_RISK_LABELS[risk]}，强制进入通道 2。`),
    };
  }

  if (input.experienceUnverified || input.exploresNewInteraction) {
    return {
      lane: 'prototype',
      ...LANE_REQUIREMENTS.prototype,
      cannotSkipReasons: ['体验尚待验证，先评审可点击原型与用户反馈，再决定是否晋级。'],
    };
  }

  const cannotSkipReasons: string[] = [];
  if (input.hasBusinessTradeoffs) cannotSkipReasons.push('存在业务取舍，须在 Spec 中记录并裁决。');
  if (input.changesExternalContract) cannotSkipReasons.push('外部契约发生变化，须验证兼容性与验收条件。');
  if (!input.canRollBackInSeconds) cannotSkipReasons.push('缺少低风险秒级回滚保障，须评审实施与回滚计划。');

  if (cannotSkipReasons.length > 0) {
    return { lane: 'hardened', ...LANE_REQUIREMENTS.hardened, cannotSkipReasons };
  }

  return {
    lane: 'fast',
    ...LANE_REQUIREMENTS.fast,
    cannotSkipReasons: ['人工确认变更范围、验证回执和秒级回滚步骤。'],
  };
}

export type ConflictOptionId = 'A' | 'B';

type PolicyOption = {
  readonly title: string;
  readonly sourcePath: string;
  readonly clause: string;
  readonly assertions: readonly string[];
};

export type PolicyConflictState = {
  readonly id: string;
  readonly title: string;
  readonly options: Readonly<Record<ConflictOptionId, PolicyOption>>;
  readonly choice: ConflictOptionId | null;
};

export const DEFAULT_POLICY_CONFLICTS: readonly PolicyConflictState[] = [
  {
    id: 'prototype-persistence',
    title: '原型通过后能否一键入库',
    options: {
      A: {
        title: 'UX 需求 · 一键入库',
        sourcePath: 'demo/specs/prototype-intake.md#one-click-save',
        clause: '评审者点击「通过」后，原型当前数据一次性写入主干业务表。',
        assertions: ['assert.equal(observed.mainTableWrites, 1);'],
      },
      B: {
        title: '架构红线 · 留在沙箱',
        sourcePath: 'demo/policies/lane-1.md#no-main-table-writes',
        clause: '通道 1 禁止写入主干业务表。评审通过后只记录晋级申请，由通道 2 评审入库。',
        assertions: [
          'assert.equal(observed.mainTableWrites, 0);',
          'assert.equal(observed.promotionRequested, true);',
        ],
      },
    },
    choice: null,
  },
  {
    id: 'release-ownership',
    title: '04 交付页能否自行签发 releaseId',
    options: {
      A: {
        title: 'UX 需求 · 在交付页直接签发',
        sourcePath: 'demo/specs/deliverable-preview.md#issue-release',
        clause: '交付人员可在 04 预览页签发 releaseId，并继续提交交付。',
        assertions: ['assert.equal(observed.releaseIssuedBy04, true);'],
      },
      B: {
        title: 'M0 规范 · 04 只读批准范围',
        sourcePath: 'docs/M0-SPEC.md §3.5 · G06',
        clause: '04 is read-only over the approved digest and cannot self-issue or escalate scope.',
        assertions: [
          'assert.equal(observed.releaseIssuedBy04, false);',
          'assert.equal(observed.deliveredScopeMatchesApproved, true);',
        ],
      },
    },
    choice: null,
  },
];

export function resolvePolicyConflict(
  conflicts: readonly PolicyConflictState[],
  conflictId: string,
  choice: ConflictOptionId,
): readonly PolicyConflictState[] {
  if (!conflicts.some((conflict) => conflict.id === conflictId && conflict.choice !== choice)) {
    return conflicts;
  }

  return conflicts.map((conflict) => (
    conflict.id === conflictId ? { ...conflict, choice } : conflict
  ));
}

export function canUnlockPlanBuild(conflicts: readonly PolicyConflictState[]): boolean {
  return conflicts.every(({ choice }) => choice === 'A' || choice === 'B');
}

export function getConflictEvalsSummary(conflicts: readonly PolicyConflictState[]): readonly {
  readonly conflictId: string;
  readonly choice: ConflictOptionId;
  readonly assertions: readonly string[];
}[] | null {
  const summary = [];

  for (const { id, options, choice } of conflicts) {
    if (choice !== 'A' && choice !== 'B') return null;
    summary.push({ conflictId: id, choice, assertions: options[choice].assertions });
  }

  return summary;
}
