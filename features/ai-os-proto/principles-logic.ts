export type PrincipleId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type EvidenceEnv = 'real_runtime' | 'synthetic_mock';
export type CheckStatus = 'pass' | 'fail' | 'pending' | 'skipped';
export type CardVerdict = 'undecided' | 'approve' | 'reject' | 'revise';

export interface PrincipleEvidenceRow {
  readonly id: PrincipleId;
  readonly name: string;
  readonly title: string;
  readonly innerLoopStatus: CheckStatus;
  readonly outerLoopStatus: CheckStatus;
  readonly envType: EvidenceEnv;
  readonly redToGreenSummary: string;
  readonly missingEvidenceReason: string;
}

export interface SevenPrinciplesGate {
  eligibleForSwitch: boolean;
  innerPassCount: number;
  outerPassCount: number;
  mockOnlyCount: number;
  componentOnly: boolean;
  blockers: string[];
}

export interface CardReview {
  readonly verdict: CardVerdict;
  readonly note: string;
}

export const CHECK_STATUS_LABELS: Readonly<Record<CheckStatus, string>> = {
  pass: '通过',
  fail: '未通过',
  pending: '待验证',
  skipped: '已跳过',
};

const GREEN_DEMO_SCENARIO = {
  innerLoopStatus: 'pass',
  outerLoopStatus: 'pass',
  envType: 'real_runtime',
} as const;

// Scenario inputs for the prototype. They carry no real acceptance evidence.
export const DEFAULT_SEVEN_PRINCIPLES: readonly PrincipleEvidenceRow[] = [
  {
    id: 1,
    name: 'Poteto Pyramid',
    title: '倒金字塔',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '结论埋在过程里 → 先给结论，再列决定和证据。',
    missingEvidenceReason: '待补实际产物及独立审阅记录，确认读者能先看到结论。',
  },
  {
    id: 2,
    name: 'Code is Memory',
    title: '代码承载记忆',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '决策只留在对话中 → 代码与测试保留可复现的行为。',
    missingEvidenceReason: '待补对应提交、原始用例及干净检出的复跑记录。',
  },
  {
    id: 3,
    name: 'Shift Left',
    title: '问题左移',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '交付末期才暴露冲突 → 开工前检查规格、边界和失败路径。',
    missingEvidenceReason: '待补开工前发现冲突、关闭冲突及独立确认的记录。',
  },
  {
    id: 4,
    name: 'Verification-first',
    title: '验证优先',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '先实现再猜验收标准 → 先复现红灯，再实现并复跑成绿灯。',
    missingEvidenceReason: '待补同一条用例在修复前后可对照的执行输出。',
  },
  {
    id: 5,
    name: 'Inner / Outer Loop',
    title: '内外双循环',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '实现方自测即签收 → 实现方自测后，由独立非实现方复跑。',
    missingEvidenceReason: '待补独立复验人、复跑环境及结果。',
  },
  {
    id: 6,
    name: 'Skill-based Orchestration',
    title: '按技能编排',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '按角色名分派任务 → 按所需技能选择执行者并核对产出。',
    missingEvidenceReason: '待补技能与任务的映射、执行记录及独立复验。',
  },
  {
    id: 7,
    name: 'Three Elemental Skills',
    title: '三栏对齐',
    ...GREEN_DEMO_SCENARIO,
    redToGreenSummary: '设计、目标和研究各自陈述 → 三栏对照同一条可复验行为。',
    missingEvidenceReason: '待补三栏各自的来源及同一条真实运行观察记录。',
  },
];

export function evaluateSevenPrinciplesGate(
  rows: readonly PrincipleEvidenceRow[],
): SevenPrinciplesGate {
  const blockers: string[] = [];
  const rowsById = new Map<PrincipleId, { row: PrincipleEvidenceRow; count: number }>();

  for (const row of rows) {
    const matches = rowsById.get(row.id);
    if (matches) {
      matches.count += 1;
    } else {
      rowsById.set(row.id, { row, count: 1 });
    }
  }

  let innerPassCount = 0;
  let outerPassCount = 0;
  let mockOnlyCount = 0;

  for (const { id, title } of DEFAULT_SEVEN_PRINCIPLES) {
    const label = `${id}. ${title}`;
    const matches = rowsById.get(id);
    rowsById.delete(id);
    if (!matches) {
      blockers.push(`${label}：缺少证据记录。`);
      continue;
    }
    if (matches.count > 1) {
      blockers.push(`${label}：存在重复证据记录。`);
      continue;
    }

    const { innerLoopStatus, outerLoopStatus, envType, missingEvidenceReason } = matches.row;
    if (innerLoopStatus === 'pass') {
      innerPassCount += 1;
    } else {
      blockers.push(
        `${label}：内循环${CHECK_STATUS_LABELS[innerLoopStatus]}。${missingEvidenceReason}`,
      );
    }
    if (outerLoopStatus === 'pass') {
      outerPassCount += 1;
    } else {
      blockers.push(
        `${label}：独立外循环${CHECK_STATUS_LABELS[outerLoopStatus]}。${missingEvidenceReason}`,
      );
    }
    if (envType === 'synthetic_mock') {
      mockOnlyCount += 1;
      const scope =
        innerLoopStatus === 'pass' && outerLoopStatus === 'pass'
          ? '仅组件/合成通过，不可宣称真实环境已验收'
          : '当前是组件/合成证据，不可宣称真实环境已验收';
      blockers.push(`${label}：${scope}。${missingEvidenceReason}`);
    } else if (envType !== 'real_runtime') {
      blockers.push(`${label}：缺少可识别的环境类型。`);
    }
  }

  for (const id of rowsById.keys()) {
    blockers.push(`${id} 不在七项原则中。`);
  }

  return {
    eligibleForSwitch: blockers.length === 0,
    innerPassCount,
    outerPassCount,
    mockOnlyCount,
    componentOnly: mockOnlyCount > 0 && blockers.length === mockOnlyCount,
    blockers,
  };
}

export function applyCardVerdict(
  current: CardReview,
  verdict: CardVerdict,
  note = '',
): CardReview {
  const nextNote = verdict === 'revise' ? note.trim() : '';
  if (
    (verdict === 'revise' && nextNote.length === 0) ||
    (verdict === current.verdict && nextNote === current.note)
  ) {
    return current;
  }

  return { verdict, note: nextNote };
}
