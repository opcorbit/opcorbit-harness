import { createHash } from 'node:crypto';
import {
  EvaluatePreconditionsInputSchema,
  ExplainAndReviseInputSchema,
  ReconciliationDomainError,
  type DraftSection,
  type EvaluatePreconditionsInput,
  type EvaluatePreconditionsResult,
  type ExplainAndReviseInput,
  type ExplainAndReviseResult,
  type PreconditionClarificationItem,
  type SectionRevisionDiff,
} from './types';

function deterministicId(prefix: string, seed: string): string {
  const hash = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}_${hash}`;
}

function isProvidedValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * US-123: Precondition evaluation strictly distinguishing:
 *   1) Missing business input (e.g. missing budget figure on the cost branch)
 *   2) Missing execution authorization (explicit spend / execution grant)
 *
 * In BOTH negative cases (and on question version conflicts):
 * - Returns structured actionable clarification(s) with defaultAutoSubmitted: false
 * - Executes ZERO new paid delegations (`newPaidDelegationsCount: 0`)
 * - Allows independent ready branches to produce partial drafts while blocking only
 *   dependent branches
 * - Never treats business numbers (like answering a budget amount) as spend authorization
 */
export function evaluatePreconditions(
  rawInput: EvaluatePreconditionsInput,
): EvaluatePreconditionsResult {
  const input = EvaluatePreconditionsInputSchema.parse(rawInput);
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();

  const questionVersionConflict =
    input.answeredQuestionVersion !== null &&
    input.answeredQuestionVersion !== input.questionVersion;

  const runnableBranchIds: string[] = [];
  const blockedByInputBranchIds: string[] = [];
  const blockedByAuthBranchIds: string[] = [];
  const clarifications: PreconditionClarificationItem[] = [];

  if (questionVersionConflict) {
    clarifications.push({
      clarificationId: deterministicId(
        'clr',
        `${input.tenantId}:${input.workItemId}:qconflict:${input.questionVersion}:${input.answeredQuestionVersion}`,
      ),
      branchId: 'all_branches',
      kind: 'question_version_conflict',
      missingFields: ['questionVersionConfirmation'],
      question: `待答复问题已更新至版本 v${input.questionVersion}（你的答复对应旧版本 v${input.answeredQuestionVersion}），请查看变更后再确认提交。`,
      options: ['查看问题变更并重新确认', '暂缓提交并保留当前草稿'],
      allowFreeText: false,
      affectedConclusions: input.branches.flatMap((b) => b.affectedConclusions),
      defaultAutoSubmitted: false,
      actionableGuidance:
        '请先核对最新问题版本，确认后再重新提交答复；系统不会自动按旧答复发起付费委派。',
    });
  }

  for (const branch of input.branches) {
    const missingFields = branch.requiredBusinessInputs.filter(
      (field) => !isProvidedValue(branch.providedBusinessInputs[field]),
    );
    const hasMissingInput = missingFields.length > 0;

    const authSatisfied =
      !branch.requiresPaidExecution ||
      input.globalExecutionAuthorizationGranted ||
      (branch.executionAuthorizationGranted &&
        branch.executionAuthorizationTokenId !== null);

    if (hasMissingInput) {
      blockedByInputBranchIds.push(branch.branchId);
      clarifications.push({
        clarificationId: deterministicId(
          'clr',
          `${input.tenantId}:${input.workItemId}:${branch.branchId}:input:${missingFields.join(',')}`,
        ),
        branchId: branch.branchId,
        kind: 'missing_business_input',
        missingFields,
        question: `「${branch.branchTitle}」缺少业务输入：${missingFields.join('、')}。其余材料齐全的分支可先生成初稿。`,
        options: ['补充该业务输入（仅用于计算，不代表授权支出）', '暂缓答复，先看其余分支初稿'],
        allowFreeText: true,
        affectedConclusions:
          branch.affectedConclusions.length > 0
            ? [...branch.affectedConclusions]
            : [`依赖 ${missingFields.join('、')} 的结论暂保持待补状态`],
        defaultAutoSubmitted: false,
        actionableGuidance:
          '补充缺失的业务参数后仅更新受影响分支，未选默认值不会被自动提交，也不会触发付费委派。',
      });
    }

    if (!authSatisfied) {
      blockedByAuthBranchIds.push(branch.branchId);
      clarifications.push({
        clarificationId: deterministicId(
          'clr',
          `${input.tenantId}:${input.workItemId}:${branch.branchId}:auth`,
        ),
        branchId: branch.branchId,
        kind: 'missing_execution_authorization',
        missingFields: ['explicit_execution_authorization'],
        question: `「${branch.branchTitle}」尚未获得显式执行/支出授权（提供业务预算数值不等于授权付费执行）。`,
        options: ['仅保留只读方案/草稿（0 付费调用）', '前往工作项确认计量上限并显式授权'],
        allowFreeText: false,
        affectedConclusions:
          branch.affectedConclusions.length > 0
            ? [...branch.affectedConclusions]
            : ['需显式授权后才可发起付费模型或外部工具执行'],
        defaultAutoSubmitted: false,
        actionableGuidance:
          '请在工作项唯一权威位置显式确认执行通道与费用上限，系统在获权前保持 0 新增付费委派。',
      });
    }

    if (!questionVersionConflict && !hasMissingInput && authSatisfied) {
      runnableBranchIds.push(branch.branchId);
    }
  }

  const missingBusinessInput = blockedByInputBranchIds.length > 0;
  const missingExecutionAuthorization = blockedByAuthBranchIds.length > 0;

  let overallStatus: EvaluatePreconditionsResult['overallStatus'];
  if (questionVersionConflict) {
    overallStatus = 'blocked_question_version_conflict';
  } else if (missingBusinessInput && missingExecutionAuthorization) {
    overallStatus = 'blocked_missing_both_input_and_authorization';
  } else if (missingBusinessInput) {
    overallStatus =
      runnableBranchIds.length > 0
        ? 'partial_blocked_missing_business_input'
        : 'blocked_missing_business_input';
  } else if (missingExecutionAuthorization) {
    overallStatus = 'blocked_missing_execution_authorization';
  } else {
    overallStatus = 'ready';
  }

  return {
    workItemId: input.workItemId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    overallStatus,
    missingBusinessInput,
    missingExecutionAuthorization,
    questionVersionConflict,
    businessInputDoesNotGrantSpendAuthorization: true,
    newPaidDelegationsCount: 0,
    paidDelegationDispatched: false,
    autoChargeTriggered: false,
    runnableBranchIds,
    blockedByInputBranchIds,
    blockedByAuthBranchIds,
    clarifications,
    evaluatedAt,
  };
}

/**
 * US-124: "Explain First, Then Decide Whether to Revise"
 * - Always generates a human-readable explanation with evidence citations and assumptions.
 * - Asking "why", probing counterexamples, or adding candidate facts NEVER mutates the
 *   locked draft version (V1) unless `confirmRevision === true` is explicitly passed.
 * - If generating an explanation requires a new model run without metering authorization,
 *   returns `metering_authorization_required` with 0 model calls.
 * - When `confirmRevision === true`, creates V+1 with localized section diff while clearly
 *   listing untouched reusable sections.
 */
export function explainAndRevise(
  rawInput: ExplainAndReviseInput,
): ExplainAndReviseResult {
  const input = ExplainAndReviseInputSchema.parse(rawInput);
  const evaluatedAt = input.now ?? new Date().toISOString();

  const targetSection = input.sections.find(
    (s) => s.sectionId === input.targetSectionId,
  );
  if (!targetSection) {
    throw new ReconciliationDomainError(
      'SECTION_NOT_FOUND',
      `Target section "${input.targetSectionId}" does not exist in draft "${input.draftId}"`,
      404,
    );
  }

  const evidenceStatus: 'grounded' | 'missing_evidence_pending_verification' =
    targetSection.evidenceIds.length > 0
      ? 'grounded'
      : 'missing_evidence_pending_verification';

  const affectedOriginalJudgments = input.confirmedOriginalJudgmentError
    ? input.affectedJudgmentRefs.length > 0
      ? [...input.affectedJudgmentRefs]
      : [`${input.draftId}:v${input.currentVersion}:${targetSection.sectionId}`]
    : [];

  const counterexampleAnalysis = input.counterexampleQuery
    ? `针对追问反例「${input.counterexampleQuery}」：当前段落「${targetSection.heading}」基于 ${
        targetSection.evidenceIds.length > 0
          ? `已引用证据 ${targetSection.evidenceIds.join(', ')}`
          : '待补核证据'
      } 成立；若反例条件成立，需仅对受影响段落发起显式修订，不改动其余已确认段落。`
    : null;

  const rationaleSummary =
    evidenceStatus === 'grounded'
      ? `段落「${targetSection.heading}」（V${input.currentVersion}）依据证据 ${targetSection.evidenceIds.join(
          ', ',
        )} 得出结论，并依赖前提假设：${
          targetSection.assumptions.length > 0
            ? targetSection.assumptions.join('；')
            : '无额外未明示假设'
        }。针对问题「${input.questionPrompt}」，以上为只读依据说明。`
      : `段落「${targetSection.heading}」（V${input.currentVersion}）当前缺少直接证据引用，保持「待核」状态，不自动补全或改写定稿。`;

  if (input.requiresNewModelRun && !input.meteringAuthorizationGranted) {
    return {
      draftId: input.draftId,
      tenantId: input.tenantId,
      phase: 'metering_authorization_required',
      currentVersion: input.currentVersion,
      resultingVersion: input.currentVersion,
      draftMutated: false,
      newVersionCreated: false,
      newPaidDelegationsCount: 0,
      explanation: {
        targetSectionId: targetSection.sectionId,
        targetHeading: targetSection.heading,
        rationaleSummary:
          '该追问需要调用新模型运行以补充解释；请先查看计量预估并显式授权，当前未发起任何模型调用且未改动定稿。',
        citedEvidenceIds: [...targetSection.evidenceIds],
        evidenceStatus,
        assumptions: [...targetSection.assumptions],
        counterexampleAnalysis,
        candidateCorrection: input.candidateFactCorrection
          ? {
              factText: input.candidateFactCorrection,
              status: 'candidate_only',
            }
          : null,
        affectedOriginalJudgments,
      },
      revision: null,
      evaluatedAt,
    };
  }

  // Phase 1: Explain only (no confirmRevision -> zero draft mutation)
  if (!input.confirmRevision) {
    return {
      draftId: input.draftId,
      tenantId: input.tenantId,
      phase: 'explained_only',
      currentVersion: input.currentVersion,
      resultingVersion: input.currentVersion,
      draftMutated: false,
      newVersionCreated: false,
      newPaidDelegationsCount: input.requiresNewModelRun ? 1 : 0,
      explanation: {
        targetSectionId: targetSection.sectionId,
        targetHeading: targetSection.heading,
        rationaleSummary,
        citedEvidenceIds: [...targetSection.evidenceIds],
        evidenceStatus,
        assumptions: [...targetSection.assumptions],
        counterexampleAnalysis,
        candidateCorrection: input.candidateFactCorrection
          ? {
              factText: input.candidateFactCorrection,
              status: 'candidate_only',
            }
          : null,
        affectedOriginalJudgments,
      },
      revision: null,
      evaluatedAt,
    };
  }

  // Phase 2: Explicit confirmation -> create V+1 with localized diff
  const revisedBody =
    input.proposedRevisedBody ??
    (input.candidateFactCorrection
      ? `${targetSection.body}\n[修订依据] ${input.candidateFactCorrection}`
      : null);

  if (!revisedBody) {
    throw new ReconciliationDomainError(
      'REVISION_BODY_REQUIRED',
      'Explicit revision confirmation requires either proposedRevisedBody or candidateFactCorrection',
      422,
    );
  }

  const previousVersionSnapshot: DraftSection[] = input.sections.map((s) => ({
    ...s,
    evidenceIds: [...s.evidenceIds],
    assumptions: [...s.assumptions],
  }));

  const newVersion = input.currentVersion + 1;
  const sectionDiffs: SectionRevisionDiff[] = [];
  const newVersionSections: DraftSection[] = [];
  const revisedSectionIds: string[] = [];
  const reusableSectionIds: string[] = [];

  for (const section of input.sections) {
    if (section.sectionId === targetSection.sectionId) {
      revisedSectionIds.push(section.sectionId);
      const updatedSection: DraftSection = {
        ...section,
        body: revisedBody,
        evidenceIds: [...section.evidenceIds],
        assumptions: [...section.assumptions],
      };
      newVersionSections.push(updatedSection);
      sectionDiffs.push({
        sectionId: section.sectionId,
        heading: section.heading,
        changed: true,
        beforeBody: section.body,
        afterBody: revisedBody,
        reusableUnchanged: false,
      });
    } else {
      reusableSectionIds.push(section.sectionId);
      newVersionSections.push({
        ...section,
        evidenceIds: [...section.evidenceIds],
        assumptions: [...section.assumptions],
      });
      sectionDiffs.push({
        sectionId: section.sectionId,
        heading: section.heading,
        changed: false,
        beforeBody: section.body,
        afterBody: section.body,
        reusableUnchanged: true,
      });
    }
  }

  return {
    draftId: input.draftId,
    tenantId: input.tenantId,
    phase: 'revised_version_created',
    currentVersion: input.currentVersion,
    resultingVersion: newVersion,
    draftMutated: true,
    newVersionCreated: true,
    newPaidDelegationsCount: input.requiresNewModelRun ? 1 : 0,
    explanation: {
      targetSectionId: targetSection.sectionId,
      targetHeading: targetSection.heading,
      rationaleSummary,
      citedEvidenceIds: [...targetSection.evidenceIds],
      evidenceStatus,
      assumptions: [...targetSection.assumptions],
      counterexampleAnalysis,
      candidateCorrection: input.candidateFactCorrection
        ? {
            factText: input.candidateFactCorrection,
            status: 'applied_to_revision',
          }
        : null,
      affectedOriginalJudgments,
    },
    revision: {
      previousVersion: input.currentVersion,
      newVersion,
      revisedSectionIds,
      reusableSectionIds,
      sectionDiffs,
      previousVersionSnapshot,
      newVersionSections,
    },
    evaluatedAt,
  };
}
